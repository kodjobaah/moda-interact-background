import {
  lockTurnLease,
  type ConversationTurnLease,
} from "../conversation-turn-lease.js";
import {
  checkDispatchSender,
  readDispatchSenderSnapshot,
} from "../recovery-sender-pool/dispatch-sender.js";
import type { WhatsAppSenderIdentity } from "../../integration/whatsapp/types.js";
import {
  sameConversationPlan,
  readFrozenAgentText,
  agentTextRecipientDigest,
  validConversationPlan,
  matchesConversationReceipt,
  type ConversationDeliveryReceipt,
} from "../conversation-delivery-plan.js";
import type { ConversationDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import { customerWindow } from "../recovery-conversation/recovery-follow-up-policy.service.js";
import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { hasLocalNoContact } from "../whatsapp-contact-opt-out/local-no-contact.js";

type GeneralSendDatabase = Pick<PrismaClient, "$transaction">;
export type GeneralSendPermit =
  | { kind: "admitted"; sender: WhatsAppSenderIdentity }
  | {
      kind: "suppressed";
      reason:
        | "shop-inactive"
        | "invalid-scope"
        | "local-no-contact"
        | "turn-lease-lost"
        | "already-admitted-or-sent"
        | "stale-inbound-version";
      sourceReasonCode?: string;
    };

/** Final, durable admission for prepared NON-recovery text and template sends.
 * The Shop row is the first lock, matching the STOP writer and recovery fence.
 * A STOP committed before this transaction acquires Shop prevents admission.
 * Admission commits before Meta I/O; a send admitted first may be in flight.
 */
export class GeneralOutboundSendFenceService {
  constructor(private readonly database: GeneralSendDatabase) {}

  async admitFinalSend(input: {
    shopId: string;
    conversationId: string;
    messageId: string;
    recipient: string;
    expectedContent: string;
    expectedInboundVersion?: number;
    turnLease?: ConversationTurnLease;
    expectedControlRevision?: number;
    deliveryPlan?: ConversationDeliveryPlan;
    presentationReceipt?: ConversationDeliveryReceipt;
  }): Promise<GeneralSendPermit> {
    const senderSnapshot = await readDispatchSenderSnapshot();
    return this.database.$transaction(
      async (tx): Promise<GeneralSendPermit> => {
        const shops = await tx.$queryRawUnsafe<Array<{ status: string }>>(
          `
        SELECT "status"::text FROM "commerce"."Shop"
        WHERE "id"=$1 FOR UPDATE`,
          input.shopId,
        );
        if (shops[0]?.status !== "ACTIVE")
          return { kind: "suppressed", reason: "shop-inactive" };

        // Shop -> Conversation -> message is the common ordering contract. Do not
        // accidentally treat a recovery conversation as a general-send fallback.
        const conversations = await tx.$queryRawUnsafe<
          Array<{
            controlRevision: number;
            inboundVersion: number;
            controlMode: string;
          }>
        >(
          `
        SELECT "controlRevision","inboundVersion","controlMode"::text FROM "whatsapp"."Conversation"
        WHERE "id"=$1 AND "shopId"=$2 AND "checkoutRecoveryId" IS NULL
          AND "type" <> 'RECOVERY'
        FOR UPDATE`,
          input.conversationId,
          input.shopId,
        );
        if (conversations.length !== 1)
          return {
            kind: "suppressed",
            reason: "invalid-scope",
            sourceReasonCode: "GENERAL_CONVERSATION_SCOPE_INVALID",
          };
        if (
          input.turnLease &&
          (input.turnLease.conversationId !== input.conversationId ||
            !(await lockTurnLease(tx, input.turnLease)))
        )
          return { kind: "suppressed", reason: "turn-lease-lost" };
        if (
          input.expectedInboundVersion !== undefined &&
          conversations[0]!.inboundVersion !== input.expectedInboundVersion
        )
          return { kind: "suppressed", reason: "stale-inbound-version" };

        if (
          input.deliveryPlan &&
          (input.expectedInboundVersion === undefined ||
            input.expectedControlRevision === undefined ||
            conversations[0]!.controlMode !== "AI" ||
            conversations[0]!.controlRevision !== input.expectedControlRevision)
        )
          return {
            kind: "suppressed",
            reason: "invalid-scope",
            sourceReasonCode: "GENERAL_TURN_SCOPE_INVALID",
          };
        if (input.deliveryPlan) {
          const now = new Date();
          const inbound = await tx.conversationMessage.findFirst({
            where: {
              conversationId: input.conversationId,
              direction: "INBOUND",
              senderType: "CUSTOMER",
              providerMessageId: { not: null },
              status: { in: ["DELIVERED", "READ"] },
              createdAt: { lte: now },
            },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: { createdAt: true },
          });
          if (!customerWindow(inbound?.createdAt ?? null, now).open)
            return {
              kind: "suppressed",
              reason: "invalid-scope",
              sourceReasonCode: "customer-window-closed",
            };
        }
        const messages = await tx.$queryRawUnsafe<
          Array<{
            status: string;
            content: string;
            senderType: string;
            outboundPresentation: unknown;
            providerDispatchKey: string | null;
            providerDispatchAdmittedAt: Date | null;
          }>
        >(
          `
        SELECT "status"::text,"content","senderType"::text,"outboundPresentation","providerDispatchKey","providerDispatchAdmittedAt"
        FROM "whatsapp"."ConversationMessage"
        WHERE "id"=$1 AND "conversationId"=$2 AND "direction"='OUTBOUND'
          AND "senderType" IN ('AGENT','AUTOMATION')
        FOR UPDATE`,
          input.messageId,
          input.conversationId,
        );
        if (!messages.length)
          return {
            kind: "suppressed",
            reason: "invalid-scope",
            sourceReasonCode: "GENERAL_MESSAGE_SCOPE_INVALID",
          };
        if (
          messages[0]!.status !== "PENDING" ||
          messages[0]!.providerDispatchKey ||
          messages[0]!.providerDispatchAdmittedAt
        )
          return { kind: "suppressed", reason: "already-admitted-or-sent" };
        // A different concurrent preparation must not replace the content that
        // passed moderation. The message lock protects this equality through admit.
        if (messages[0]!.content !== input.expectedContent)
          return {
            kind: "suppressed",
            reason: "invalid-scope",
            sourceReasonCode: "GENERAL_PREPARED_CONTENT_CHANGED",
          };

        const replay = readFrozenAgentText(messages[0]!.outboundPresentation);
        if (
          replay &&
          (!input.deliveryPlan ||
            replay.agentText.recoveryId !== null ||
            replay.agentText.recipientDigest !==
              agentTextRecipientDigest(input.recipient) ||
            !matchesConversationReceipt(replay.agentText.receipt, input))
        )
          return {
            kind: "suppressed",
            reason: "invalid-scope",
            sourceReasonCode: "invalid-presentation",
          };
        if (
          input.deliveryPlan &&
          (messages[0]!.senderType !== "AGENT" ||
            !matchesConversationReceipt(input.presentationReceipt, input) ||
            !sameConversationPlan(
              messages[0]!.outboundPresentation,
              input.deliveryPlan,
            ) ||
            !validConversationPlan(
              input.deliveryPlan,
              messages[0]!.content,
              input.shopId,
              input.presentationReceipt,
            ))
        )
          return {
            kind: "suppressed",
            reason: "invalid-scope",
            sourceReasonCode: "invalid-presentation",
          };
        if (
          await hasLocalNoContact(tx, {
            shopId: input.shopId,
            recipient: input.recipient,
          })
        )
          return { kind: "suppressed", reason: "local-no-contact" };

        // The message is admitted at most once, including across retries. Store
        // the permit before the provider call, never during external I/O.
        const sender = await checkDispatchSender(tx, {
          snapshot: senderSnapshot,
          conversationId: input.conversationId,
          recipient: input.recipient,
          recovery: false,
        });
        if (!sender)
          return {
            kind: "suppressed",
            reason: "invalid-scope",
            sourceReasonCode: "sender-assignment-unavailable",
          };
        const dispatchKey = `arch045-general-${createHash("sha256").update(input.messageId).digest("hex")}`;
        const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
          `
        UPDATE "whatsapp"."ConversationMessage"
        SET "providerDispatchKey"=$2,"providerDispatchAdmittedAt"=statement_timestamp(),
            "providerDispatchControlRevision"=$3,"dispatchProviderAccountId"=$5,"dispatchProviderPhoneNumberId"=$6
        WHERE "id"=$1 AND "conversationId"=$4 AND "direction"='OUTBOUND'
          AND "senderType" IN ('AGENT','AUTOMATION') AND "status"='PENDING'
          AND "providerDispatchKey" IS NULL AND "providerDispatchAdmittedAt" IS NULL
        RETURNING "id"`,
          input.messageId,
          dispatchKey,
          conversations[0]!.controlRevision,
          input.conversationId,
          sender.providerAccountId,
          sender.providerPhoneNumberId,
        );
        return rows.length === 1
          ? { kind: "admitted", sender }
          : { kind: "suppressed", reason: "already-admitted-or-sent" };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }
}
