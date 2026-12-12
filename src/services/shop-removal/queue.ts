import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import {
  SHOP_REMOVAL_JOB,
  shopRemovalJobId,
  type ShopRemovalJob,
} from "./contracts.js";

// BullMQ stores the due timestamp in the high bits of the delayed score.
const DELAYED_SCORE_FACTOR = 4096;

export async function enqueueShopRemoval(
  queue: Pick<Queue<ShopRemovalJob>, "add" | "toKey" | "getJob">,
  redis: Pick<Redis, "zscore">,
  job: ShopRemovalJob,
  wakeupAt: number,
): Promise<void> {
  const jobId = shopRemovalJobId(job);
  const score = await redis.zscore(queue.toKey("delayed"), jobId);
  const delay = Math.max(0, wakeupAt - Date.now());
  if (score !== null) {
    if (wakeupAt < Math.floor(Number(score) / DELAYED_SCORE_FACTOR)) {
      const existing = await queue.getJob(jobId);
      if (existing) {
        try {
          await existing.changeDelay(Math.max(0, wakeupAt - Date.now()));
        } catch (error) {
          // The worker can promote the job between reading its score and changing it.
          if ((await redis.zscore(queue.toKey("delayed"), jobId)) !== null)
            throw error;
        }
      }
    }
    return;
  }

  await queue.add(SHOP_REMOVAL_JOB, job, {
    jobId,
    delay,
    removeOnComplete: true,
    removeOnFail: true,
  });
}
