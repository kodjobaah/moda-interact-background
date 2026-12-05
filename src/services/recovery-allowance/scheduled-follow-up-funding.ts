import type { Prisma } from "@prisma/client";
import { isUnusedInitialFunding } from "../../domain/deferred-initial-funding.js";
import { isFollowUpRetryBlock } from "../../domain/recovery-follow-up-retry-allowance.js";
import { reactivateExactDeferredFunding } from "../recovery-billing/deferred-initial-funding.js";
import type { RecoveryBillingAdmissionResult } from "../recovery-billing/recovery-billing.types.js";
import { readReservedRecoveryFunding } from "../recovery-billing/reserved-recovery-funding.js";
import {
  lockRecoveryContext,
  readRecoveryWindowEvidence,
} from "../recovery-conversation/recovery-conversation.sql.js";
import { findExactRecoveryReservationSource } from "../recovery-delivery-compensation/lineage.js";
import { requireLineage } from "../recovery-delivery-compensation/types.js";
import { readRecipientRetryWindow } from "../recovery-delivery-retry/recipient-window.js";
import {
  isCheckoutRecoveryWithinLifetime,
  PersistedCheckoutRecoveryLifetimeReader,
} from "../recovery-lifetime/checkout-recovery-lifetime.js";
import { hasLocalNoContact } from "../whatsapp-contact-opt-out/local-no-contact.js";

export type ScheduledFollowUpFundingInput = {
  shopId: string;
  recoveryId: string;
  attemptId: string;
  intent: { id: string; token: string };
};
export type ScheduledFollowUpFunding =
  | { kind: "absent" }
  | { kind: "held"; reason: "reservation-in-flight" }
  | RecoveryBillingAdmissionResult;

const held = (): ScheduledFollowUpFunding => ({
  kind: "held",
  reason: "reservation-in-flight",
});

/** Only the original scheduled sequence-two claim, with the live allowance
 * lease and no historical outbound evidence. The caller has already passed
 * normal preparation and consent checks. This is not a provider permit. */
