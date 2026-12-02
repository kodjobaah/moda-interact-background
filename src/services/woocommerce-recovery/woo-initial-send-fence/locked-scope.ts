import type { Prisma } from "@prisma/client";
import type { hasLocalNoContact } from "../../whatsapp-contact-opt-out/local-no-contact.js";
import {
  type confirmCurrentWooConsent,
  confirmUniqueWooRecipient,
} from "../woo-recovery-admission-evidence.js";
import type {
  WooInitialFinalPermitInput,
  WooInitialSuppression,
} from "./types.js";

type LockedShop = { status: string; platform: string };
type LockedRecovery = {
  shopId: string;
  checkoutToken: string;
  customerId: string | null;
  status: string;
  completedAt: Date | null;
  expiredAt: Date | null;
  lastExternalActivityAt: Date;
};
type LockedConversation = {
  shopId: string | null;
  checkoutRecoveryId: string | null;
  type: string;
  controlMode: string;
  controlRevision: number;
};
type LockedAttempt = {
  checkoutRecoveryId: string;
  sequence: number;
  trigger: string;
  status: string;
  recipient: string;
  sentAt: Date | null;
  outboundMessageId: string | null;
  followUpDueAt: Date | null;
};
type LockedMessage = {
  status: string;
  content: string;
  providerDispatchKey: string | null;
  providerDispatchAdmittedAt: Date | null;
  providerDispatchControlRevision: number | null;
  providerMessageId: string | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
};

type LockedScope =
  | {
      kind: "ready";
      conversation: LockedConversation;
      recovery: LockedRecovery;
    }
  | WooInitialSuppression;

