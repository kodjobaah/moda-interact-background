import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import { createRecoveryOutreachFollowUpJobId } from "../../src/domain/recovery-outreach-follow-up.js";
import { ScheduledFollowUpJobRepair } from "../../src/services/checkout-recovery/scheduled-follow-up-job-repair.js";
import { RecoveryFollowUpPolicyService } from "../../src/services/recovery-conversation/recovery-follow-up-policy.service.js";
import { recoveryOutreachAttemptService } from "../../src/services/recovery-outreach-attempt.service.js";
import { recoveryOutreachFollowUpService } from "../../src/services/recovery-outreach-follow-up.service.js";
import { backgroundRuntimeConfigService } from "../../src/runtime/background-runtime-config.js";
import { platforms } from "./fixtures/outreach-composite/checkout.js";
import { expectCredits } from "./fixtures/outreach-lifecycle/authority.js";
import {
  createFollowUpWorkerHarness,
  requireDisposableWorkerUrls,
  type FollowUpWorkerHarness,
} from "./fixtures/outreach-worker/harness.js";
import { installFollowUpWorkerPorts } from "./fixtures/outreach-worker/ports.js";

const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;

integration("Scheduled follow-up durable job repair", () => {
  let db: PrismaClient;
  let h: FollowUpWorkerHarness;
  beforeAll(async () => {
    const urls = requireDisposableWorkerUrls();
    db = new PrismaClient({ datasourceUrl: urls.databaseUrl });
    h = await createFollowUpWorkerHarness(db, urls.redisUrl);
  }, 60_000);
  afterAll(async () => {
    try {
      await h?.close();
    } finally {
      try {
        await db?.$disconnect();
      } finally {
        await connectionRedis.quit();
      }
    }
  }, 60_000);

  it.each(platforms)(
    "%s repairs a missing job from NO_RESPONSE without creating a new logical follow-up",
    async (platform) => {
      const { f, initial, job, before } = await h.establishInitial(platform);
      if (!initial.sentAt) throw new Error("Initial send time missing");
      const dueAt = new Date(initial.sentAt.getTime() + 1);
      await db.recoveryOutreachAttempt.update({
        where: { id: initial.id },
        data: { followUpDueAt: dueAt },
      });
      const policy = new RecoveryFollowUpPolicyService();
      const initiationKey = `scheduled-no-response:${f.recovery.id}`;
      const claim = await policy.claimSequenceTwo({
        recoveryId: f.recovery.id,
        initiator: "scheduled_no_response",
        initiationKey,
        recipient: initial.recipient,
        now: new Date(),
      });
      if (claim.kind !== "claimed")
        throw new Error(`Fixture claim failed: ${claim.reason}`);
      expect(
        await recoveryOutreachAttemptService.markNoResponseIfWaiting(
          initial.id,
        ),
      ).toMatchObject({ count: 1 });
      expect(
        await policy.releaseScheduledClaim({
          recoveryId: f.recovery.id,
          attemptId: claim.attemptId,
          initiationKey,
        }),
      ).toBe(true);
      await job.remove();
      const jobId = createRecoveryOutreachFollowUpJobId(job.data, dueAt);
      const repair = new ScheduledFollowUpJobRepair(db, {
        // The integration runner shares a disposable DB across suites. Run
        // the real discovery query, but do not enqueue other suites' records.
        repairScheduled(data, at) {
          return data.checkoutRecoveryId === f.recovery.id
            ? recoveryOutreachFollowUpService.repairScheduled(data, at)
            : Promise.resolve("retained" as const);
        },
      });
      const input = {
        limit: 250,
        checkoutRecoveryLifetimeDays:
          backgroundRuntimeConfigService.current().checkoutRecoveryLifetimeDays,
      };
      const ports = installFollowUpWorkerPorts({ db, h, f, fault: "none" });
      let worker: ReturnType<typeof h.startWorker> | undefined;
      try {
        expect(await h.queue.getJob(jobId)).toBeUndefined();
        await repair.runPage(input);
        const restored = await h.queue.getJob(jobId);
        if (!restored)
          throw new Error("Durable follow-up job was not restored");
        expect(restored.data).toEqual(job.data);
        // Repeating repair must not enqueue a replacement for the live job.
        await repair.runPage(input);
        expect((await h.queue.getJob(jobId))?.id).toBe(restored.id);
        expect(h.provider.requests).toHaveLength(before);
        await expectCredits(db, f.shop.id, 0, 1);
        worker = h.startWorker();
        await worker.waitUntilReady();
        expect(
          await restored.waitUntilFinished(h.events, 45_000),
        ).toMatchObject({
          kind: "sent",
          attemptId: claim.attemptId,
        });
        expect(h.provider.requests).toHaveLength(before + 1);
        await expectCredits(db, f.shop.id, 0, 2);
        expect(
          await db.recoveryOutreachAttempt.count({
            where: { checkoutRecoveryId: f.recovery.id },
          }),
        ).toBe(2);
        // A lost queue record after a confirmed send is not a new obligation.
        await restored.remove();
        await repair.runPage(input);
        expect(await h.queue.getJob(jobId)).toBeUndefined();
        expect(h.provider.requests).toHaveLength(before + 1);
        await expectCredits(db, f.shop.id, 0, 2);
      } finally {
        try {
          await worker?.close();
          await (await h.queue.getJob(jobId))?.remove();
        } finally {
          ports.restore();
        }
      }
    },
    120_000,
  );
});
