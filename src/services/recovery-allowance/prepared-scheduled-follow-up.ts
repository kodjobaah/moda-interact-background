import type { Prisma, PrismaClient } from "@prisma/client";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import prisma from "../../lib/db.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { isFollowUpRetryBlock } from "../../domain/recovery-follow-up-retry-allowance.js";
import { isUnusedInitialFunding } from "../../domain/deferred-initial-funding.js";
import { isProvisionalInitialUsage } from "../../domain/terminal-initial-funding.js";
import {
  isCheckoutRecoveryWithinLifetime,
  PersistedCheckoutRecoveryLifetimeReader,
  CheckoutRecoveryLifetimePolicyUnavailableError,
} from "../recovery-lifetime/checkout-recovery-lifetime.js";
import {
  lockRecoveryContext,
  readRecoveryWindowEvidence,
  type RecoveryContext,
} from "../recovery-conversation/recovery-conversation.sql.js";
import { readExactAutomatedUsage } from "../recovery-delivery-compensation/automated-usage.js";
import { findExactRecoveryReservationSource } from "../recovery-delivery-compensation/lineage.js";
import {
  RecoveryCompensationLineageError,
  type RecoverySource,
} from "../recovery-delivery-compensation/types.js";
import { initialOutreachDiagnostic } from "../recovery-delivery-retry/error-diagnostic.js";
import {
  ExistingHoldSignal,
  readReservedRecoveryFunding,
} from "../recovery-billing/reserved-recovery-funding.js";
import type { RecoveryBillingAdmission } from "../recovery-billing/recovery-billing.types.js";
import { hasLocalNoContact } from "../whatsapp-contact-opt-out/local-no-contact.js";

export type PreparedScheduledFollowUpScope = {
  shopId: string;
  recoveryId: string;
  conversationId: string;
  attemptId: string;
  recipient: string;
  expectedControlRevision: number;
};
export type PreparedScheduledFollowUpEvidence =
  | { kind: "held"; reason: string }
  | {
      kind: "ready";
      messageId: string;
      blockId: string;
      admission: RecoveryBillingAdmission;
    };
export type ExactPreparedInput = PreparedScheduledFollowUpScope & {
  messageId?: string;
  expectedContent?: string;
  sourceKey?: string;
};
const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});
type Held = Extract<PreparedScheduledFollowUpEvidence, { kind: "held" }>;
export type PreparedScheduledFollowUpLineage =
  | Held
  | {
      kind: "proven";
      messageId: string;
      blockId: string;
      source: RecoverySource;
    };
const held = (reason: string): Held => ({
  kind: "held",
  reason,
});

/** Read-only proof for an original scheduled follow-up's sole funded opener.
 * Caller holds Shop -> Conversation locks. Never reactivate, reserve, release,
 * settle or grant a provider permit here. Re-run inside the final SQL fence. */
