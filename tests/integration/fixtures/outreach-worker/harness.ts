import { randomInt, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { Queue, QueueEvents } from "bullmq";
import Redis from "ioredis";
import { expect } from "vitest";
import {
  RECOVERY_OUTREACH_FOLLOW_UP_QUEUE,
  RECOVERY_OUTREACH_FOLLOW_UP_JOB,
  createRecoveryOutreachFollowUpJobId,
  type RecoveryOutreachFollowUpJob,
} from "../../../../src/domain/recovery-outreach-follow-up.js";
import { RecoveryOutreachFinalizationService } from "../../../../src/services/checkout-recovery/recovery-outreach-finalization.service.js";
import { RecoverySenderPoolService } from "../../../../src/services/recovery-sender-pool/sender-pool.service.js";
import { recoveryOutreachFollowUpService } from "../../../../src/services/recovery-outreach-follow-up.service.js";
import { createRecoveryOutreachFollowUpWorker } from "../../../../src/workers/recovery-outreach-follow-up.worker.js";
import { backgroundRuntimeConfigService } from "../../../../src/runtime/background-runtime-config.js";
import { startArch040BackgroundMocks } from "../arch040-background-mocks.fixture.js";
import { seedCatalogue } from "../outreach-composite/catalogue.js";
import {
  seedCheckout,
  platforms,
  recipient,
} from "../outreach-composite/checkout.js";
import {
  expectCredits,
  seedConsent,
  seedFunding,
} from "../outreach-lifecycle/authority.js";
import {
  lifecycleSender,
  prepareLifecycleTemplate,
  reserveCredit,
} from "../outreach-lifecycle/send.js";

/** Refuse developer/production infrastructure even if a .env was loaded. */
export function requireDisposableWorkerUrls() {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  const redisUrl = process.env.TEST_REDIS_URL;
  const loopback = (url: string) =>
    ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  if (
    !databaseUrl ||
    !redisUrl ||
    process.env.MODA_DISPOSABLE_INTEGRATION !== "1" ||
    process.env.DEPLOYMENT_ENVIRONMENT_NAME !== "test" ||
    process.env.DATABASE_URL !== databaseUrl ||
    process.env.REDIS_URL !== redisUrl ||
    !loopback(databaseUrl) ||
    !loopback(redisUrl)
  ) {
    throw new Error("Use the disposable integration runner");
  }
  return { databaseUrl, redisUrl };
}

/** Keep the already validated initial-send boundary from P6b. The follow-up
 * itself is processed by the real worker and CheckoutRecoveryService. */
export async function createFollowUpWorkerHarness(
  db: PrismaClient,
  redisUrl: string,
) {
  const accountId = BigInt(`0x${randomUUID().replaceAll("-", "")}`).toString();
  const poolPhone = String(randomInt(70_000_000_000_000, 80_000_000_000_000));
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue<RecoveryOutreachFollowUpJob>(
    RECOVERY_OUTREACH_FOLLOW_UP_QUEUE,
    { connection: redis },
  );
  const events = new QueueEvents(RECOVERY_OUTREACH_FOLLOW_UP_QUEUE, {
    connection: redis,
  });
  const ownedJobs = new Set<string>();
  let emulator:
    Awaited<ReturnType<typeof startArch040BackgroundMocks>> | undefined;
  let catalogue: Awaited<ReturnType<typeof seedCatalogue>> | undefined;
  let configStarted = false;
  const close = async () => {
    try {
      for (const id of ownedJobs) await (await queue.getJob(id))?.remove();
      await catalogue?.close();
      await db.whatsAppPoolSender.updateMany({
        where: {
          providerAccountId: accountId,
          providerPhoneNumberId: poolPhone,
        },
        data: { allocationEnabled: false },
      });
    } finally {
      try {
        if (configStarted) await backgroundRuntimeConfigService.close();
        await recoveryOutreachFollowUpService.close();
      } finally {
        try {
          await events.close();
          await queue.close();
        } finally {
          try {
            await redis.quit();
          } finally {
            await emulator?.close();
          }
        }
      }
    }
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
        providerPhoneNumberId: poolPhone,
        providerAccountId: accountId,
        allocationEnabled: true,
        verifiedAt: new Date(Date.now() - 60_000),
      },
    });
    const templates = (catalogue = await seedCatalogue(db, accountId));
    const sender = lifecycleSender(db, provider);
    await backgroundRuntimeConfigService.start();
    configStarted = true;
    await events.waitUntilReady();
    return {
      accountId,
      poolPhone,
      provider,
      queue,
      events,
      close,
      async establishInitial(platform: (typeof platforms)[number]) {
        const f = await seedCheckout(
          db,
          templates,
          accountId,
          platform,
          "INITIAL",
          "NO_OFFER",
        );
        await seedFunding(db, f);
        const customerId = await seedConsent(db, f, true);
        expect(
          await new RecoverySenderPoolService(db).allocate({
            conversationId: f.conversation.id,
            canonicalRecipient: recipient,
            initialAttemptId: f.attempt.id,
          }),
        ).toMatchObject({
          kind: "assigned",
          sender: {
            providerAccountId: accountId,
            providerPhoneNumberId: poolPhone,
          },
        });
        const template = await prepareLifecycleTemplate(
          db,
          f,
          f.request,
          "none",
        );
        const permission = await sender.consent.preflight({
          shopId: f.shop.id,
          recoveryId: f.recovery.id,
          recipient,
        });
        expect(permission.kind).toBe("allowed");
        const funding = await reserveCredit(f, f.attempt.id);
        const before = provider.requests.length;
        expect(
          await sender.send(
            f,
            customerId,
            f.attempt.id,
            "INITIAL",
            template,
            funding,
            permission,
          ),
        ).toMatchObject({ kind: "admitted" });
        const received = await provider.whatsapp.waitForMessageCount(
          before + 1,
        );
        expect(received[before]?.body).toMatchObject({
          type: "template",
          to: recipient,
          template: {
            name: template.prepared.providerTemplateName,
            components: template.prepared.template.components,
          },
        });
        const message = await sender.outbound.findExistingAdmission(
          `recovery-outreach:${f.attempt.id}`,
        );
        const finalizer: RecoveryOutreachFinalizationService =
          new RecoveryOutreachFinalizationService();
        finalizer.requireConfirmedMessage(
          message,
          f.conversation.id,
          f.attempt.id,
        );
        const policy = { followUpEnabled: true, followUpDelayMinutes: 60 };
        const expectedDueAt = new Date(message.sentAt.getTime() + 60 * 60_000);
        const jobData = {
          checkoutRecoveryId: f.recovery.id,
          sequence: 2 as const,
        };
        const jobId = createRecoveryOutreachFollowUpJobId(
          jobData,
          expectedDueAt,
        );
        ownedJobs.add(jobId);
        const attempt = await db.recoveryOutreachAttempt.findUniqueOrThrow({
          where: { id: f.attempt.id },
        });
        expect(
          await finalizer.finalizeConfirmedInitialOutreach({
            recovery: f.recovery,
            attempt,
            message,
            policy,
          }),
        ).toMatchObject({ kind: "finalized", outboundMessageId: message.id });
        await expectCredits(db, f.shop.id, 0, 1);
        const initial = await db.recoveryOutreachAttempt.findUniqueOrThrow({
          where: { id: attempt.id },
        });
        expect(initial).toMatchObject({
          status: "WAITING_FOR_RESPONSE",
          followUpDueAt: expectedDueAt,
        });
        const job = await queue.getJob(jobId);
        if (!job)
          throw new Error("Initial finalizer did not schedule the follow-up");
        expect(job.data).toEqual(jobData);
        expect(await job.getState()).toBe("delayed");
        return { f, initial, job, before: before + 1 };
      },
      async enqueueReplay(data: RecoveryOutreachFollowUpJob) {
        const id = `follow-up-worker-test-${randomUUID()}`;
        ownedJobs.add(id);
        return queue.add(RECOVERY_OUTREACH_FOLLOW_UP_JOB, data, {
          jobId: id,
          attempts: 1,
          removeOnComplete: false,
          removeOnFail: false,
        });
      },
      startWorker() {
        return createRecoveryOutreachFollowUpWorker();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type FollowUpWorkerHarness = Awaited<
  ReturnType<typeof createFollowUpWorkerHarness>
>;
