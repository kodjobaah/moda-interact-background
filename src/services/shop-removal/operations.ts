import type { S3Client } from "@aws-sdk/client-s3";
import type { Prisma } from "@prisma/client";
import type { Queue } from "bullmq";
import {
  purgeShopChildren,
  verifyShopChildrenAbsent,
} from "./database-cleanup.js";
import {
  removeKnowledgeObject,
  removeOwnedQueueJob,
  removeVerifiedObject,
} from "./external-cleanup.js";
import { inventoryShopKnowledge } from "./knowledge-cleanup.js";
import {
  hasPublicMediaReference,
  inventoryPublicMedia,
  publicMediaKeyOwner,
} from "./public-media-cleanup.js";
import type { ShopPurgeOperations } from "./purge-shop-generation.js";
import { inventoryShopQueueJobs } from "./queue-cleanup.js";

export type ShopRemovalStorage = {
  bucket: string;
  environment: string;
  publicMedia: { bucketName: string; publicOrigin: string };
  client: Pick<S3Client, "send">;
  close(): void;
};

export function createShopPurgeOperations(options: {
  db: Pick<Prisma.TransactionClient, "$queryRaw">;
  queues: ReadonlyMap<string, Pick<Queue, "getJob" | "getJobs">>;
  openStorage(): Promise<ShopRemovalStorage>;
}): ShopPurgeOperations {
  return {
    async inventory(tx, scope) {
      const storage = await options.openStorage();
      try {
        const plans = await Promise.all([
          inventoryShopKnowledge(tx, scope, storage),
          inventoryPublicMedia(tx, scope, storage.publicMedia),
          inventoryShopQueueJobs(tx, scope, options.queues),
        ]);
        return plans.flat();
      } finally {
        storage.close();
      }
    },
    purgeChildren: purgeShopChildren,
    verifyChildrenAbsent: verifyShopChildrenAbsent,
    async removeExternal(locator, scope, signal) {
      if (locator.kind === "queue-job") {
        return removeOwnedQueueJob(options.queues, locator, scope, signal);
      }
      const storage = await options.openStorage();
      try {
        if (locator.key.startsWith("merchant-knowledge/")) {
          return removeKnowledgeObject(
            storage.client,
            storage,
            locator,
            scope,
            signal,
          );
        }
        if (
          locator.bucket !== storage.publicMedia.bucketName ||
          !publicMediaKeyOwner(locator.key, scope)
        )
          return false;
        if (await hasPublicMediaReference(options.db, locator.key)) return true;
        return removeVerifiedObject(storage.client, locator, signal);
      } finally {
        storage.close();
      }
    },
  };
}
