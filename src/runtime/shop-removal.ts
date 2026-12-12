import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { Queue } from "bullmq";
import { S3Client } from "@aws-sdk/client-s3";
import { MERCHANT_KNOWLEDGE_QUEUE_NAME } from "@modainteract/moda-interact-shared/merchant-knowledge";
import { SHOPIFY_WEBHOOK_QUEUE_CONTRACTS } from "@modainteract/moda-interact-shared/shopify";
import prisma from "../lib/db.js";
import { connectionRedis } from "../lib/redis.js";
import { ShopRemovalClaims } from "../services/shop-removal/claims.js";
import {
  SHOP_REMOVAL_QUEUE,
  type ShopRemovalExecutor,
  type ShopRemovalJob,
} from "../services/shop-removal/contracts.js";
import {
  dispatchShopRemovals,
  getShopRemovalHealth,
} from "../services/shop-removal/dispatch.js";
import { enqueueShopRemoval } from "../services/shop-removal/queue.js";
import { createShopPurgeOperations } from "../services/shop-removal/operations.js";
import { createShopPurgeExecutor } from "../services/shop-removal/purge-shop-generation.js";
import {
  readR2Configuration,
  readShopBrandPublicMediaConfiguration,
} from "../services/platform-configuration/consumers.js";
import { createShopRemovalWorker } from "../workers/shop-removal.worker.js";
import { resolveDeploymentEnvironmentName } from "./deployment-environment.js";
import { CONTROLLED_QUEUE_DEFINITIONS } from "./queue-concurrency-controller.js";
import {
  backgroundRuntimeConfigService,
  DEFAULT_SHOP_REMOVAL_POLICY,
} from "./background-runtime-config.js";
import { backgroundRuntimeLeaseService } from "./background-runtime-lease.js";
import { startDynamicLeasedScheduler } from "./dynamic-leased-scheduler.js";

const DISPATCH_INTERVAL_MS = 60_000;
export async function startShopRemovalRuntime(
  logger: StructuredLogger,
  options: { enablePurge: boolean; execute?: ShopRemovalExecutor },
) {
  const dispatchConnection = connectionRedis.duplicate({
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 5_000,
  });
  const queue = new Queue<ShopRemovalJob>(SHOP_REMOVAL_QUEUE, {
    connection: dispatchConnection,
  });
  queue.on("error", () => logger.warn("shop_removal.queue.unavailable"));
  const schedulerOptions = {
    config: backgroundRuntimeConfigService,
    lease: backgroundRuntimeLeaseService,
    intervalMs: DISPATCH_INTERVAL_MS,
    fixedCadence: true,
    runImmediately: true,
  };
  const stopDispatch = await startDynamicLeasedScheduler({
    ...schedulerOptions,
    leaseName: "SHOP_REMOVAL_DISPATCH",
    run: async () => {
      if (dispatchConnection.status !== "ready") {
        throw new Error("Shop removal queue is unavailable.");
      }
      await dispatchShopRemovals(prisma, (job, wakeupAt) =>
        enqueueShopRemoval(queue, dispatchConnection, job, wakeupAt),
      );
    },
    onError: () => logger.warn("shop_removal.dispatch.failed"),
  });
  const stopReconciliation = await startDynamicLeasedScheduler({
    ...schedulerOptions,
    leaseName: "SHOP_REMOVAL_RECONCILIATION",
    getLeaseCadenceSeconds: (snapshot) =>
      60 *
      (snapshot.shopRemovalPolicy ?? DEFAULT_SHOP_REMOVAL_POLICY)
        .schedulerIntervalMinutes,
    run: async () => {
      const health = await getShopRemovalHealth(prisma);
      if (Object.values(health).some((count) => count > 0)) {
        logger.warn("shop_removal.reconciliation.attention_required", health);
      } else {
        logger.info("shop_removal.reconciliation.completed", health);
      }
    },
    onError: () => logger.warn("shop_removal.reconciliation.failed"),
  });

  const cleanupQueues = new Map<string, Queue>();
  if (options.enablePurge && !options.execute) {
    const names = new Set([
      ...CONTROLLED_QUEUE_DEFINITIONS.map(([name]) => name),
      SHOPIFY_WEBHOOK_QUEUE_CONTRACTS.SHOPIFY_DISCOUNT_SYNC.queueName,
      MERCHANT_KNOWLEDGE_QUEUE_NAME,
    ]);
    for (const name of names) {
      const cleanupQueue = new Queue(name, { connection: dispatchConnection });
      cleanupQueue.on("error", () =>
        logger.warn("shop_removal.cleanup_queue.unavailable", { queue: name }),
      );
      cleanupQueues.set(name, cleanupQueue);
    }
  }
  const execute =
    options.execute ??
    createShopPurgeExecutor(
      createShopPurgeOperations({
        db: prisma,
        queues: cleanupQueues,
        async openStorage() {
          const [config, publicMedia] = await Promise.all([
            readR2Configuration(),
            readShopBrandPublicMediaConfiguration(),
          ]);
          const client = new S3Client({
            endpoint: config.endpoint,
            region: "auto",
            forcePathStyle: true,
            credentials: {
              accessKeyId: config.accessKeyId,
              secretAccessKey: config.secretAccessKey,
            },
          });
          return {
            bucket: config.bucket,
            environment: resolveDeploymentEnvironmentName(),
            publicMedia,
            client,
            close: () => client.destroy(),
          };
        },
      }),
    );
  const worker =
    options.enablePurge &&
    createShopRemovalWorker({
      connection: connectionRedis,
      claims: new ShopRemovalClaims(prisma),
      execute,
      onError: () => logger.warn("shop_removal.worker.failed"),
    });

  return {
    async close() {
      await Promise.all([
        stopDispatch(),
        stopReconciliation(),
        worker ? worker.close() : undefined,
      ]);
      try {
        await Promise.all([
          queue.close(),
          ...[...cleanupQueues.values()].map((cleanupQueue) =>
            cleanupQueue.close(),
          ),
        ]);
      } finally {
        dispatchConnection.disconnect();
      }
    },
  };
}
