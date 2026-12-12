import { UsageMetric } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import { ShopifyLifetimeRecoveryCreditGrantError } from "@modainteract/moda-interact-shared/billing/node";
import {
  ensureActivationLifetimeCredits,
  type InstalledShop,
} from "../shop-removal/lifetime-credits.js";

export type LifetimeFreeCounterRepair =
  { kind: "present" | "created" } | { kind: "history-conflict" };

export async function ensureLifetimeFreeCounterForMappedSubscription(
  transaction: Prisma.TransactionClient,
  shopId: string,
  installation: InstalledShop | undefined,
): Promise<LifetimeFreeCounterRepair> {
  const existing = await transaction.shopEntitlementCounter.findUnique({
    where: {
      shopId_counter: {
        shopId,
        counter: "LIFETIME_FREE_RECOVERY_CREDITS",
      },
    },
    select: { id: true },
  });
  if (existing) return { kind: "present" };
  if (!installation) return { kind: "history-conflict" };

  // A missing counter can be repaired automatically only while there is no
  // historical recovery usage. Once a recovery conversation has been recorded,
  // recreating the counter from the platform default could silently re-grant
  // lifetime capacity that was already consumed before the counter disappeared.
  const historicalRecoveryUsage = await transaction.usageEvent.count({
    where: { shopId, metric: UsageMetric.RECOVERY_CONVERSATION },
  });
  if (historicalRecoveryUsage > 0) return { kind: "history-conflict" };

  const activeReservation = await transaction.usageReservation.findFirst({
    where: { shopId, status: { in: ["RESERVED", "AMBIGUOUS"] } },
    select: { id: true },
  });
  if (activeReservation) return { kind: "history-conflict" };

  try {
    const grant = await ensureActivationLifetimeCredits(
      transaction,
      shopId,
      installation,
    );
    return { kind: grant.created ? "created" : "present" };
  } catch (error) {
    if (
      !(error instanceof ShopifyLifetimeRecoveryCreditGrantError) ||
      error.code !== "REPAIR_REQUIRED"
    )
      throw error;
  }

  if (
    installation.lastRemovalCompletedAt ||
    installation.remainingLifetimeCredits !== null
  )
    return { kind: "history-conflict" };
  const recordedGrant = await transaction.shopRemovalEvent.findFirst({
    where: {
      shopRemovalId: installation.id,
      type: "LIFETIME_CREDITS_ASSIGNED",
    },
    select: { id: true },
  });
  if (recordedGrant) return { kind: "history-conflict" };

  // Legacy mapped subscriptions predate the grant audit. Preserve their
  // repair path only when there is no removal, grant, usage or reservation.
  const policy = await transaction.platformBillingPolicy.findUnique({
    where: { id: "default" },
    select: { lifetimeFreeRecoveryAllowance: true },
  });
  if (
    !policy ||
    !Number.isSafeInteger(policy.lifetimeFreeRecoveryAllowance) ||
    policy.lifetimeFreeRecoveryAllowance < 0
  ) {
    throw new Error(
      "PlatformBillingPolicy.default has an invalid lifetime Free recovery allowance",
    );
  }

  await transaction.shopEntitlementCounter.upsert({
    where: {
      shopId_counter: {
        shopId,
        counter: "LIFETIME_FREE_RECOVERY_CREDITS",
      },
    },
    update: {},
    create: {
      shopId,
      counter: "LIFETIME_FREE_RECOVERY_CREDITS",
      grantedQuantity: policy.lifetimeFreeRecoveryAllowance,
      committedQuantity: 0,
      reservedQuantity: 0,
      refundingQuantity: 0,
    },
  });
  return { kind: "created" };
}
