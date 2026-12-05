import { readPreparedScheduledFollowUp } from "../../recovery-allowance/prepared-scheduled-follow-up.js";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import { isInitialRetryId } from "../../../domain/recovery-outreach-identity.js";
import { checkInitialRetryPermit } from "../../recovery-delivery-retry/initial-permit.js";
import { checkScheduledFollowUpRetryPermit } from "../../recovery-delivery-retry/follow-up-permit.js";
import { moderationConfig } from "../../conversation-moderation/moderation-policy.js";
import {
  first,
  type RecoveryContext,
  type SqlTransaction,
} from "../recovery-conversation.sql.js";
import {
  hasExactInitialCredit,
  hasDeferredOrExpiredInitialCredit,
} from "./funding.js";
import type { DispatchInput, FenceClock } from "./types.js";

export async function checkInitialAttempt(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  shop: { platform: string },
  readClock: FenceClock,
  clock: FenceClock,
) {
  const initial = input.initialOutreach;
  const retry = !!initial && isInitialRetryId(initial.outreachAttemptId);
  let retrySender: WhatsAppSenderIdentity | undefined;
  if (initial) {
    if (shop.platform !== "SHOPIFY")
      return {
        kind: "suppressed",
        reason: "invalid-initial-platform",
      } as const;
    const attempt = await first<{ id: string }>(
      tx,
      `
          SELECT "id" FROM "commerce"."RecoveryOutreachAttempt"
          WHERE "id"=$1 AND "checkoutRecoveryId"=$2 AND ${retry ? `"sequence">=3` : `"sequence"=1`}
            AND "trigger"='INITIAL' AND "recipient"=$3 AND "status" IN ('PENDING','CAPACITY_BLOCKED')
            AND "sentAt" IS NULL AND "outboundMessageId" IS NULL AND "followUpDueAt" IS NULL
          FOR UPDATE`,
      initial.outreachAttemptId,
      input.recoveryId,
      input.recipient,
    );
    if (
      !attempt ||
      (context.recoveryStatus !== "DETECTED" &&
        !(retry && context.recoveryStatus === "MESSAGE_SENT"))
    )
      return {
        kind: "suppressed",
        reason: "initial-attempt-unavailable",
      } as const;
    const message = await first<{ id: string }>(
      tx,
      `
          SELECT "id" FROM "whatsapp"."ConversationMessage"
          WHERE "id"=$1 AND "conversationId"=$2 AND "direction"='OUTBOUND' AND "senderType"='AUTOMATION'
            AND "status"='PENDING' AND "content"=$3 AND "providerDispatchKey" IS NULL
            AND "providerDispatchAdmittedAt" IS NULL AND "providerDispatchControlRevision" IS NULL
            AND "providerMessageId" IS NULL AND "sentAt" IS NULL AND "deliveredAt" IS NULL
            AND "readAt" IS NULL AND "failedAt" IS NULL
            AND NOT EXISTS (SELECT 1 FROM "whatsapp"."MerchantConversationSendCommand" cmd WHERE cmd."outboundMessageId"=$1)
            AND NOT EXISTS (SELECT 1 FROM "commerce"."RecoveryOutreachAttempt" other WHERE other."outboundMessageId"=$1)
          FOR UPDATE`,
      input.messageId!,
      context.id,
      initial.expectedContent,
    );
    if (!message)
      return {
        kind: "suppressed",
        reason: "already-admitted-or-sent",
      } as const;
    const usage = await first<{ id: string }>(
      tx,
      `
          SELECT "id" FROM "billing"."UsageEvent"
          WHERE "idempotencyKey"=$1 AND "shopId"=$2 AND "sourceId"=$3 AND "quantity"=1
            AND "sourceType"='OUTBOUND_AUTOMATED_MESSAGE' AND "metric"='OUTBOUND_AUTOMATED_MESSAGE'`,
      initial.idempotencyKey,
      input.shopId,
      message.id,
    );
    if (!usage)
      return {
        kind: "suppressed",
        reason: "initial-credit-unavailable",
      } as const;
    if (
      !(await hasExactInitialCredit(tx, {
        shopId: input.shopId,
        idempotencyKey: initial.idempotencyKey,
        sourceKey: initial.recoveryCreditSourceKey,
        allowPaid: true,
        clock,
      }))
    ) {
      const deferred = await hasDeferredOrExpiredInitialCredit(tx, {
        shopId: input.shopId,
        idempotencyKey: initial.idempotencyKey,
        sourceKey: initial.recoveryCreditSourceKey,
        now: readClock(),
      });
      return {
        kind: "suppressed",
        reason: deferred
          ? "initial-funding-deferred"
          : "initial-credit-unavailable",
      } as const;
    }
    if (retry) {
      const gate = await checkInitialRetryPermit(
        tx as Prisma.TransactionClient,
        {
          shopId: input.shopId,
          recoveryId: input.recoveryId,
          conversationId: context.id,
          attemptId: initial.outreachAttemptId,
          recipient: input.recipient,
          now: readClock(),
        },
      );
      if (gate.kind === "held")
        return { kind: "suppressed", reason: gate.reason } as const;
      retrySender = gate.sender;
      // Stable per physical retry, not per message. A lost UsageEvent must
      // not allow a second provider permit on a different message.
      const key = `recovery-retry-${createHash("sha256").update(initial.outreachAttemptId).digest("hex")}`;
      if (
        await first(
          tx,
          `SELECT id FROM whatsapp."ConversationMessage" WHERE "providerDispatchKey"=$1`,
          key,
        )
      )
        return {
          kind: "suppressed",
          reason: "already-admitted-or-sent",
        } as const;
    }
  }
  return { kind: "ready", retry, retrySender } as const;
}

