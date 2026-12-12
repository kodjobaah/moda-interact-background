import type { Prisma } from "@prisma/client";
import { ShopPurgeBlocked } from "./contracts.js";
import { knowledgeObjectLocator } from "./external-cleanup.js";
import type { ShopPurgeScope } from "./purge-shop-generation.js";

export async function inventoryShopKnowledge(
  tx: Prisma.TransactionClient,
  scope: ShopPurgeScope,
  config: { bucket: string; environment: string },
  now = new Date(),
) {
  const assets = await tx.merchantKnowledgeUploadedAsset.findMany({
    where: { shopId: scope.shopId },
    select: { objectKey: true, uploadExpiresAt: true },
  });
  return assets.map((asset) => {
    // A previously signed upload might create the object again after removal.
    if (asset.uploadExpiresAt > now)
      throw new ShopPurgeBlocked("PURGE_EXTERNAL_NOT_VERIFIED");
    const locator = knowledgeObjectLocator(config, scope, asset.objectKey);
    if (!locator) throw new ShopPurgeBlocked("PURGE_SHOP_SCOPE_UNVERIFIED");
    return locator;
  });
}

export async function deleteShopKnowledgeRows(
  tx: Prisma.TransactionClient,
  scope: ShopPurgeScope,
): Promise<void> {
  const where = { shopId: scope.shopId };
  // Source revisions restrict deletion of the uploaded asset. Removing sources
  // first cascades revisions and chunks without deleting shared dictionaries.
  await tx.merchantKnowledgeSource.deleteMany({ where });
  await tx.merchantKnowledgeUploadedAsset.deleteMany({ where });
  if (
    (await tx.merchantKnowledgeSource.count({ where })) ||
    (await tx.merchantKnowledgeUploadedAsset.count({ where }))
  ) {
    throw new ShopPurgeBlocked("PURGE_EXTERNAL_NOT_VERIFIED");
  }
}
