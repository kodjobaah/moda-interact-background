import { randomInt, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { Queue, QueueEvents } from "bullmq";
import { expect, vi } from "vitest";
import { connectionRedis } from "../../../../src/lib/redis.js";
import {
  EVALUATE_PENDING_RECOVERY_JOB,
  PENDING_RECOVERY_CANDIDATE_QUEUE,
  type PendingRecoveryCandidate,
} from "../../../../src/domain/pending-recovery-candidate.js";
import {
  RECOVERY_OUTREACH_FOLLOW_UP_QUEUE,
  createRecoveryOutreachFollowUpJobId,
  type RecoveryOutreachFollowUpJob,
} from "../../../../src/domain/recovery-outreach-follow-up.js";
import { createPendingRecoveryCandidateWorker } from "../../../../src/workers/pending-recovery-candidate.worker.js";
import { createWooRecoveryRuntime } from "../../../../src/services/woocommerce-recovery/woo-recovery-composition.js";
import {
  WOO_INITIAL_DISPATCH_JOB,
  wooInitialDispatchJobId,
  type WooInitialDispatchJob,
} from "../../../../src/services/woocommerce-recovery/woo-initial-dispatch.queue.js";
import { resetPendingCandidateQueueForTests } from "../../../../src/services/pending-recovery-candidate.service.js";
import { PendingRecoveryCandidateIndexStore } from "../../../../src/services/pending-recovery-candidate/candidate-index.store.js";
import { recoveryOutreachFollowUpService } from "../../../../src/services/recovery-outreach-follow-up.service.js";
import { backgroundRuntimeConfigService } from "../../../../src/runtime/background-runtime-config.js";
import { startArch040BackgroundMocks } from "../arch040-background-mocks.fixture.js";
import { seedCatalogue } from "../outreach-composite/catalogue.js";
import { seedCheckout, platforms } from "../outreach-composite/checkout.js";
import {
  seedConsent,
  seedFunding,
  type LifecycleCheckout,
} from "../outreach-lifecycle/authority.js";
import { requireDisposableWorkerUrls } from "../outreach-worker/harness.js";
import { seedShopifyInitialOutreachContext } from "../shopify-initial-outreach-context.fixture.js";

/** This suite starts at a persisted DETECTED checkout, not webhook ingestion.
 * Both platforms use the real candidate worker, production initial dispatcher,
 * billing and finalizer. The Woo job identity is the production canonical ID. */
export async function createInitialWorkerHarness(db: PrismaClient) {
  requireDisposableWorkerUrls();
  const accountId = BigInt(`0x${randomUUID().replaceAll("-", "")}`).toString();
  const poolPhone = String(randomInt(70_000_000_000_000, 80_000_000_000_000));
  const queue = new Queue<PendingRecoveryCandidate | WooInitialDispatchJob>(
    PENDING_RECOVERY_CANDIDATE_QUEUE,
    { connection: connectionRedis },
  );
  const events = new QueueEvents(PENDING_RECOVERY_CANDIDATE_QUEUE, {
    connection: connectionRedis,
  });
  const followUps = new Queue<RecoveryOutreachFollowUpJob>(
    RECOVERY_OUTREACH_FOLLOW_UP_QUEUE,
    { connection: connectionRedis },
  );
  const jobs = new Set<string>();
  const index = new PendingRecoveryCandidateIndexStore();
  const indexedShopifyJobs = new Map<string, PendingRecoveryCandidate>();
  const checkouts: LifecycleCheckout[] = [];
  let emulator:
    Awaited<ReturnType<typeof startArch040BackgroundMocks>> | undefined;
  let catalogue: Awaited<ReturnType<typeof seedCatalogue>> | undefined;
  let woo: ReturnType<typeof createWooRecoveryRuntime> | undefined;
  let configStarted = false;
  const close = async () => {
    const errors: unknown[] = [];
    const steps: (() => Promise<unknown>)[] = [
      async () => {
        for (const id of jobs) await (await queue.getJob(id))?.remove();
      },
      async () => {
        for (const [id, candidate] of indexedShopifyJobs) {
          if ((await index.findByCheckout(candidate)) === id) {
            await index.remove(candidate, id);
          }
        }
      },
      async () => {
        for (const f of checkouts) {
          const initial = await db.recoveryOutreachAttempt.findUnique({
            where: { id: f.attempt.id },
          });
          if (initial?.followUpDueAt) {
            const id = createRecoveryOutreachFollowUpJobId(
              { checkoutRecoveryId: f.recovery.id, sequence: 2 },
              initial.followUpDueAt,
            );
            await (await followUps.getJob(id))?.remove();
          }
        }
      },
      async () => {
        await woo?.close();
      },
      resetPendingCandidateQueueForTests,
      async () => {
        await recoveryOutreachFollowUpService.close();
      },
      async () => {
        if (configStarted) await backgroundRuntimeConfigService.close();
      },
      async () => {
        await catalogue?.close();
      },
      async () => {
        await db.whatsAppPoolSender.updateMany({
          where: {
            providerAccountId: accountId,
            providerPhoneNumberId: poolPhone,
          },
          data: { allocationEnabled: false },
        });
      },
      async () => {
        await followUps.close();
      },
      async () => {
        await events.close();
      },
      async () => {
        await queue.close();
      },
      async () => {
        await emulator?.close();
      },
    ];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, "Initial worker fixture cleanup failed");
  };
  try {
    const configuration = await db.platformConfiguration.upsert({
      where: {
        environment_key: { environment: "test", key: "messaging.sender" },
      },
      create: {
        environment: "test",
        key: "messaging.sender",
        value: { fixture: true },
      },
      update: {},
    });
    const provider = (emulator = await startArch040BackgroundMocks({
      rowId: configuration.id,
      version: configuration.version,
      providerAccountId: accountId,
      standalonePhoneNumberId: "15550123457",
      pooledPhoneNumberId: poolPhone,
    }));
    await db.whatsAppPoolSender.create({
      data: {
        providerAccountId: accountId,
        providerPhoneNumberId: poolPhone,
        allocationEnabled: true,
        verifiedAt: new Date(Date.now() - 60_000),
      },
    });
    const templates = (catalogue = await seedCatalogue(db, accountId));
    await backgroundRuntimeConfigService.start();
    configStarted = true;
    const runtime = (woo = createWooRecoveryRuntime("moda-recovery-worker"));
    await events.waitUntilReady();
    return {
      accountId,
      poolPhone,
      provider,
      followUps,
      close,
      async seedDetected(platform: (typeof platforms)[number], grant = true) {
        const f = await seedCheckout(
          db,
          templates,
          accountId,
          platform,
          "INITIAL",
          "NO_OFFER",
        );
        checkouts.push(f);
        await seedFunding(db, f);
        await seedConsent(db, f, grant);
        const subscription = await db.subscription.findUniqueOrThrow({
          where: { shopId: f.shop.id },
          include: { plan: true },
        });
        if (!subscription.plan?.shopifyPlanHandle)
          throw new Error("Fixture requires a mapped free plan");
        // The existing fixture seeds the platform prompt and LIVE pricing-plan
        // mapping used by the real no-offer evaluator on both platforms.
        await seedShopifyInitialOutreachContext(
          db,
          subscription.plan.shopifyPlanHandle,
        );
        return f;
      },
      startWorker() {
        return createPendingRecoveryCandidateWorker(runtime.orchestrator);
      },
      async dispatch(
        f: LifecycleCheckout,
        expectedState: "completed" | "delayed" = "completed",
      ) {
        const wooData: WooInitialDispatchJob = {
          source: "woocommerce",
          recoveryId: f.recovery.id,
          attemptId: f.attempt.id,
        };
        const shopifyData: PendingRecoveryCandidate = {
          shopId: f.shop.id,
          shopDomain: f.shop.domain,
          checkoutToken: f.recovery.checkoutToken,
          cartToken: f.recovery.cartToken,
          abandonedCheckoutUrl: f.checkoutUrl,
          checkoutCreatedAt: f.recovery.detectedAt.toISOString(),
          lastActivityAt: f.recovery.lastExternalActivityAt.toISOString(),
        };
        const isWoo = f.shop.platform === "WOOCOMMERCE";
        const id = isWoo
          ? wooInitialDispatchJobId(wooData)
          : `initial-worker-test-${randomUUID()}`;
        const previous = await queue.getJob(id);
        if (previous) {
          // Replay the identical canonical Woo job through the worker, not just
          // BullMQ's duplicate-add deduplication of an already completed job.
          expect(await previous.getState()).toBe("completed");
          await previous.remove();
        }
        jobs.add(id);
        if (!isWoo) {
          // The production Shopify maturity worker only defers the candidate
          // that still owns the checkout index. Register that identity before
          // the job can run; an unindexed test job looks superseded.
          indexedShopifyJobs.set(id, shopifyData);
          await index.upsert({
            candidate: shopifyData,
            jobId: id,
            delayMinutes: 0,
            dueAtMs: Date.now(),
            shouldIndexShop: true,
          });
        }
        const job = await queue.add(
          isWoo ? WOO_INITIAL_DISPATCH_JOB : EVALUATE_PENDING_RECOVERY_JOB,
          isWoo ? wooData : shopifyData,
          {
            jobId: id,
            attempts: 1,
            removeOnComplete: false,
            removeOnFail: false,
          },
        );
        if (expectedState === "completed") {
          await job.waitUntilFinished(events, 60_000);
          expect(await job.getState()).toBe("completed");
          return job;
        }
        await vi.waitFor(
          async () => {
            const stored = await queue.getJob(id);
            expect(await stored?.getState()).toBe("delayed");
            expect(stored?.attemptsMade).toBe(0);
          },
          { timeout: 60_000, interval: 100 },
        );
        if (!isWoo) expect(await index.findByCheckout(shopifyData)).toBe(id);
        const delayed = await queue.getJob(id);
        if (!delayed) throw new Error("Deferred initial job disappeared");
        return delayed;
      },
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Initial worker fixture setup and cleanup failed",
      );
    }
    throw error;
  }
}
export type InitialWorkerHarness = Awaited<
  ReturnType<typeof createInitialWorkerHarness>
>;
