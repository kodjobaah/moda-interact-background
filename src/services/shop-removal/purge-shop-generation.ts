import type { Prisma } from "@prisma/client";
import {
  ShopPurgeBlocked,
  type ShopRemovalClaim,
  type ShopRemovalExecutor,
} from "./contracts.js";
import {
  DATABASE_PREPARED,
  cleanupScope,
  externalCleanupStep,
  readCleanupLocator,
  type CleanupLocator,
} from "./cleanup-steps.js";
import { purgeShopImmutableHistory } from "./immutable-history.js";

export type ShopPurgeScope = Readonly<{
  shopId: string;
  domain: string;
  shopifyShopId: string;
}>;

export type ShopPurgeOperations = {
  // Uses the verified shop as the root of every DB or external ownership lookup.
  inventory(
    tx: Prisma.TransactionClient,
    scope: ShopPurgeScope,
  ): Promise<readonly CleanupLocator[]>;
  // Removes app-owned children and verifies their postconditions. The shop and
  // its sessions are retained until the final transaction.
  purgeChildren(
    tx: Prisma.TransactionClient,
    scope: ShopPurgeScope,
    claim: ShopRemovalClaim,
  ): Promise<void>;
  // Checks remaining owned references again before removing the operational shop.
  verifyChildrenAbsent(
    tx: Prisma.TransactionClient,
    scope: ShopPurgeScope,
  ): Promise<void>;
  // Returns true only if removal or intentional retention as a shared resource
  // was verified. Already-absent resources are safe to retry.
  removeExternal(
    locator: CleanupLocator,
    scope: ShopPurgeScope,
    signal: AbortSignal,
  ): Promise<boolean>;
};

async function readScope(
  tx: Prisma.TransactionClient,
  claim: ShopRemovalClaim,
) {
  const removal = await tx.shopRemoval.findUniqueOrThrow({
    where: { id: claim.shopRemovalId },
    select: {
      activeShopId: true,
      shopDomain: true,
      remainingLifetimeCredits: true,
      lastRemovalCompletedAt: true,
    },
  });
  const shopId = removal.activeShopId;
  if (!shopId) throw new ShopPurgeBlocked("PURGE_SHOP_SCOPE_UNVERIFIED");

  await tx.$queryRaw`SELECT id FROM commerce."Shop" WHERE id = ${shopId} FOR UPDATE`;
  const shop = await tx.shop.findUnique({
    where: { id: shopId },
    select: { domain: true, platform: true, shopifyShopId: true, status: true },
  });
  if (
    shop?.platform !== "SHOPIFY" ||
    shop.shopifyShopId !== `gid://shopify/Shop/${claim.shopifyShopId}` ||
    shop.domain !== removal.shopDomain ||
    shop.status !== "UNINSTALLED"
  )
    throw new ShopPurgeBlocked("PURGE_SHOP_SCOPE_UNVERIFIED");

  return {
    scope: { shopId, domain: shop.domain, shopifyShopId: claim.shopifyShopId },
    previousBalance: removal.remainingLifetimeCredits,
    lastRemovalCompletedAt: removal.lastRemovalCompletedAt,
  };
}

async function unsettledReservations(
  tx: Prisma.TransactionClient,
  shopId: string,
) {
  return tx.usageReservation.count({
    where: { shopId, status: { in: ["RESERVED", "AMBIGUOUS"] } },
  });
}

async function settledLifetimeCredits(
  tx: Prisma.TransactionClient,
  claim: ShopRemovalClaim,
  state: Awaited<ReturnType<typeof readScope>>,
) {
  const shopId = state.scope.shopId;
  await tx.$queryRaw`SELECT id FROM billing."ShopEntitlementCounter"
    WHERE "shopId" = ${shopId} AND "counter" = 'LIFETIME_FREE_RECOVERY_CREDITS'
    FOR UPDATE`;
  const counter = await tx.shopEntitlementCounter.findUnique({
    where: {
      shopId_counter: { shopId, counter: "LIFETIME_FREE_RECOVERY_CREDITS" },
    },
    select: {
      grantedQuantity: true,
      committedQuantity: true,
      reservedQuantity: true,
      refundingQuantity: true,
    },
  });
  if (
    counter?.reservedQuantity ||
    counter?.refundingQuantity ||
    (await unsettledReservations(tx, shopId))
  ) {
    throw new ShopPurgeBlocked("PURGE_CREDITS_UNSETTLED");
  }
  if (counter) {
    const remaining = counter.grantedQuantity - counter.committedQuantity;
    if (remaining < 0 || counter.committedQuantity < 0)
      throw new ShopPurgeBlocked("PURGE_CREDIT_HISTORY_UNVERIFIED");
    return remaining;
  }

  const lastCompletedGeneration = state.lastRemovalCompletedAt
    ? await tx.shopRemovalEvent.findFirst({
        where: {
          shopRemovalId: claim.shopRemovalId,
          type: "REMOVAL_COMPLETED",
          installationGeneration: { lt: claim.installationGeneration },
        },
        orderBy: { installationGeneration: "desc" },
        select: { installationGeneration: true },
      })
    : null;
  if (state.lastRemovalCompletedAt && !lastCompletedGeneration) {
    throw new ShopPurgeBlocked("PURGE_CREDIT_HISTORY_UNVERIFIED");
  }
  const grantSincePurge = await tx.shopRemovalEvent.findFirst({
    where: {
      shopRemovalId: claim.shopRemovalId,
      type: "LIFETIME_CREDITS_ASSIGNED",
      installationGeneration: {
        gt: lastCompletedGeneration?.installationGeneration ?? 0,
      },
    },
    select: { id: true },
  });
  const subscription = await tx.subscription.findUnique({
    where: { shopId },
    select: { billingPeriodId: true, status: true },
  });
  if (
    grantSincePurge ||
    subscription?.billingPeriodId ||
    subscription?.status === "ACTIVE" ||
    subscription?.status === "TRIALING" ||
    subscription?.status === "FROZEN" ||
    (await tx.usageEvent.count({
      where: { shopId, metric: "RECOVERY_CONVERSATION" },
    }))
  )
    throw new ShopPurgeBlocked("PURGE_CREDIT_HISTORY_UNVERIFIED");

  return state.previousBalance;
}