export async function checkFollowUpRetry(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  followUpRetry: NonNullable<DispatchInput["followUpRetry"]>,
  readClock: FenceClock,
  clock: FenceClock,
) {
  const gate = await checkScheduledFollowUpRetryPermit(
    tx as Prisma.TransactionClient,
    context,
    {
      shopId: context.shopId,
      recoveryId: context.recoveryId,
      conversationId: context.id,
      attemptId: followUpRetry.outreachAttemptId,
      messageId: input.messageId!,
      recipient: input.recipient,
      expectedContent: followUpRetry.expectedContent,
      sourceKey: followUpRetry.recoveryCreditSourceKey,
      now: readClock(),
    },
  );
  if (gate.kind === "held")
    return { kind: "suppressed", reason: gate.reason } as const;
  if (
    !(await hasExactInitialCredit(tx, {
      shopId: context.shopId,
      idempotencyKey: followUpRetry.idempotencyKey,
      sourceKey: followUpRetry.recoveryCreditSourceKey,
      allowPaid: true,
      clock,
    }))
  )
    return {
      kind: "suppressed",
      reason: "allowance-opening-unavailable",
    } as const;
  const assessment = await first<{ id: string }>(
    tx,
    `
          SELECT "id" FROM "whatsapp"."ConversationModerationAssessment"
          WHERE "conversationMessageId"=$1 AND "conversationId"=$2 AND "shopId"=$3
            AND "subject"='AUTOMATION_MESSAGE' AND "inputKind"='TEXT' AND "decision"='ALLOW'
            AND "contentSha256"=$4 AND "policyVersion"=$5 LIMIT 1`,
    input.messageId,
    context.id,
    context.shopId,
    createHash("sha256")
      .update(followUpRetry.expectedContent, "utf8")
      .digest("hex"),
    moderationConfig().policyVersion,
  );
  if (!assessment)
    return {
      kind: "suppressed",
      reason: "moderation_content_stale",
    } as const;
  return gate;
}

/** The original prepared opener uses its own exact claim proof, not the
 * physical follow-up retry permit or the sequence-one funding exception. */
export async function checkPreparedScheduledFollowUpPermit(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  clock: FenceClock,
) {
  const scope = input.scheduledFollowUp!;
  const proof = await readPreparedScheduledFollowUp(
    tx as Prisma.TransactionClient,
    context,
    {
      shopId: input.shopId,
      recoveryId: input.recoveryId,
      conversationId: input.conversationId,
      attemptId: scope.attemptId,
      recipient: input.recipient,
      expectedControlRevision: input.expectedControlRevision,
      messageId: input.messageId!,
      expectedContent: input.expectedContent!,
      sourceKey: scope.sourceKey,
    },
    clock(),
  );
  if (proof.kind === "held")
    return { kind: "suppressed", reason: proof.reason } as const;
  const assessment = await first<{ id: string }>(
    tx,
    `
    SELECT id FROM whatsapp."ConversationModerationAssessment"
    WHERE "conversationMessageId"=$1 AND "conversationId"=$2 AND "shopId"=$3
      AND subject='AUTOMATION_MESSAGE' AND "inputKind"='TEXT' AND decision='ALLOW'
      AND "contentSha256"=$4 AND "policyVersion"=$5 LIMIT 1`,
    input.messageId,
    context.id,
    context.shopId,
    createHash("sha256").update(input.expectedContent!, "utf8").digest("hex"),
    moderationConfig().policyVersion,
  );
  return assessment
    ? ({ kind: "ready" } as const)
    : ({ kind: "suppressed", reason: "moderation_content_stale" } as const);
}