export async function provePreparedScheduledFollowUp(
  tx: Prisma.TransactionClient,
  owner: RecoveryContext,
  input: ExactPreparedInput,
  now: Date,
): Promise<PreparedScheduledFollowUpLineage> {
  if (
    owner.id !== input.conversationId ||
    owner.shopId !== input.shopId ||
    owner.recoveryId !== input.recoveryId ||
    owner.mode !== "AI" ||
    owner.revision !== input.expectedControlRevision ||
    owner.recoveryStatus !== "MESSAGE_SENT"
  )
    return held("scheduled-follow-up-owner-changed");
  await tx.$queryRaw`SELECT id FROM commerce."CheckoutRecovery" WHERE id=${input.recoveryId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM public."BackgroundRuntimeConfig" WHERE id='default' FOR SHARE`;
  const recovery = await tx.checkoutRecovery.findUnique({
    where: { id: input.recoveryId },
  });
  if (
    !recovery ||
    recovery.shopId !== input.shopId ||
    recovery.status !== "MESSAGE_SENT" ||
    recovery.completedAt ||
    recovery.expiredAt ||
    !isCheckoutRecoveryWithinLifetime({
      lastExternalActivityAt: recovery.lastExternalActivityAt,
      now,
      checkoutRecoveryLifetimeDays:
        await new PersistedCheckoutRecoveryLifetimeReader(tx).read(),
    }) ||
    (await tx.checkoutRecovery.findFirst({
      where: {
        shopId: input.shopId,
        checkoutToken: recovery.checkoutToken,
        generation: { gt: recovery.generation },
      },
      select: { id: true },
    }))
  )
    return held("scheduled-follow-up-recovery-obsolete");
  const window = await readRecoveryWindowEvidence(tx, {
    recoveryId: input.recoveryId,
    conversationId: owner.id,
    now,
    lockInitial: true,
  });
  if (
    !window?.initialSentAt ||
    window.initialSentAt > now ||
    !window.followUpDueAt ||
    window.followUpDueAt > now ||
    window.recipient !== input.recipient ||
    window.verifiedInboundAt ||
    (owner.lastInboundAt && owner.lastInboundAt >= window.initialSentAt) ||
    (await tx.conversationMessage.count({
      where: {
        conversationId: owner.id,
        direction: "INBOUND",
        createdAt: { gte: window.initialSentAt },
      },
    })) ||
    (await hasLocalNoContact(tx, {
      shopId: input.shopId,
      recipient: input.recipient,
    }))
  )
    return held("scheduled-follow-up-window-closed");
  const initial = await tx.recoveryOutreachAttempt.findUnique({
    where: { id: window.initialAttemptId },
    include: { outboundMessage: true },
  });
  // Retry chains have a separate, stronger lineage proof. Do not expand that
  // scope by treating an arbitrary effective initial as an original send.
  if (
    !initial ||
    initial.checkoutRecoveryId !== recovery.id ||
    initial.sequence !== 1 ||
    initial.trigger !== "INITIAL" ||
    initial.status !== "NO_RESPONSE" ||
    initial.customerRespondedAt ||
    initial.closedAt ||
    !initial.outboundMessage ||
    initial.outboundMessage.conversationId !== owner.id ||
    initial.outboundMessage.direction !== "OUTBOUND" ||
    !initial.outboundMessage.providerMessageId ||
    !initial.outboundMessage.sentAt ||
    initial.outboundMessage.failedAt ||
    !["SENT", "DELIVERED", "READ"].includes(initial.outboundMessage.status) ||
    initial.outboundMessage.sentAt.getTime() !==
      window.initialSentAt.getTime() ||
    (await tx.recoveryOutreachAttempt.count({
      where: { checkoutRecoveryId: recovery.id, sequence: { gte: 3 } },
    }))
  )
    return held("scheduled-follow-up-initial-lineage");
  await tx.$queryRaw`SELECT id FROM commerce."RecoveryOutreachAttempt" WHERE id=${input.attemptId} FOR UPDATE`;
  const attempt = await tx.recoveryOutreachAttempt.findUnique({
    where: { id: input.attemptId },
    include: { deliveryRetryIntent: { select: { id: true } } },
  });
  if (
    !attempt ||
    attempt.checkoutRecoveryId !== recovery.id ||
    attempt.sequence !== 2 ||
    attempt.trigger !== "NO_RESPONSE_FOLLOW_UP" ||
    attempt.initiatedBy !== "AUTOMATION" ||
    attempt.initiationKey !== `scheduled-no-response:${recovery.id}` ||
    !attempt.claimedAt ||
    attempt.status !== "PENDING" ||
    attempt.recipient !== input.recipient ||
    attempt.outboundMessageId ||
    attempt.sentAt ||
    attempt.failureCode ||
    attempt.closedAt ||
    attempt.customerRespondedAt ||
    attempt.followUpDueAt ||
    attempt.deliveryRetryIntent ||
    (await tx.merchantConversationSendCommand.count({
      where: { recoveryOutreachAttemptId: attempt.id },
    }))
  )
    return held("scheduled-follow-up-claim-changed");
  const usage = await tx.usageEvent.findUnique({
    where: { idempotencyKey: `recovery-outreach:${attempt.id}` },
    include: {
      committedReservation: { select: { id: true } },
      compensatedReservation: { select: { id: true } },
      recoveryCreditPurchase: { select: { id: true } },
      automaticRecoveryCreditRefund: { select: { id: true } },
      _count: { select: { corrections: true } },
    },
  });
  if (
    !usage?.sourceId ||
    !isProvisionalInitialUsage(usage, input.shopId) ||
    usage.recoveryCreditPurchase ||
    usage.automaticRecoveryCreditRefund ||
    usage.shopifyEventHandle ||
    usage.reportAttemptCount !== 0 ||
    usage.nextReportAt ||
    usage.lastReportAttemptAt ||
    usage.reportedAt ||
    usage.providerErrorCode ||
    usage.providerResponseSummary ||
    (input.messageId !== undefined && usage.sourceId !== input.messageId)
  )
    return held("scheduled-follow-up-usage-mismatch");
  await tx.$queryRaw`SELECT id FROM whatsapp."ConversationMessage" WHERE id=${usage.sourceId} FOR UPDATE`;
  const message = await tx.conversationMessage.findUnique({
    where: { id: usage.sourceId },
    include: {
      recoveryOutreachAttempt: { select: { id: true } },
      merchantSendCommand: { select: { id: true } },
      deliveryRetryIntent: { select: { id: true } },
      _count: { select: { deliveryParts: true } },
    },
  });
  if (
    !message ||
    message.conversationId !== owner.id ||
    message.direction !== "OUTBOUND" ||
    message.senderType !== "AUTOMATION" ||
    message.contentType !== "TEXT" ||
    message.status !== "PENDING" ||
    !message.allowanceBlockId ||
    message.recoveryOutreachAttempt ||
    message.merchantSendCommand ||
    message.deliveryRetryIntent ||
    message._count.deliveryParts ||
    message.outboundPresentation !== null ||
    message.inReplyToProviderId ||
    message.providerDispatchKey ||
    message.providerDispatchAdmittedAt ||
    message.providerDispatchControlRevision !== null ||
    message.dispatchProviderAccountId ||
    message.dispatchProviderPhoneNumberId ||
    message.providerMessageId ||
    message.sentAt ||
    message.deliveredAt ||
    message.readAt ||
    message.failedAt ||
    message.providerFailureCode ||
    (input.expectedContent !== undefined &&
      message.content !== input.expectedContent) ||
    (await readExactAutomatedUsage(tx, input.shopId, message.id))?.id !==
      usage.id
  )
    return held("scheduled-follow-up-message-not-pre-permit");
  const block = await tx.conversationAllowanceBlock.findUnique({
    where: { id: message.allowanceBlockId },
  });
  if (
    !block ||
    isFollowUpRetryBlock(block.id) ||
    block.shopId !== input.shopId ||
    block.conversationId !== owner.id ||
    block.fundingKind !== "FOLLOW_UP" ||
    block.state !== "PENDING" ||
    !block.creditReservationId ||
    !block.repairAt ||
    !block.repairDeadlineAt ||
    block.repairDeadlineAt <= now ||
    block.repairLeaseToken ||
    block.repairLeaseUntil ||
    (await tx.conversationMessage.count({
      where: { allowanceBlockId: block.id, id: { not: message.id } },
    })) ||
    (await tx.conversationAllowanceBlock.count({
      where: { conversationId: owner.id, ordinal: { gt: block.ordinal } },
    })) ||
    (await tx.conversationMessage.count({
      where: {
        conversationId: owner.id,
        direction: "OUTBOUND",
        allowanceBlock: { is: { fundingKind: "FOLLOW_UP" } },
        id: { not: message.id },
      },
    }))
  )
    return held("scheduled-follow-up-allowance-unavailable");
  const source = await findExactRecoveryReservationSource(
    tx,
    input.shopId,
    attempt.id,
  );
  if (
    !source ||
    source.reservation.id !== block.creditReservationId ||
    !isUnusedInitialFunding(source.reservation) ||
    (source.reservation.status === "RESERVED" &&
      source.reservation.marketingDeferredAt) ||
    (source.reservation.marketingDeferredAt &&
      source.reservation.marketingDeferredAt > now) ||
    (input.sourceKey !== undefined &&
      source.reservation.sourceKey !== input.sourceKey) ||
    (await tx.recoveryOutreachRetryIntent.count({
      where: { fundingReservationId: source.reservation.id },
    }))
  )
    return held("scheduled-follow-up-funding-lineage");
  return { kind: "proven", messageId: message.id, blockId: block.id, source };
}

