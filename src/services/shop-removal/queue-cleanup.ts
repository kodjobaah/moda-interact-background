import type { Prisma } from "@prisma/client";
import type { JobType, Queue } from "bullmq";
import type { CleanupLocator } from "./cleanup-steps.js";
import { ShopPurgeBlocked } from "./contracts.js";
import { ownedConversations } from "./database-cleanup.js";
import { queuePayloadDigest } from "./external-cleanup.js";
import type { ShopPurgeScope } from "./purge-shop-generation.js";

export async function inventoryShopQueueJobs(
  tx: Prisma.TransactionClient,
  scope: ShopPurgeScope,
  queues: ReadonlyMap<string, Pick<Queue, "getJobs">>,
): Promise<CleanupLocator[]> {
  const where = { shopId: scope.shopId };
  const [recoveries, attempts, conversations] = await Promise.all([
    tx.checkoutRecovery.findMany({ where, select: { id: true } }),
    tx.recoveryOutreachAttempt.findMany({
      where: { checkoutRecovery: where },
      select: { id: true },
    }),
    tx.conversation.findMany({
      where: ownedConversations(scope.shopId),
      select: { id: true },
    }),
  ]);
  const recoveriesById = new Set(recoveries.map(({ id }) => id));
  const attemptsById = new Set(attempts.map(({ id }) => id));
  const conversationsById = new Set(conversations.map(({ id }) => id));
  const locators: CleanupLocator[] = [];
  const pageSize = 200;
  const states: JobType[] = [
    "waiting",
    "active",
    "delayed",
    "prioritized",
    "waiting-children",
    "completed",
    "failed",
    // The Redis range API reads the paused list, which BullMQ omits from JobType.
    "paused" as JobType,
  ];

  for (const [name, queue] of queues) {
    for (let start = 0; ; start += pageSize) {
      const jobs = await queue.getJobs(
        states,
        start,
        start + pageSize - 1,
        true,
      );
      for (const job of jobs) {
        const data = job.data as Record<string, unknown> | null;
        if (!data || typeof data !== "object") continue;
        if (data.shopId !== undefined && data.shopId !== scope.shopId) continue;
        if (data.shopDomain !== undefined && data.shopDomain !== scope.domain)
          continue;

        const ownsJob =
          data.shopId === scope.shopId ||
          data.shopDomain === scope.domain ||
          (typeof data.checkoutRecoveryId === "string" &&
            recoveriesById.has(data.checkoutRecoveryId)) ||
          (typeof data.outreachAttemptId === "string" &&
            attemptsById.has(data.outreachAttemptId)) ||
          (typeof data.conversationId === "string" &&
            conversationsById.has(data.conversationId));
        if (!ownsJob) continue;
        if (!job.id || (await job.getState()) === "active") {
          throw new ShopPurgeBlocked("PURGE_EXTERNAL_NOT_VERIFIED");
        }
        locators.push({
          kind: "queue-job",
          queue: name,
          jobId: job.id,
          payloadDigest: queuePayloadDigest(job.name, data),
        });
      }
      if (jobs.length < pageSize) break;
    }
  }
  return locators;
}
