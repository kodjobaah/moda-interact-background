import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { Queue } from "bullmq";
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
import { createShopRemovalWorker } from "../workers/shop-removal.worker.js";
import {
  backgroundRuntimeConfigService,
  DEFAULT_SHOP_REMOVAL_POLICY,
} from "./background-runtime-config.js";
import { backgroundRuntimeLeaseService } from "./background-runtime-lease.js";
import { startDynamicLeasedScheduler } from "./dynamic-leased-scheduler.js";

const DISPATCH_INTERVAL_MS = 60_000;
export async function startShopRemovalRuntime(
  logger: StructuredLogger,
  execute?: ShopRemovalExecutor,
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
  const options = {
    config: backgroundRuntimeConfigService,
    lease: backgroundRuntimeLeaseService,
    intervalMs: DISPATCH_INTERVAL_MS,
    fixedCadence: true,
    runImmediately: true,
  };
  const stopDispatch = await startDynamicLeasedScheduler({
    ...options,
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
    ...options,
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

  const worker =
    execute &&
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
        worker?.close(),
      ]);
      try {
        await queue.close();
      } finally {
        dispatchConnection.disconnect();
      }
    },
  };
}