/** Read-only permit proof. Released or expired funding never authorises a
 * provider send; the worker must recover it in a separate transaction. */
export async function readPreparedScheduledFollowUp(
  tx: Prisma.TransactionClient,
  owner: RecoveryContext,
  input: ExactPreparedInput,
  now: Date,
): Promise<PreparedScheduledFollowUpEvidence> {
  const proof = await provePreparedScheduledFollowUp(tx, owner, input, now);
  if (proof.kind === "held") return proof;
  const { reservation } = proof.source;
  if (reservation.status !== "RESERVED" || reservation.marketingDeferredAt)
    return held("scheduled-follow-up-funding-lineage");
  if (reservation.expiresAt && reservation.expiresAt <= now)
    return held("scheduled-follow-up-funding-unavailable");
  const checked = await readReservedRecoveryFunding(
    tx,
    {
      shopId: input.shopId,
      recoveryId: input.recoveryId,
      outreachAttemptId: input.attemptId,
      outboundMessageId: proof.messageId,
    },
    false,
    now,
    () => {},
  );
  if (
    checked.kind !== "admitted" ||
    checked.reservationId !== reservation.id ||
    checked.admission.sourceKey !== reservation.sourceKey ||
    checked.admission.policy.automatedWhatsappPaused
  )
    return held("scheduled-follow-up-funding-unavailable");
  return {
    kind: "ready",
    messageId: proof.messageId,
    blockId: proof.blockId,
    admission: checked.admission,
  };
}