/** All checks run inside the caller's Shop-first provider-permit transaction. */
export async function lockWooInitialScope(
  tx: Prisma.TransactionClient,
  input: WooInitialFinalPermitInput,
  retry: boolean,
  confirmConsent: typeof confirmCurrentWooConsent,
  noContact: typeof hasLocalNoContact,
): Promise<LockedScope> {
  // Same lock order as the accepted STOP writer and recovery sender:
  // Shop -> Conversation -> recovery -> attempt -> message. No I/O beyond
  // PostgreSQL is allowed in this callback.
  const shops = await tx.$queryRawUnsafe<LockedShop[]>(
    `
        SELECT "status"::text,"platform"::text FROM "commerce"."Shop"
        WHERE "id"=$1 FOR UPDATE`,
    input.shopId,
  );
  if (shops[0]?.status !== "ACTIVE" || shops[0]?.platform !== "WOOCOMMERCE")
    return { kind: "suppressed", reason: "woo-shop-inactive" };

  const conversations = await tx.$queryRawUnsafe<LockedConversation[]>(
    `
        SELECT "shopId","checkoutRecoveryId","type"::text,
          "controlMode"::text,"controlRevision"
        FROM "whatsapp"."Conversation" WHERE "id"=$1 FOR UPDATE`,
    input.conversationId,
  );
  const conversation = conversations[0];
  if (
    !conversation ||
    conversation.checkoutRecoveryId !== input.recoveryId ||
    (conversation.shopId !== null && conversation.shopId !== input.shopId) ||
    conversation.type !== "RECOVERY" ||
    conversation.controlMode !== "AI"
  )
    return { kind: "suppressed", reason: "woo-conversation-mismatch" };

  const recoveries = await tx.$queryRawUnsafe<LockedRecovery[]>(
    `
        SELECT "shopId","checkoutToken","customerId","status"::text,"completedAt","expiredAt",
          "lastExternalActivityAt"
        FROM "commerce"."CheckoutRecovery" WHERE "id"=$1 FOR UPDATE`,
    input.recoveryId,
  );
  const recovery = recoveries[0];
  if (
    !recovery ||
    recovery.shopId !== input.shopId ||
    recovery.checkoutToken !== input.checkoutToken ||
    recovery.customerId !== input.customerId ||
    (recovery.status !== "DETECTED" &&
      !(retry && recovery.status === "MESSAGE_SENT")) ||
    recovery.completedAt ||
    recovery.expiredAt
  )
    return {
      kind: "suppressed",
      reason: "woo-recovery-terminal-or-mismatched",
    };

  // A persisted Woo order transition suppresses sending even when the
  // original BullMQ checkout candidate is already gone. Redis observation
  // is read at the caller's checkout-locked boundary, never here.
  const terminalHistory = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `
        SELECT "id" FROM "commerce"."CheckoutRecoveryStatusHistory"
        WHERE "checkoutRecoveryId"=$1 AND "source"='woocommerce.order'
        LIMIT 1`,
    input.recoveryId,
  );
  if (terminalHistory.length)
    return {
      kind: "suppressed",
      reason: "woo-observed-order-terminal",
    };

  const attempts = await tx.$queryRawUnsafe<LockedAttempt[]>(
    `
        SELECT "checkoutRecoveryId","sequence","trigger"::text,"status"::text,"recipient",
          "sentAt","outboundMessageId","followUpDueAt"
        FROM "commerce"."RecoveryOutreachAttempt" WHERE "id"=$1 FOR UPDATE`,
    input.attemptId,
  );
  const attempt = attempts[0];
  if (
    !attempt ||
    attempt.checkoutRecoveryId !== input.recoveryId ||
    (retry ? attempt.sequence < 3 : attempt.sequence !== 1) ||
    attempt.trigger !== "INITIAL" ||
    !["PENDING", "CAPACITY_BLOCKED"].includes(attempt.status) ||
    attempt.recipient !== input.recipient ||
    attempt.sentAt ||
    attempt.outboundMessageId ||
    attempt.followUpDueAt
  )
    return {
      kind: "suppressed",
      reason: "woo-initial-attempt-ineligible",
    };

  // Reuses ARCH-048's accepted consent projection/revision checker. This
  // locks installation, Customer and CustomerPhone through the permit;
  // a later Woo grant cannot override STOP or a changed recipient.
  if (!(await confirmConsent(tx, input.shopId, input.consent, undefined)))
    return { kind: "suppressed", reason: "woo-consent-changed" };
  if (
    await noContact(tx, {
      shopId: input.shopId,
      recipient: input.recipient,
    })
  )
    return { kind: "suppressed", reason: "woo-local-no-contact" };

  if (!(await confirmUniqueWooRecipient(tx, input.shopId, input.consent)))
    return { kind: "suppressed", reason: "woo-recipient-ambiguous" };

  const usage = await tx.$queryRawUnsafe<
    Array<{
      sourceId: string | null;
      shopId: string;
      metric: string;
      sourceType: string;
      quantity: unknown;
    }>
  >(
    `
        SELECT "sourceId","shopId","metric"::text,"sourceType","quantity" FROM "billing"."UsageEvent"
        WHERE "idempotencyKey"=$1`,
    input.idempotencyKey,
  );
  if (
    usage.length !== 1 ||
    usage[0]?.shopId !== input.shopId ||
    usage[0]?.sourceId !== input.messageId ||
    usage[0]?.metric !== "OUTBOUND_AUTOMATED_MESSAGE" ||
    usage[0]?.sourceType !== "OUTBOUND_AUTOMATED_MESSAGE" ||
    Number(usage[0]?.quantity) !== 1
  )
    return {
      kind: "suppressed",
      reason: "woo-outbound-reservation-mismatch",
    };

  const messages = await tx.$queryRawUnsafe<LockedMessage[]>(
    `
        SELECT "status"::text,"content","providerDispatchKey","providerDispatchAdmittedAt",
          "providerDispatchControlRevision","providerMessageId","sentAt","deliveredAt","readAt","failedAt"
        FROM "whatsapp"."ConversationMessage"
        WHERE "id"=$1 AND "conversationId"=$2 AND "direction"='OUTBOUND'
          AND "senderType"='AUTOMATION'
          AND NOT EXISTS (SELECT 1 FROM "whatsapp"."MerchantConversationSendCommand" cmd WHERE cmd."outboundMessageId"=$1)
          AND NOT EXISTS (SELECT 1 FROM "commerce"."RecoveryOutreachAttempt" other WHERE other."outboundMessageId"=$1)
        FOR UPDATE`,
    input.messageId,
    input.conversationId,
  );
  const message = messages[0];
  if (!message) return { kind: "suppressed", reason: "woo-message-mismatch" };
  if (
    message.status !== "PENDING" ||
    message.providerDispatchKey ||
    message.providerDispatchAdmittedAt ||
    message.providerDispatchControlRevision !== null ||
    message.providerMessageId ||
    message.sentAt ||
    message.deliveredAt ||
    message.readAt ||
    message.failedAt
  )
    return { kind: "suppressed", reason: "already-admitted-or-sent" };
  if (message.content !== input.expectedContent)
    return {
      kind: "suppressed",
      reason: "woo-prepared-content-changed",
    };
  return { kind: "ready", conversation, recovery };
}
