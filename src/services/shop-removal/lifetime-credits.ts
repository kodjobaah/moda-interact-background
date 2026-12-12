import type { Prisma } from "@prisma/client";
import {
  ensureShopifyLifetimeRecoveryCredits,
  lockShopifyShopRemovalIdentity,
} from "@modainteract/moda-interact-shared/billing/node";

export async function lockInstalledShop(
  transaction: Prisma.TransactionClient,
  shopId: string,
) {
  const identity = await transaction.shopRemoval.findUnique({
    where: { activeShopId: shopId },
    select: { shopifyShopId: true },
  });
  const shop = identity
    ? null
    : await transaction.shop.findUnique({
        where: { id: shopId },
        select: { shopifyShopId: true, platform: true, status: true },
      });
  const canonicalId =
    identity?.shopifyShopId ??
    (shop?.platform === "SHOPIFY" && shop.status === "ACTIVE"
      ? /^gid:\/\/shopify\/Shop\/([1-9][0-9]{0,19})$/.exec(
          shop.shopifyShopId ?? "",
        )?.[1]
      : undefined);
  if (!canonicalId) return null;

  await lockShopifyShopRemovalIdentity(transaction, canonicalId);
  const installation = await transaction.shopRemoval.findUnique({
    where: { shopifyShopId: canonicalId },
    select: {
      id: true,
      shopifyShopId: true,
      activeShopId: true,
      installationGeneration: true,
      status: true,
      lastRemovalCompletedAt: true,
      remainingLifetimeCredits: true,
    },
  });

  // An older active shop can reconcile an existing counter before its
  // authenticated session has bound the installation ledger.
  if (!installation && !identity) return undefined;
  if (
    installation?.status !== "INSTALLED" ||
    installation.activeShopId !== shopId
  )
    return null;
  return installation;
}

export type InstalledShop = NonNullable<
  Awaited<ReturnType<typeof lockInstalledShop>>
>;

export async function ensureActivationLifetimeCredits(
  transaction: Prisma.TransactionClient,
  shopId: string,
  installation: InstalledShop,
) {
  const counter = await transaction.shopEntitlementCounter.findUnique({
    where: {
      shopId_counter: { shopId, counter: "LIFETIME_FREE_RECOVERY_CREDITS" },
    },
    select: { grantedQuantity: true },
  });
  const policy = counter
    ? null
    : await transaction.platformBillingPolicy.findUnique({
        where: { id: "default" },
        select: { lifetimeFreeRecoveryAllowance: true },
      });
  const configuredAllowance =
    counter?.grantedQuantity ?? policy?.lifetimeFreeRecoveryAllowance;
  if (configuredAllowance === undefined) {
    throw new Error(
      "PlatformBillingPolicy.default is required for first lifetime Free grant",
    );
  }

  return ensureShopifyLifetimeRecoveryCredits(transaction, {
    shopId,
    shopifyShopId: installation.shopifyShopId,
    installationGeneration: installation.installationGeneration,
    configuredAllowance,
  });
}
