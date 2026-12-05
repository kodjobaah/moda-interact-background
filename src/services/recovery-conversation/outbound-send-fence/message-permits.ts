import { randomUUID } from "node:crypto";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import { commitAdmittedProductContext } from "../../../commerce/product-context-repository.js";
import { readFrozenBrandMedia } from "../../conversation-delivery-plan.js";
import { parsePreparedEvidence } from "../human-prepared-command.service.js";
import {
  rows,
  type RecoveryContext,
  type SqlTransaction,
} from "../recovery-conversation.sql.js";
import type {
  DispatchInput,
  DispatchPermit,
  LockedHumanCommand,
  ShopRestriction,
  ReadyFollowUpPermit,
} from "./types.js";

export async function admitHumanMessage(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  command: LockedHumanCommand | null,
  restriction: ShopRestriction,
  followUpBlockId: string | null,
  messageId: string,
  dispatchKey: string,
  permitNow: Date,
  sender: WhatsAppSenderIdentity,
): Promise<DispatchPermit> {
  // Exactly one canonical HUMAN message, at the durable admission point.
  // Provider HTTP MUST occur after commit and never inside this callback.
  const content =
    command!.kind === "HUMAN_TEXT"
      ? command!.preparedTextBody!
      : `[Recovery template: ${command!.templateName ?? "unknown"}]`;
  const evidence =
    command!.kind === "HUMAN_TEXT"
      ? parsePreparedEvidence(
          command!.preparedTextBody,
          command!.preparedWrapperEvidence,
          command!.preparedAt,
        )
      : null;
  if (
    evidence?.mediaPreparation &&
    (evidence.mediaPreparation.receipt.sourceKind !== "HUMAN_COMMAND" ||
      evidence.mediaPreparation.receipt.sourceId !== input.commandId ||
      evidence.mediaPreparation.receipt.shopId !== context.shopId ||
      evidence.mediaPreparation.receipt.conversationId !== context.id ||
      evidence.mediaPreparation.receipt.controlRevision !== context.revision)
  )
    return {
      kind: "suppressed",
      reason: "invalid-presentation",
    } as const;
  if (
    canonicalJson(evidence?.mediaPreparation?.plan ?? null) !==
      canonicalJson(input.deliveryPlan ?? null) ||
    (input.expectedContent !== undefined && input.expectedContent !== content)
  )
    return {
      kind: "suppressed",
      reason: "invalid-presentation",
    } as const;
  const admittedMessage = await rows<{
    content: string;
    outboundPresentation: unknown;
  }>(
    tx,
    `
          INSERT INTO "whatsapp"."ConversationMessage"
            ("id","conversationId","direction","senderType","status","content",
              "providerDispatchKey","providerDispatchAdmittedAt","providerDispatchControlRevision","outboundPresentation","dispatchProviderAccountId","dispatchProviderPhoneNumberId","allowanceBlockId")
          VALUES ($1,$2,'OUTBOUND','HUMAN','PENDING',$3,$4,statement_timestamp(),$5,$6::jsonb,$7,$8,$9)
          RETURNING "content","outboundPresentation"`,
    messageId,
    context.id,
    content,
    dispatchKey,
    context.revision,
    JSON.stringify(evidence?.mediaPreparation ?? null),
    sender.providerAccountId,
    sender.providerPhoneNumberId,
    followUpBlockId,
  );
  if (
    admittedMessage.length !== 1 ||
    admittedMessage[0]?.content !== content ||
    canonicalJson(admittedMessage[0]?.outboundPresentation ?? null) !==
      canonicalJson(evidence?.mediaPreparation ?? null)
  ) {
    throw new Error("ARCH047 admitted content mismatch");
  }
  if (followUpBlockId) {
    await rows(
      tx,
      `INSERT INTO "billing"."UsageEvent"
            ("id","shopId","metric","quantity","sourceType","sourceId","idempotencyKey","occurredAt","createdAt")
            VALUES ($1,$2,'OUTBOUND_AUTOMATED_MESSAGE',1,'OUTBOUND_AUTOMATED_MESSAGE',$3,$4,$5,$5)`,
      randomUUID(),
      context.shopId,
      messageId,
      `recovery-outreach:${command!.recoveryOutreachAttemptId}`,
      permitNow,
    );
  }
  const cmd = await rows<{ providerDispatchAdmittedAt: Date }>(
    tx,
    `
          UPDATE "whatsapp"."MerchantConversationSendCommand"
          SET "state"='DISPATCH_ADMITTED',"outboundMessageId"=$3,
            "providerDispatchKey"=$4,"providerDispatchAdmittedAt"=statement_timestamp(),
            "providerDispatchControlRevision"=$5,
            "providerDispatchRestrictionRevision"=$6,"updatedAt"=statement_timestamp()
          WHERE "id"=$1 AND "leaseToken"=$2 AND "state"='CLAIMED'
          RETURNING "providerDispatchAdmittedAt"`,
    input.commandId,
    input.leaseToken,
    messageId,
    dispatchKey,
    context.revision,
    restriction?.revision ?? 0,
  );
  if (!cmd.length) throw new Error("ARCH040 provider permit lost its lease");
  if (command!.recoveryOutreachAttemptId) {
    await rows(
      tx,
      `
            UPDATE "commerce"."RecoveryOutreachAttempt"
            SET "outboundMessageId"=$2,"updatedAt"=statement_timestamp()
            WHERE "id"=$1 AND "outboundMessageId" IS NULL`,
      command!.recoveryOutreachAttemptId,
      messageId,
    );
  }
  return {
    kind: "admitted",
    messageId,
    dispatchKey,
    sender,
    admittedAt: cmd[0]!.providerDispatchAdmittedAt,
    ...(command!.kind === "HUMAN_TEXT"
      ? { messageContent: admittedMessage[0]!.content }
      : {}),
    ...(evidence?.mediaPreparation?.plan
      ? {
          deliveryPlan: readFrozenBrandMedia(
            admittedMessage[0]!.outboundPresentation,
          )!.plan,
        }
      : {}),
  } as const;
}

