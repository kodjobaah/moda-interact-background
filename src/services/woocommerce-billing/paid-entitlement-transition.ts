import {
  BillingPeriodCloseReason,
  BillingPeriodEntitlementCounterKind,
  BillingPeriodStatus,
  BillingPlanKind,
  SubscriptionProjectionStatus,
} from "@prisma/client";
import type { Prisma } from "@prisma/client";

import { closeBillingPeriod } from "../billing-period-transition/close-billing-period.js";
import {
  ensureSuccessorBillingPeriod,
  findCompatibleSuccessorBillingPeriod,
} from "../billing-period-transition/successor-billing-period.js";
import { endWooPaidSubscription } from "./subscription-period-projection.js";
import {
  currentWooEntitlementWindow,
  isStripeSubscriptionReference,
  nextWooEntitlementReconciliationAt,
  type WooEntitlementWindow,
} from "./paid-entitlement-window.js";

type Transaction = Prisma.TransactionClient;
type CurrentSubscription = Prisma.SubscriptionGetPayload<{
  include: {
    plan: true;
    billingPeriod: { include: { entitlementCounters: true } };
  };
}>;

export type WooPaidEntitlementOutcome =
  "rolled-over" | "frozen" | "ended" | "unchanged";

export async function reconcileWooPaidSubscriptionInTransaction(
  transaction: Transaction,
  current: CurrentSubscription,
  now: Date,
): Promise<WooPaidEntitlementOutcome> {
  if (
    current.status !== SubscriptionProjectionStatus.ACTIVE ||
    current.plan?.kind !== BillingPlanKind.PAID_METERED ||
    !current.providerSubscriptionId
  )
    return "unchanged";

  const coverageEnd = current.providerCoverageEndAt;
  if (
    current.cancelAtPeriodEnd &&
    coverageEnd &&
    coverageEnd.getTime() <= now.getTime()
  ) {
    await endWooPaidSubscription(
      transaction,
      current,
      current.providerSubscriptionId,
      coverageEnd,
      now,
    );
    return "ended";
  }
  if (!coverageEnd || coverageEnd.getTime() <= now.getTime()) {
    await transaction.subscription.update({
      where: { id: current.id },
      data: {
        status: SubscriptionProjectionStatus.FROZEN,
        nextReconcileAt: null,
        lastSyncedAt: now,
      },
    });
    return "frozen";
  }

  const period = requireOpenPeriod(current);
  if (isStripeSubscriptionReference(current.providerSubscriptionId)) {
    // Previously opened Stripe periods used the Woo 30-day boundary.
    await alignStripePeriodEnd(transaction, current, coverageEnd);
    return "unchanged";
  }
  const previousPeriodEnd = period.periodEnd;
  if (previousPeriodEnd.getTime() > now.getTime()) {
    await transaction.subscription.update({
      where: { id: current.id },
      data: {
        nextReconcileAt: nextWooEntitlementReconciliationAt(
          previousPeriodEnd,
          coverageEnd,
        ),
      },
    });
    return "unchanged";
  }

  return rollWooPaidPeriod(
    transaction,
    current,
    currentWooEntitlementWindow(previousPeriodEnd, now),
    coverageEnd,
    now,
  );
}

export async function applyStripePaidPeriod(
  transaction: Transaction,
  current: CurrentSubscription,
  periodStart: Date | null,
  periodEnd: Date,
  now: Date,
): Promise<{ rolledOver: boolean; periodEnd: Date }> {
  const currentPeriod = requireOpenPeriod(current);
  const start = periodStart ?? current.providerCoverageEndAt;
  if (
    start &&
    start > currentPeriod.periodStart &&
    periodEnd > currentPeriod.periodEnd &&
    start <= now &&
    periodEnd > now
  ) {
    const outcome = await rollWooPaidPeriod(
      transaction,
      current,
      {
        periodStart: start,
        periodEnd,
      },
      periodEnd,
      now,
    );
    return { rolledOver: outcome === "rolled-over", periodEnd };
  }
  if (
    periodEnd > now &&
    (!start ||
      start <= currentPeriod.periodStart ||
      current.providerCoverageEndAt?.getTime() === periodEnd.getTime())
  ) {
    await alignStripePeriodEnd(transaction, current, periodEnd);
    return { rolledOver: false, periodEnd };
  }
  return { rolledOver: false, periodEnd: currentPeriod.periodEnd };
}

