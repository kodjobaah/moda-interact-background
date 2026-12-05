import type { Prisma, PrismaClient } from "@prisma/client";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import prisma from "../../lib/db.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { lockRecoveryContext } from "../recovery-conversation/recovery-conversation.sql.js";
import { reactivateExactDeferredFunding } from "../recovery-billing/deferred-initial-funding.js";
import { readRecipientRetryWindow } from "../recovery-delivery-retry/recipient-window.js";
import {
  requireLineage,
  RecoveryCompensationLineageError,
} from "../recovery-delivery-compensation/types.js";
import { initialOutreachDiagnostic } from "../recovery-delivery-retry/error-diagnostic.js";
import { ExistingHoldSignal } from "../recovery-billing/reserved-recovery-funding.js";
import { CheckoutRecoveryLifetimePolicyUnavailableError } from "../recovery-lifetime/checkout-recovery-lifetime.js";
import {
  provePreparedScheduledFollowUp,
  readPreparedScheduledFollowUp,
  type ExactPreparedInput,
  type PreparedScheduledFollowUpEvidence,
} from "./prepared-scheduled-follow-up.js";

export type PreparedFundingRecovery =
  | PreparedScheduledFollowUpEvidence
  | { kind: "funding-deferred"; reason: string };

const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

class PreparedFundingPaused extends Error {}

/** Worker-only reactivation. The shared final permit remains read-only.
 * Owner locks serialize this with allowance repair, cancellation and provider
 * admission. Never recover a reservation attached to an uncertain dispatch. */
export async function recoverPreparedScheduledFollowUpFundingInTransaction(
  tx: Prisma.TransactionClient,
  input: ExactPreparedInput,
  now: Date,
): Promise<PreparedFundingRecovery> {
  const owner = await lockRecoveryContext(tx, input.conversationId);
  if (!owner)
    return { kind: "held", reason: "scheduled-follow-up-owner-changed" };
  const proof = await provePreparedScheduledFollowUp(tx, owner, input, now);
  if (proof.kind === "held") return proof;
  const source = proof.source;
  const reservation = source.reservation;
  if (
    reservation.status === "RESERVED" &&
    (!reservation.expiresAt || reservation.expiresAt > now)
  )
    return readPreparedScheduledFollowUp(tx, owner, input, now);

  const window = await readRecipientRetryWindow(tx, {
    intentId: null,
    recipient: input.recipient,
    now,
  });
  if (window.kind === "held")
    return { kind: "funding-deferred", reason: window.reason };

  // The exact prepared-message proof already established unused funding and
  // provisional usage. Mark a definitive unmarked release in this transaction,
  // as the existing unprepared follow-up recovery does. Do not clear any
  // historical release reason, compensation, or provider evidence.
  let deferredSource = source;
  if (reservation.status === "RELEASED" && !reservation.marketingDeferredAt) {
    const marked = await tx.usageReservation.updateMany({
      where: {
        id: reservation.id,
        shopId: input.shopId,
        sourceKey: reservation.sourceKey,
        status: "RELEASED",
        marketingDeferredAt: null,
        releaseReason: null,
        committedUsageEventId: null,
        compensationUsageEventId: null,
        compensationReason: null,
        compensationDisposition: null,
        compensatedAt: null,
      },
      data: { marketingDeferredAt: now },
    });
    requireLineage(marked.count === 1, "prepared follow-up release changed");
    deferredSource = {
      ...source,
      reservation: { ...reservation, marketingDeferredAt: now },
    };
  }
  const outcome = await reactivateExactDeferredFunding(
    tx,
    {
      shopId: input.shopId,
      recoveryId: input.recoveryId,
      outreachAttemptId: input.attemptId,
      outboundMessageId: proof.messageId,
    },
    deferredSource,
    now,
    false,
  );
  if (outcome.kind === "blocked")
    return { kind: "funding-deferred", reason: outcome.reason };
  // Original outreach accounting does not enforce the automation pause in its
  // capacity callback. Roll back reactivation if it returned a paused policy.
  if (outcome.admission.policy.automatedWhatsappPaused)
    throw new PreparedFundingPaused("paused");
  const current = await readPreparedScheduledFollowUp(
    tx,
    owner,
    {
      ...input,
      messageId: proof.messageId,
      sourceKey: outcome.admission.sourceKey,
    },
    now,
  );
  requireLineage(
    current.kind === "ready" && current.blockId === proof.blockId,
    "reactivated prepared follow-up funding not proven",
  );
  return current;
}

export async function recoverPreparedScheduledFollowUpFunding(
  input: ExactPreparedInput,
  db: Pick<PrismaClient, "$transaction"> = prisma,
): Promise<PreparedFundingRecovery> {
  try {
    return await db.$transaction(
      (tx) =>
        recoverPreparedScheduledFollowUpFundingInTransaction(
          tx,
          input,
          new Date(),
        ),
      { isolationLevel: "Serializable" },
    );
  } catch (error) {
    logger.error("recovery.follow_up.prepared_funding_recovery_failed", {
      recoveryId: input.recoveryId,
      outreachAttemptId: input.attemptId,
      sourceError: initialOutreachDiagnostic(error),
    });
    if (error instanceof PreparedFundingPaused)
      return { kind: "funding-deferred", reason: "paused" };
    if (
      error instanceof RecoveryCompensationLineageError ||
      error instanceof ExistingHoldSignal ||
      error instanceof CheckoutRecoveryLifetimePolicyUnavailableError
    )
      return {
        kind: "held",
        reason: "scheduled-follow-up-evidence-unavailable",
      };
    throw error;
  }
}
