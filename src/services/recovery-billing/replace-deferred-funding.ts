import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import {
  canonicalReplacementSourceKey,
  fundingOwnerSnapshot,
  sameFundingOwner,
} from "../../domain/deferred-funding-replacement.js";
import { isUnusedInitialFunding } from "../../domain/deferred-initial-funding.js";
import { isProvisionalInitialUsage } from "../../domain/terminal-initial-funding.js";
import {
  findExactRecoveryReservationSource,
  findExactReservationSource,
} from "../recovery-delivery-compensation/lineage.js";
import { requireLineage } from "../recovery-delivery-compensation/types.js";
import { readExactAutomatedUsage } from "../recovery-delivery-compensation/automated-usage.js";
import { transactionalRecoveryCapacity } from "./capacity-policy.js";
import {
  paidPeriodId,
  readReservedRecoveryFunding,
} from "./reserved-recovery-funding.js";
import type {
  ExistingInitialOutreachCreditInput,
  RecoveryBillingAdmissionResult,
  RecoveryPolicy,
} from "./recovery-billing.types.js";

/** Caller holds Shop -> Conversation -> recovery and has proven the exact
 * pre-provider attempt/message (or unprepared physical follow-up allowance).
 * Allocate with the existing owners, then transfer only the funding binding.
 * The allocation row is scratch data inside this same Serializable transaction;
 * no committed duplicate reservation, debit or allowance reference is created.
 */
