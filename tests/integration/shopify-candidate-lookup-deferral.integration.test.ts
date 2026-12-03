import "dotenv/config";
import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import {
  EVALUATE_PENDING_RECOVERY_JOB,
  PENDING_RECOVERY_CANDIDATE_QUEUE,
  pendingCandidateShopIndexKey,
  type PendingRecoveryCandidate,
} from "../../src/domain/pending-recovery-candidate.js";
import { checkoutRecoveryService } from "../../src/services/checkout-recovery.service.js";
import {
  PendingRecoveryCandidateService,
  pendingRecoveryCandidateService,
  resetPendingCandidateQueueForTests,
} from "../../src/services/pending-recovery-candidate.service.js";
import { PendingRecoveryCandidateIndexStore } from "../../src/services/pending-recovery-candidate/candidate-index.store.js";
import { createPendingRecoveryCandidateWorker } from "../../src/workers/pending-recovery-candidate.worker.js";

vi.mock("../../src/runtime/background-runtime-config.js", () => ({
  backgroundRuntimeConfigService: {
    current: () => ({ version: 1, pendingRecoveryQueueGlobalConcurrency: 1 }),
    subscribe: () => () => undefined,
  },
}));

const integrated =
  process.env.TEST_REDIS_URL && process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;

integrated("Shopify lookup context deferral on real BullMQ and Redis", () => {
  it("retains the indexed delayed job, accepts late lookup hints and completes without consuming exception retries", async () => {
    const shopId = `shopify-lookup-${randomUUID()}`;
    const candidate: PendingRecoveryCandidate = {
      shopId,
      shopDomain: "shop.example.test",
      checkoutToken: `checkout-${randomUUID()}`,
      cartToken: null,
      abandonedCheckoutUrl: null,
      checkoutCreatedAt: null,
      lastActivityAt: new Date(Date.now() - 30 * 60_000).toISOString(),
    };
    const jobId = `lookup-deferral-${randomUUID()}`;
    const queue = new Queue<PendingRecoveryCandidate>(
      PENDING_RECOVERY_CANDIDATE_QUEUE,
      { connection: connectionRedis },
    );
    const index = new PendingRecoveryCandidateIndexStore();
    // Use real queue/lock/index behaviour with the disposable test policy;
    // this test neither requires production configuration nor calls Shopify.
    const service = new PendingRecoveryCandidateService(index);
    const materialize = vi
      .spyOn(checkoutRecoveryService, "materializeMaturedCandidate")
      .mockImplementation(async (input) => {
        expect(input.checkoutToken).toBe(candidate.checkoutToken);
        if (input.abandonedCheckoutUrl && input.checkoutCreatedAt) {
          return {
            outcome: "recovery-created" as const,
            checkoutToken: input.checkoutToken,
          };
        }
        return {
          outcome: "deferred-lookup-unavailable" as const,
          checkoutToken: input.checkoutToken,
        };
      });
    vi.spyOn(
      pendingRecoveryCandidateService,
      "deferShopifyVerification",
    ).mockImplementation((...args) =>
      service.deferShopifyVerification(...args),
    );
    vi.spyOn(
      pendingRecoveryCandidateService,
      "handleCandidateMatured",
    ).mockImplementation((...args) => service.handleCandidateMatured(...args));
    let worker:
      ReturnType<typeof createPendingRecoveryCandidateWorker> | undefined;
    try {
      await index.upsert({
        candidate,
        jobId,
        delayMinutes: 0,
        dueAtMs: Date.now(),
        shouldIndexShop: true,
      });
      await queue.add(EVALUATE_PENDING_RECOVERY_JOB, candidate, {
        jobId,
        attempts: 3,
        removeOnComplete: false,
        removeOnFail: false,
      });
      worker = createPendingRecoveryCandidateWorker();
      await worker.waitUntilReady();
      await vi.waitFor(
        async () => {
          const stored = await queue.getJob(jobId);
          expect(await stored?.getState()).toBe("delayed");
          expect(stored?.data.shopifyVerification?.deferrals).toBe(1);
          expect(stored?.attemptsMade).toBe(0);
        },
        { timeout: 15_000, interval: 100 },
      );
      const original = (await queue.getJob(jobId))!;
      const dueAt = await connectionRedis.zscore(
        pendingCandidateShopIndexKey(shopId),
        jobId,
      );
      expect(Number(dueAt)).toBeGreaterThan(Date.now());
      expect(await index.findByCheckout(candidate)).toBe(jobId);
      expect(materialize).toHaveBeenCalledTimes(1);

      const result = await service.refreshCandidateActivity({
        shopId,
        checkoutToken: candidate.checkoutToken,
        cartToken: null,
        activityAt: candidate.lastActivityAt!,
        isEmpty: null,
        abandonedCheckoutUrl: "https://shop.example.test/recover",
        checkoutCreatedAt: candidate.lastActivityAt!,
      });
      expect(result.outcome).toBe("stale");
      const enriched = (await queue.getJob(jobId))!;
      expect(enriched.data.shopifyVerification).toEqual(
        original.data.shopifyVerification,
      );
      expect(
        await connectionRedis.zscore(
          pendingCandidateShopIndexKey(shopId),
          jobId,
        ),
      ).toBe(dueAt);
      // Test-only promotion avoids waiting two real minutes after verifying
      // the actual delayed state and the unchanged scheduled time.
      await enriched.promote();
      await vi.waitFor(
        async () => {
          expect(await (await queue.getJob(jobId))?.getState()).toBe(
            "completed",
          );
        },
        { timeout: 15_000, interval: 100 },
      );
      expect(materialize).toHaveBeenCalledTimes(2);
      expect(await index.findByCheckout(candidate)).toBeNull();
      expect(
        await connectionRedis.zscore(
          pendingCandidateShopIndexKey(shopId),
          jobId,
        ),
      ).toBeNull();
    } finally {
      await worker?.close();
      try {
        await (await queue.getJob(jobId))?.remove();
        await index.remove(candidate, jobId);
      } finally {
        try {
          await queue.close();
          await resetPendingCandidateQueueForTests();
        } finally {
          vi.restoreAllMocks();
        }
      }
    }
  });
});
