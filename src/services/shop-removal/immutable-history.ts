import type { Prisma } from "@prisma/client";
import type { ShopRemovalClaim } from "./contracts.js";

export async function purgeShopImmutableHistory(
  transaction: Pick<Prisma.TransactionClient, "$queryRaw">,
  claim: ShopRemovalClaim,
): Promise<void> {
  const [result] = await transaction.$queryRaw<Array<{ purged: boolean }>>`
    SELECT commerce.purge_shop_immutable_history(
      ${claim.shopRemovalId}, ${claim.installationGeneration}::integer, ${claim.removalAttemptId}
    ) AS purged
  `;
  if (result?.purged !== true) {
    throw new Error("Shop removal immutable history was not verified.");
  }
}