export async function resumeScheduledFollowUpFunding(
  tx: Prisma.TransactionClient,
  input: ScheduledFollowUpFundingInput,
  now: Date,
): Promise<ScheduledFollowUpFunding> {
  const pointer = await tx.conversation.findUnique({
    where: { checkoutRecoveryId: input.recoveryId },
    select: { id: true },
  });
  requireLineage(pointer, "scheduled follow-up conversation missing");
  const owner = await lockRecoveryContext(tx, pointer.id);
  requireLineage(
    owner &&
      owner.shopId === input.shopId &&
      owner.recoveryId === input.recoveryId,
    "scheduled follow-up owner mismatch",
  );
  await tx.$queryRaw`SELECT id FROM commerce."CheckoutRecovery" WHERE id=${input.recoveryId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM commerce."RecoveryOutreachAttempt" WHERE id=${input.attemptId} FOR UPDATE`;
  const block = await tx.conversationAllowanceBlock.findUnique({
    where: { id: input.intent.id },
  });
  requireLineage(
    block &&
      !isFollowUpRetryBlock(block.id) &&
      block.shopId === input.shopId &&
      block.conversationId === owner.id &&
      block.fundingKind === "FOLLOW_UP" &&
      block.state === "PENDING" &&
      block.repairLeaseToken === input.intent.token &&
      block.repairLeaseUntil &&
      block.repairLeaseUntil > now &&
      block.repairDeadlineAt &&
      block.repairDeadlineAt > now,
    "scheduled follow-up funding lease or block invalid",
  );
  const attempt = await tx.recoveryOutreachAttempt.findUnique({
    where: { id: input.attemptId },
    include: { deliveryRetryIntent: { select: { id: true } } },
  });
  requireLineage(
    attempt &&
      attempt.checkoutRecoveryId === input.recoveryId &&
      attempt.sequence === 2 &&
      attempt.trigger === "NO_RESPONSE_FOLLOW_UP" &&
      attempt.initiatedBy === "AUTOMATION" &&
      attempt.initiationKey === `scheduled-no-response:${input.recoveryId}` &&
      attempt.claimedAt &&
      attempt.status === "PENDING" &&
      !attempt.outboundMessageId &&
      !attempt.sentAt &&
      !attempt.failureCode &&
      !attempt.closedAt &&
      !attempt.customerRespondedAt &&
      !attempt.followUpDueAt &&
      !attempt.deliveryRetryIntent,
    "scheduled follow-up is not an open original claim",
  );
  const source = await findExactRecoveryReservationSource(
    tx,
    input.shopId,
    attempt.id,
  );
  if (!source) {
    requireLineage(
      !block.creditReservationId,
      "scheduled follow-up source missing",
    );
    return { kind: "absent" };
  }
  const reservation = source.reservation;
  requireLineage(
    isUnusedInitialFunding(reservation) &&
      (!block.creditReservationId ||
        block.creditReservationId === reservation.id) &&
      (!reservation.marketingDeferredAt ||
        reservation.marketingDeferredAt <= now),
    "scheduled follow-up source is not unused",
  );
  requireLineage(
    !(await tx.usageEvent.findUnique({
      where: { idempotencyKey: `recovery-outreach:${attempt.id}` },
      select: { id: true },
    })) &&
      !(await tx.conversationMessage.count({
        where: {
          conversationId: owner.id,
          direction: "OUTBOUND",
          allowanceBlock: { is: { fundingKind: "FOLLOW_UP" } },
        },
      })) &&
      !(await tx.merchantConversationSendCommand.count({
        where: { recoveryOutreachAttemptId: attempt.id },
      })) &&
      !(await tx.conversationAllowanceBlock.count({
        where: { creditReservationId: reservation.id, id: { not: block.id } },
      })) &&
      !(await tx.recoveryOutreachRetryIntent.count({
        where: { fundingReservationId: reservation.id },
      })) &&
      !(await tx.deferredRecoveryFundingReplacement.count({
        where: {
          reservationId: reservation.id,
          outboundMessageId: { not: null },
        },
      })),
    "scheduled follow-up has historical communication or funding evidence",
  );
  if (owner.mode !== "AI" || owner.recoveryStatus !== "MESSAGE_SENT")
    return held();
  const evidence = await readRecoveryWindowEvidence(tx, {
    recoveryId: input.recoveryId,
    conversationId: owner.id,
    now,
    lockInitial: true,
  });
  if (
    !evidence?.initialSentAt ||
    evidence.initialSentAt > now ||
    !evidence.followUpDueAt ||
    evidence.followUpDueAt > now ||
    evidence.recipient !== attempt.recipient ||
    evidence.verifiedInboundAt ||
    (owner.lastInboundAt && owner.lastInboundAt >= evidence.initialSentAt) ||
    (await tx.conversationMessage.count({
      where: {
        conversationId: owner.id,
        direction: "INBOUND",
        createdAt: { gte: evidence.initialSentAt },
      },
    })) ||
    (await hasLocalNoContact(tx, {
      shopId: input.shopId,
      recipient: attempt.recipient,
    }))
  )
    return held();
  const recovery = await tx.checkoutRecovery.findUniqueOrThrow({
    where: { id: input.recoveryId },
    select: {
      generation: true,
      checkoutToken: true,
      lastExternalActivityAt: true,
      completedAt: true,
      expiredAt: true,
    },
  });
  if (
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
    return held();
  const window = await readRecipientRetryWindow(tx, {
    intentId: null,
    recipient: attempt.recipient,
    now,
  });
  if (window.kind === "held") return held();
  const scope = {
    shopId: input.shopId,
    recoveryId: input.recoveryId,
    outreachAttemptId: attempt.id,
    outboundMessageId: null,
  };
  if (
    reservation.status === "RESERVED" &&
    (!reservation.expiresAt || reservation.expiresAt > now)
  ) {
    const checked = await readReservedRecoveryFunding(
      tx,
      scope,
      false,
      now,
      () => {},
    );
    return checked.kind === "admitted" &&
      checked.reservationId === reservation.id
      ? { kind: "admitted", admission: checked.admission }
      : held();
  }
  // A definitive pre-provider release may predate the existing deferral marker.
  // The exact owner/lease and absence of historical evidence above are required
  // before using the existing audited accounting reactivation path.
  if (reservation.status === "RELEASED" && !reservation.marketingDeferredAt) {
    const marked = await tx.usageReservation.updateMany({
      where: {
        id: reservation.id,
        shopId: input.shopId,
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
    requireLineage(marked.count === 1, "scheduled follow-up release changed");
    return reactivateExactDeferredFunding(
      tx,
      scope,
      {
        ...source,
        reservation: { ...reservation, marketingDeferredAt: now },
      },
      now,
      false,
    );
  }
  return reactivateExactDeferredFunding(tx, scope, source, now, false);
}