export async function replaceDeferredFunding(
  tx: Prisma.TransactionClient,
  scope: ExistingInitialOutreachCreditInput,
  expectedReservationId: string,
  logicalKey: string,
  policy: RecoveryPolicy,
  now: Date,
  retry: boolean,
): Promise<RecoveryBillingAdmissionResult> {
  const previous = await findExactRecoveryReservationSource(
    tx,
    scope.shopId,
    scope.outreachAttemptId,
  );
  requireLineage(
    previous && previous.reservation.id === expectedReservationId,
    "replacement canonical source changed",
  );
  const old = previous.reservation;
  requireLineage(
    old.status === "RELEASED" &&
      old.marketingDeferredAt &&
      old.marketingDeferredAt <= now &&
      isUnusedInitialFunding(old),
    "replacement requires marked unused released funding",
  );
  requireLineage(
    !(await tx.recoveryOutreachRetryIntent.count({
      where: { fundingReservationId: old.id },
    })),
    "replacement source belongs to historical retry",
  );
  const usage = await tx.usageEvent.findUnique({
    where: { idempotencyKey: `recovery-outreach:${scope.outreachAttemptId}` },
    include: {
      committedReservation: { select: { id: true } },
      compensatedReservation: { select: { id: true } },
      recoveryCreditPurchase: { select: { id: true } },
      automaticRecoveryCreditRefund: { select: { id: true } },
      _count: { select: { corrections: true } },
    },
  });
  const shop = await tx.shop.findUniqueOrThrow({
    where: { id: scope.shopId },
    select: { platform: true },
  });
  requireLineage(
    scope.outboundMessageId === null
      ? !usage
      : usage &&
          usage.sourceId === scope.outboundMessageId &&
          usage.provider === shop.platform &&
          isProvisionalInitialUsage(usage, scope.shopId) &&
          !usage.recoveryCreditPurchase &&
          !usage.automaticRecoveryCreditRefund &&
          !usage.shopifyEventHandle &&
          !usage.reportedAt &&
          !usage.lastReportAttemptAt &&
          !usage.nextReportAt &&
          usage.reportAttemptCount === 0 &&
          !usage.providerErrorCode &&
          !usage.providerResponseSummary &&
          (
            await readExactAutomatedUsage(
              tx,
              scope.shopId,
              scope.outboundMessageId,
            )
          )?.id === usage.id,
    "replacement requires exact unreported provisional usage",
  );
  const allocationKey = createRecoveryIdempotencyKey(
    scope.shopId,
    `deferred-funding-allocation:${randomUUID()}`,
  );
  const capacity = transactionalRecoveryCapacity(
    tx,
    "planKind" in policy && policy.platform === "WOOCOMMERCE"
      ? policy
      : undefined,
  );
  const input = {
    shopId: scope.shopId,
    recoveryId: scope.recoveryId,
    outreachAttemptId: scope.outreachAttemptId,
    sourceKey: allocationKey,
  };
  const allocated =
    "planKind" in policy
      ? await capacity.admit({ ...input, policy })
      : await capacity.admitPostContract({ ...input, policy });
  const scratch = await findExactReservationSource(
    tx,
    scope.shopId,
    allocationKey,
  );
  if (allocated.kind === "blocked") {
    requireLineage(
      !scratch,
      "blocked replacement unexpectedly allocated funding",
    );
    return allocated;
  }
  requireLineage(
    scratch &&
      scratch.reservation.id !== old.id &&
      scratch.reservation.sourceKey === allocated.admission.sourceKey &&
      scratch.reservation.status === "RESERVED" &&
      !scratch.reservation.marketingDeferredAt &&
      !scratch.reservation.expiresAt &&
      isUnusedInitialFunding(scratch.reservation),
    "replacement allocation is not fresh unused funding",
  );
  const fresh = scratch.reservation;
  const period = scratch.kind === "paid" ? await paidPeriodId(tx, fresh) : null;
  requireLineage(
    scratch.kind !== "paid" || period,
    "replacement paid period missing",
  );
  const key = canonicalReplacementSourceKey({
    logicalKey,
    allocationKey,
    allocatedSourceKey: fresh.sourceKey,
    paidPeriodId: period,
  });
  requireLineage(
    key && (key !== old.sourceKey || !sameFundingOwner(old, fresh)),
    "replacement did not change funding source",
  );
  requireLineage(
    !(await tx.conversationAllowanceBlock.count({
      where: { creditReservationId: fresh.id },
    })) &&
      !(await tx.recoveryOutreachRetryIntent.count({
        where: { fundingReservationId: fresh.id },
      })),
    "replacement allocation already attributed",
  );
  const collision = await tx.usageReservation.findUnique({
    where: { sourceKey: key },
    select: { id: true },
  });
  requireLineage(
    !collision || collision.id === old.id,
    "replacement canonical key already exists",
  );
  const newUsagePeriod = usage
    ? (allocated.admission.policy.billingPeriod?.id ?? null)
    : null;
  await tx.deferredRecoveryFundingReplacement.create({
    data: {
      reservationId: old.id,
      shopId: scope.shopId,
      outreachAttemptId: scope.outreachAttemptId,
      outboundMessageId: scope.outboundMessageId,
      previousSourceKey: old.sourceKey,
      replacementSourceKey: key,
      previousOwnership: fundingOwnerSnapshot(old),
      replacementOwnership: fundingOwnerSnapshot(fresh),
      previousUsageBillingPeriodId: usage?.billingPeriodId ?? null,
      replacementUsageBillingPeriodId: newUsagePeriod,
      deferredAt: old.marketingDeferredAt,
      replacedAt: now,
    },
  });
  // Do NOT release the scratch reservation: its already-reserved capacity is
  // transferred to the canonical row. Both mutations roll back together.
  if (fresh.lifetimeCreditDay) {
    const detached = await tx.usageReservation.updateMany({
      where: {
        id: fresh.id,
        shopId: scope.shopId,
        status: "RESERVED",
        lifetimeCreditDay: fresh.lifetimeCreditDay,
      },
      data: { lifetimeCreditDay: null },
    });
    requireLineage(detached.count === 1, "replacement daily credit hold changed");
  }
  const removed = await tx.usageReservation.deleteMany({
    where: {
      id: fresh.id,
      shopId: scope.shopId,
      sourceKey: fresh.sourceKey,
      status: "RESERVED",
      committedUsageEventId: null,
      compensationUsageEventId: null,
    },
  });
  requireLineage(removed.count === 1, "replacement allocation changed");
  const rebound = await tx.usageReservation.updateMany({
    where: {
      id: old.id,
      shopId: scope.shopId,
      sourceKey: old.sourceKey,
      status: "RELEASED",
      marketingDeferredAt: old.marketingDeferredAt,
      committedUsageEventId: null,
      compensationUsageEventId: null,
    },
    data: {
      ...fundingOwnerSnapshot(fresh),
      sourceKey: key,
      status: "RESERVED",
      lifetimeCreditDay: fresh.lifetimeCreditDay,
      releaseReason: null,
      expiresAt: null,
      marketingDeferredAt: null,
    },
  });
  requireLineage(rebound.count === 1, "replacement canonical funding changed");
  if (usage && usage.billingPeriodId !== newUsagePeriod) {
    const changed = await tx.usageEvent.updateMany({
      where: {
        id: usage.id,
        shopId: scope.shopId,
        sourceId: scope.outboundMessageId,
        idempotencyKey: usage.idempotencyKey,
        billingPeriodId: usage.billingPeriodId,
        shopifyReportState: "NOT_APPLICABLE",
      },
      data: { billingPeriodId: newUsagePeriod },
    });
    requireLineage(
      changed.count === 1,
      "replacement provisional usage changed",
    );
  }
  const checked = await readReservedRecoveryFunding(
    tx,
    scope,
    retry,
    now,
    () => {},
  );
  requireLineage(
    checked.kind === "admitted" &&
      checked.reservationId === old.id &&
      checked.admission.sourceKey === key,
    "replacement canonical funding not proven",
  );
  return { kind: "admitted", admission: checked.admission };
}