export async function inspectPreparedScheduledFollowUp(
  input: ExactPreparedInput,
  db: Pick<PrismaClient, "$transaction"> = prisma,
): Promise<PreparedScheduledFollowUpEvidence> {
  try {
    const result = await db.$transaction(async (tx) => {
      const owner = await lockRecoveryContext(tx, input.conversationId);
      return owner
        ? readPreparedScheduledFollowUp(tx, owner, input, new Date())
        : held("scheduled-follow-up-owner-changed");
    });
    if (result.kind === "held")
      logger.debug("recovery.follow_up.prepared_inspection_held", {
        recoveryId: input.recoveryId,
        outreachAttemptId: input.attemptId,
        reason: result.reason,
      });
    return result;
  } catch (error) {
    logger.error("recovery.follow_up.prepared_inspection_failed", {
      recoveryId: input.recoveryId,
      outreachAttemptId: input.attemptId,
      sourceError: initialOutreachDiagnostic(error),
    });
    if (
      error instanceof RecoveryCompensationLineageError ||
      error instanceof ExistingHoldSignal ||
      error instanceof CheckoutRecoveryLifetimePolicyUnavailableError
    )
      return held("scheduled-follow-up-evidence-unavailable");
    throw error;
  }
}

/** Scheduler-only eligibility proof. No credit mutation or provider permit.
 * A recoverable released or expired reservation may need the same job back. */
export async function isPreparedScheduledFollowUpRepairable(
  input: ExactPreparedInput,
  db: Pick<PrismaClient, "$transaction">,
  now: Date,
): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const owner = await lockRecoveryContext(tx, input.conversationId);
    return (
      !!owner &&
      (await provePreparedScheduledFollowUp(tx, owner, input, now)).kind ===
        "proven"
    );
  });
}