export function createShopPurgeExecutor(
  operations: ShopPurgeOperations,
): ShopRemovalExecutor {
  return async ({ claim, withOwnership, assertOwnership, signal }) => {
    const where = cleanupScope(claim);
    const scope = await withOwnership(async (tx) => {
      const state = await readScope(tx, claim);
      const prepared = await tx.shopRemovalCleanupStep.findFirst({
        where: {
          ...where,
          stepKey: DATABASE_PREPARED,
          completedAt: { not: null },
        },
        select: { id: true },
      });
      if (!prepared) {
        const remainingLifetimeCredits = await settledLifetimeCredits(
          tx,
          claim,
          state,
        );
        const locators = await operations.inventory(tx, state.scope);
        const plan = new Map(
          locators.map(externalCleanupStep).map((step) => [step.stepKey, step]),
        );
        if (plan.size > 0) {
          await tx.shopRemovalCleanupStep.createMany({
            data: [...plan.values()].map((step) => ({ ...where, ...step })),
          });
        }
        await tx.shopRemoval.update({
          where: { id: where.shopRemovalId },
          data: { remainingLifetimeCredits },
        });
        await purgeShopImmutableHistory(tx, claim);
        await operations.purgeChildren(tx, state.scope, claim);
        await operations.verifyChildrenAbsent(tx, state.scope);
        await tx.shopRemovalCleanupStep.create({
          data: {
            ...where,
            stepKey: DATABASE_PREPARED,
            locator: {},
            completedAt: new Date(),
          },
        });
      }
      return state.scope;
    });

    while (true) {
      const step = await withOwnership((tx) =>
        tx.shopRemovalCleanupStep.findFirst({
          where: { ...where, completedAt: null },
          orderBy: { stepKey: "asc" },
          select: { id: true, stepKey: true, locator: true },
        }),
      );
      if (!step) break;

      await assertOwnership();
      signal.throwIfAborted();
      if (
        !(await operations.removeExternal(
          readCleanupLocator(step),
          scope,
          signal,
        ))
      ) {
        throw new ShopPurgeBlocked("PURGE_EXTERNAL_NOT_VERIFIED");
      }
      await withOwnership(async (tx) => {
        await tx.shopRemovalCleanupStep.update({
          where: { id: step.id },
          data: { completedAt: new Date() },
        });
      });
    }

    await withOwnership(async (tx) => {
      const { scope: currentScope } = await readScope(tx, claim);
      if (
        currentScope.shopId !== scope.shopId ||
        currentScope.domain !== scope.domain
      ) {
        throw new ShopPurgeBlocked("PURGE_SHOP_SCOPE_UNVERIFIED");
      }
      if (
        await tx.shopRemovalCleanupStep.count({
          where: { ...where, completedAt: null },
        })
      ) {
        throw new ShopPurgeBlocked("PURGE_EXTERNAL_NOT_VERIFIED");
      }
      if (await unsettledReservations(tx, scope.shopId))
        throw new ShopPurgeBlocked("PURGE_CREDITS_UNSETTLED");
      await operations.verifyChildrenAbsent(tx, scope);
      await tx.session.deleteMany({ where: { shop: scope.domain } });
      await tx.shop.delete({ where: { id: scope.shopId } });
      await tx.shopRemovalCleanupStep.deleteMany({ where });

      const completedAt = new Date();
      await tx.shopRemoval.update({
        where: { id: where.shopRemovalId },
        data: {
          status: "REMOVED",
          activeShopId: null,
          removalAttemptId: null,
          removalLeaseExpiresAt: null,
          nextRemovalAttemptAt: null,
          lastRemovalCompletedAt: completedAt,
        },
      });
      await tx.shopRemovalEvent.create({
        data: {
          ...where,
          type: "REMOVAL_COMPLETED",
          deduplicationKey: `removal-completed:${claim.installationGeneration}`,
          occurredAt: completedAt,
          removalAttemptId: claim.removalAttemptId,
        },
      });
    });
  };
}