export async function admitPreparedMessage(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  messageId: string,
  dispatchKey: string,
  permitNow: Date,
  sender: WhatsAppSenderIdentity,
  followUpPermit: ReadyFollowUpPermit | undefined,
): Promise<DispatchPermit> {
  const initial = input.initialOutreach;
  const followUpRetry = input.followUpRetry;
  const message = await rows<{ providerDispatchAdmittedAt: Date }>(
    tx,
    `
        UPDATE "whatsapp"."ConversationMessage"
        SET "providerDispatchKey"=$2,"providerDispatchAdmittedAt"=statement_timestamp(),
          "providerDispatchControlRevision"=$3,"dispatchProviderAccountId"=$7,"dispatchProviderPhoneNumberId"=$8
        WHERE "id"=$1 AND "conversationId"=$4 AND "direction"='OUTBOUND'
          AND "senderType"=$5::"whatsapp"."MessageSenderType"
          AND "providerDispatchKey" IS NULL AND "status"='PENDING'
          ${
            initial || followUpPermit || input.scheduledFollowUp
              ? `AND "content"=$6 AND "providerDispatchAdmittedAt" IS NULL
            AND "providerDispatchControlRevision" IS NULL AND "providerMessageId" IS NULL
            AND "sentAt" IS NULL AND "deliveredAt" IS NULL AND "readAt" IS NULL AND "failedAt" IS NULL`
              : `AND ($6::text IS NULL OR "content"=$6)`
          }
          ${
            input.scheduledFollowUp
              ? `AND "providerFailureCode" IS NULL AND "dispatchProviderAccountId" IS NULL AND "dispatchProviderPhoneNumberId" IS NULL
            AND EXISTS (SELECT 1 FROM billing."ConversationAllowanceBlock" b
              JOIN billing."UsageReservation" r ON r.id=b."creditReservationId" AND r."shopId"=b."shopId"
              WHERE b.id="ConversationMessage"."allowanceBlockId" AND b."conversationId"=$4 AND b.state='PENDING'
                AND b."fundingKind"='FOLLOW_UP' AND b."repairDeadlineAt">statement_timestamp() AND b."repairAt" IS NOT NULL
                AND b."repairLeaseToken" IS NULL AND b."repairLeaseUntil" IS NULL
                AND r.status='RESERVED' AND (r."expiresAt" IS NULL OR r."expiresAt">statement_timestamp()))`
              : ""
          }
          ${
            followUpPermit
              ? `AND "allowanceBlockId"=$9 AND "providerFailureCode" IS NULL
            AND "dispatchProviderAccountId" IS NULL AND "dispatchProviderPhoneNumberId" IS NULL
            AND EXISTS (SELECT 1 FROM billing."ConversationAllowanceBlock" b
              WHERE b.id=$9 AND b."conversationId"=$4 AND b.state='PENDING'
                AND COALESCE(b."resumedFundingRepairDeadlineAt",b."repairDeadlineAt")>statement_timestamp() AND b."repairAt" IS NOT NULL
                AND b."repairLeaseToken" IS NULL AND b."repairLeaseUntil" IS NULL)`
              : ""
          }
        RETURNING "providerDispatchAdmittedAt"`,
    messageId,
    dispatchKey,
    context.revision,
    context.id,
    input.senderType,
    initial
      ? initial.expectedContent
      : followUpRetry
        ? followUpRetry.expectedContent
        : (input.expectedContent ?? null),
    sender.providerAccountId,
    sender.providerPhoneNumberId,
    ...(followUpPermit ? [followUpPermit.blockId] : []),
  );
  if (!message.length)
    return {
      kind: "suppressed",
      reason: "already-admitted-or-sent",
    } as const;
  if (input.productContextUpdate) {
    await commitAdmittedProductContext(tx, {
      shopId: input.shopId,
      conversationId: input.conversationId,
      now: permitNow,
      expectedInboundVersion: input.expectedInboundVersion!,
      context: input.productContextUpdate,
      messageId,
      body: input.expectedContent!,
      dispatchKey,
    });
  }
  return {
    kind: "admitted",
    messageId,
    dispatchKey,
    sender,
    admittedAt: message[0]!.providerDispatchAdmittedAt,
  } as const;
}