function requireOpenPeriod(current: CurrentSubscription) {
  const period = current.billingPeriod;
  if (
    !current.currentPeriodEnd ||
    !current.currentPeriodStart ||
    !period ||
    current.billingPeriodId !== period.id ||
    period.status !== BillingPeriodStatus.OPEN ||
    period.planKindSnapshot !== BillingPlanKind.PAID_METERED ||
    period.periodStart.getTime() !== current.currentPeriodStart.getTime() ||
    period.periodEnd.getTime() !== current.currentPeriodEnd.getTime()
  ) {
    throw new Error("Woo current paid entitlement period is inconsistent");
  }
  return period;
}

async function alignStripePeriodEnd(
  transaction: Transaction,
  current: CurrentSubscription,
  coverageEnd: Date,
): Promise<void> {
  const period = requireOpenPeriod(current);
  if (coverageEnd <= period.periodStart)
    throw new Error(
      "Stripe coverage does not cover the open entitlement period",
    );
  const boundaryChanged = period.periodEnd.getTime() !== coverageEnd.getTime();
  if (boundaryChanged) {
    await transaction.billingPeriod.update({
      where: { id: period.id },
      data: { periodEnd: coverageEnd },
    });
  }
  if (
    boundaryChanged ||
    current.nextReconcileAt?.getTime() !== coverageEnd.getTime()
  ) {
    await transaction.subscription.update({
      where: { id: current.id },
      data: { currentPeriodEnd: coverageEnd, nextReconcileAt: coverageEnd },
    });
  }
}

async function rollWooPaidPeriod(
  transaction: Transaction,
  current: CurrentSubscription,
  window: WooEntitlementWindow,
  coverageEnd: Date,
  now: Date,
): Promise<WooPaidEntitlementOutcome> {
  const period = requireOpenPeriod(current);
  const plan = current.plan;
  if (!plan || plan.kind !== BillingPlanKind.PAID_METERED)
    throw new Error("Woo paid plan is missing");
  const allowance = plan.includedRecoveryConversationAllowance;
  if (!Number.isSafeInteger(allowance) || (allowance ?? -1) < 0) {
    throw new Error("Woo paid plan allowance is invalid");
  }
  const successorInput = {
    shopId: current.shopId,
    subscriptionId: current.id,
    planId: plan.id,
    shopifyPlanHandleSnapshot: plan.shopifyPlanHandle,
    planNameSnapshot: plan.name,
    planKindSnapshot: BillingPlanKind.PAID_METERED,
    includedRecoveryCreditsGranted: allowance,
    periodStart: window.periodStart,
    periodEnd: window.periodEnd,
    errors: {
      closedPeriod:
        "Woo entitlement cadence already has a closed successor period",
      incompatiblePeriod:
        "Woo entitlement cadence has an incompatible successor period",
      incompatibleIncludedCounter:
        "Woo successor included-credit counter has an incompatible grant",
    },
  };
  const existingSuccessor = await findCompatibleSuccessorBillingPeriod(
    transaction,
    successorInput,
  );
  if (existingSuccessor && current.billingPeriodId === existingSuccessor.id)
    return "unchanged";

  const closedAt =
    window.periodStart < period.periodEnd
      ? window.periodStart
      : period.periodEnd;
  if (closedAt < period.periodEnd) {
    await transaction.billingPeriod.update({
      where: { id: period.id },
      data: { periodEnd: closedAt },
    });
  }
  await closeBillingPeriod(transaction, {
    billingPeriodId: period.id,
    planKind: BillingPlanKind.PAID_METERED,
    closedAt,
    closeReason: BillingPeriodCloseReason.RENEWED_SAME_PLAN,
    openPeriodFailureMessage:
      "Woo paid entitlement period changed during close",
  });
  const successor = await ensureSuccessorBillingPeriod(
    transaction,
    successorInput,
    existingSuccessor,
  );
  await transaction.billingPeriodEntitlementCounter.update({
    where: {
      billingPeriodId_counter: {
        billingPeriodId: successor.id,
        counter: BillingPeriodEntitlementCounterKind.INCLUDED_RECOVERY_CREDITS,
      },
    },
    data: { currentAllowanceQuantity: allowance },
  });
  await transaction.subscription.update({
    where: { id: current.id },
    data: {
      billingPeriodId: successor.id,
      currentPeriodStart: window.periodStart,
      currentPeriodEnd: window.periodEnd,
      nextReconcileAt: nextWooEntitlementReconciliationAt(
        window.periodEnd,
        coverageEnd,
      ),
      lastSyncedAt: now,
      lastSyncErrorCode: null,
      lastSyncErrorAt: null,
    },
  });
  return "rolled-over";
}
