import type { Prisma } from "@prisma/client";

export const SHOP_REMOVAL_QUEUE = "shop-removal";
export const SHOP_REMOVAL_JOB = "purge-shop-generation";
export const SHOP_REMOVAL_LEASE_MS = 120_000;
export const SHOP_REMOVAL_HEARTBEAT_MS = 30_000;

export type ShopRemovalJob = {
  shopRemovalId: string;
  installationGeneration: number;
};

export type ShopRemovalClaim = ShopRemovalJob & {
  shopifyShopId: string;
  removalAttemptId: string;
};

export type ShopRemovalExecutor = (context: {
  claim: ShopRemovalClaim;
  signal: AbortSignal;
  assertOwnership: () => Promise<void>;
  withOwnership: <T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ) => Promise<T>;
}) => Promise<void>;

export function shopRemovalJobId(job: ShopRemovalJob): string {
  return `shop-removal-${job.shopRemovalId}-g${job.installationGeneration}`;
}
