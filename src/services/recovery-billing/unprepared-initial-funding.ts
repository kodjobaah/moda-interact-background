import type { Prisma } from "@prisma/client";
import { isUnusedInitialFunding } from "../../domain/deferred-initial-funding.js";
import { lockRecoveryContext } from "../recovery-conversation/recovery-conversation.sql.js";
import { findExactRecoveryReservationSource } from "../recovery-delivery-compensation/lineage.js";
import { requireLineage } from "../recovery-delivery-compensation/types.js";
import { readRecipientRetryWindow } from "../recovery-delivery-retry/recipient-window.js";
import { reactivateExactDeferredFunding } from "./deferred-initial-funding.js";
import {
  assertNoInitialMessageEvidence,
  readInitialAttempt,
} from "./initial-outreach-credit-evidence.js";
import type {
  InitialOutreachCreditIdentity,
  RecoveryBillingAdmissionResult,
} from "./recovery-billing.types.js";

/** Original sequence-one only. Absence of an attempt's outbound pointer is
 * not enough: prove there is no message, command or usage under the same
 * owner locks as provider admission. Never manufacture a prepared message.
 * Called only after normal checkout/consent/template preflight; final provider
 * admission still independently checks current eligibility and consent. */
export async function reactivateUnpreparedInitialFunding(
  tx: Prisma.TransactionClient,
  identity: InitialOutreachCreditIdentity,
  now: Date,
): Promise<RecoveryBillingAdmissionResult> {
  const scope = { ...identity, outboundMessageId: null };
  const pointer = await tx.conversation.findUnique({
    where: { checkoutRecoveryId: scope.recoveryId },
    select: { id: true },
  });
  requireLineage(pointer, "unprepared funding conversation missing");
  const owner = await lockRecoveryContext(tx, pointer.id, {
    shopId: scope.shopId,
    recoveryId: scope.recoveryId,
    contention: "nowait",
  });
  requireLineage(owner, "unprepared funding owner mismatch");
  await tx.$queryRaw`SELECT id FROM commerce."CheckoutRecovery" WHERE id=${scope.recoveryId} FOR UPDATE NOWAIT`;
  await tx.$queryRaw`SELECT id FROM commerce."RecoveryOutreachAttempt" WHERE id=${scope.outreachAttemptId} FOR UPDATE NOWAIT`;
  const attempt = await readInitialAttempt(tx, scope);
  const current = await tx.recoveryOutreachAttempt.findUniqueOrThrow({
    where: { id: attempt.id },
    select: {
      recipient: true,
      initiatedBy: true,
      closedAt: true,
      followUpDueAt: true,
      customerRespondedAt: true,
      deliveryRetryIntent: { select: { id: true } },
    },
  });
  requireLineage(
    attempt.sequence === 1 &&
      !attempt.id.startsWith("retry_") &&
      current.initiatedBy !== "HUMAN" &&
      !current.closedAt &&
      !current.followUpDueAt &&
      !current.customerRespondedAt &&
      !current.deliveryRetryIntent &&
      owner.mode === "AI" &&
      owner.recoveryStatus === "DETECTED" &&
      owner.inboundVersion === 0 &&
      !owner.lastInboundAt,
    "unprepared funding claim is not an open original initial",
  );
  const recovery = await tx.checkoutRecovery.findUniqueOrThrow({
    where: { id: scope.recoveryId },
    select: {
      generation: true,
      checkoutToken: true,
      completedAt: true,
      expiredAt: true,
    },
  });
  requireLineage(
    !recovery.completedAt &&
      !recovery.expiredAt &&
      !(await tx.checkoutRecovery.findFirst({
        where: {
          shopId: scope.shopId,
          checkoutToken: recovery.checkoutToken,
          generation: { gt: recovery.generation },
        },
        select: { id: true },
      })),
    "unprepared funding recovery is obsolete",
  );
  await assertNoInitialMessageEvidence(tx, scope, attempt);
  requireLineage(
    !(await tx.recoveryOutreachAttempt.count({
      where: { checkoutRecoveryId: scope.recoveryId, id: { not: attempt.id } },
    })) &&
      !(await tx.conversationMessage.count({
        where: { conversationId: owner.id, direction: "OUTBOUND" },
      })) &&
      !(await tx.merchantConversationSendCommand.count({
        where: { conversationId: owner.id },
      })),
    "unprepared funding has other communication evidence",
  );
  const source = await findExactRecoveryReservationSource(
    tx,
    scope.shopId,
    attempt.id,
  );
  requireLineage(
    source && isUnusedInitialFunding(source.reservation),
    "unprepared funding source is not unused",
  );
  const reservation = source.reservation;
  requireLineage(
    !(await tx.conversationAllowanceBlock.count({
      where: { creditReservationId: reservation.id },
    })) &&
      !(await tx.recoveryOutreachRetryIntent.count({
        where: { fundingReservationId: reservation.id },
      })) &&
      !(await tx.deferredRecoveryFundingReplacement.count({
        where: {
          reservationId: reservation.id,
          outboundMessageId: { not: null },
        },
      })) &&
      (!reservation.marketingDeferredAt ||
        reservation.marketingDeferredAt <= now),
    "unprepared funding already attributed",
  );
  const window = await readRecipientRetryWindow(tx, {
    intentId: null,
    recipient: current.recipient,
    now,
  });
  if (window.kind === "held")
    return { kind: "blocked", reason: "reservation-in-flight" };

  // Earlier pre-provider releases did not necessarily carry a deferral
  // marker. Only this locked proof of a clean original claim can establish
  // one. A period-close release, compensation or any historical message
  // remains ineligible; do not erase its evidence or reset the attempt.
  if (reservation.status === "RELEASED" && !reservation.marketingDeferredAt) {
    const marked = await tx.usageReservation.updateMany({
      where: {
        id: reservation.id,
        shopId: scope.shopId,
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
    requireLineage(marked.count === 1, "unprepared funding release changed");
    return reactivateExactDeferredFunding(
      tx,
      scope,
      { ...source, reservation: { ...reservation, marketingDeferredAt: now } },
      now,
      false,
    );
  }
  return reactivateExactDeferredFunding(tx, scope, source, now, false);
}
