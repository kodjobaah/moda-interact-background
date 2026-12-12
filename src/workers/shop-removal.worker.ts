import { Worker } from "bullmq";
import type { Redis } from "ioredis";
import {
  SHOP_REMOVAL_HEARTBEAT_MS,
  SHOP_REMOVAL_JOB,
  SHOP_REMOVAL_QUEUE,
  ShopPurgeBlocked,
  type ShopRemovalExecutor,
  type ShopRemovalJob,
} from "../services/shop-removal/contracts.js";
import {
  ShopRemovalOwnershipLost,
  type ShopRemovalClaims,
} from "../services/shop-removal/claims.js";

export async function processShopRemoval(
  job: ShopRemovalJob,
  claims: Pick<ShopRemovalClaims, "claim" | "renew" | "withOwnership" | "fail">,
  execute: ShopRemovalExecutor,
): Promise<void> {
  const claim = await claims.claim(job);
  if (!claim) return;

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let heartbeat: Promise<void> | undefined;
  let finished = false;
  const scheduleHeartbeat = () => {
    if (finished || controller.signal.aborted) return;
    timer = setTimeout(() => {
      heartbeat = claims
        .renew(claim)
        .catch(() => controller.abort(new ShopRemovalOwnershipLost()))
        .finally(scheduleHeartbeat);
    }, SHOP_REMOVAL_HEARTBEAT_MS);
    timer.unref();
  };
  scheduleHeartbeat();

  try {
    const withOwnership: Parameters<ShopRemovalExecutor>[0]["withOwnership"] =
      async (work) => {
        controller.signal.throwIfAborted();
        return claims.withOwnership(claim, work);
      };
    const assertOwnership = () => withOwnership(async () => {});
    await assertOwnership();
    await execute({
      claim,
      signal: controller.signal,
      assertOwnership,
      withOwnership,
    });
  } catch (error) {
    if (controller.signal.aborted || error instanceof ShopRemovalOwnershipLost)
      return;
    try {
      await claims.fail(
        claim,
        error instanceof ShopPurgeBlocked ? error.code : undefined,
      );
    } catch (failure) {
      if (failure instanceof ShopRemovalOwnershipLost) return;
      throw failure;
    }
  } finally {
    finished = true;
    clearTimeout(timer);
    await heartbeat;
  }
}

export function createShopRemovalWorker(options: {
  connection: Redis;
  claims: ShopRemovalClaims;
  execute: ShopRemovalExecutor;
  onError: () => void;
}) {
  const worker = new Worker<ShopRemovalJob>(
    SHOP_REMOVAL_QUEUE,
    async (job) => {
      if (job.name !== SHOP_REMOVAL_JOB) return;
      await processShopRemoval(job.data, options.claims, options.execute);
    },
    { connection: options.connection, concurrency: 1 },
  );
  worker.on("error", options.onError);
  worker.on("failed", options.onError);
  return worker;
}
