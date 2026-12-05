import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import { automatedRecoveryTemplateService } from "../../src/services/recovery-template-integration/automated-recovery-template.service.js";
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

integration("Scheduled follow-up preparation continuity", () => {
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

  it.each(
    platforms.flatMap((platform) =>
      (["template", "capacity"] as const).map((fault) => ({
        platform,
        fault,
      })),
    ),
  )(
    "$platform resumes the original scheduled job after $fault unavailability",
    async ({ platform, fault }) => {
      const { f, initial, job, before } = await h.establishInitial(platform);
      const counterKey = {
        shopId_counter: {
          shopId: f.shop.id,
          counter: "LIFETIME_FREE_RECOVERY_CREDITS" as const,
        },
      };
      let ports = installFollowUpWorkerPorts({ db, h, f, fault: "none" });
      const prepare = automatedRecoveryTemplateService.prepare.bind(
        automatedRecoveryTemplateService,
      );
      const prepareSpy = vi.spyOn(automatedRecoveryTemplateService, "prepare");
      if (fault === "template") {
        prepareSpy.mockResolvedValueOnce({
          kind: "unavailable",
          reason: "NO_APPROVED_ASSIGNMENT",
        });
      } else {
        prepareSpy.mockImplementationOnce(async (input) => {
          const selected = await prepare(input);
          expect(selected.kind).toBe("prepared");
          // Exhaust actual available test credits after preparation but before
          // the production funding admission. Do not mock the billing result.
          await db.shopEntitlementCounter.update({
            where: counterKey,
            data: { grantedQuantity: 1, version: { increment: 1 } },
          });
          return selected;
        });
      }
      let worker: ReturnType<typeof h.startWorker> | undefined;
      try {
        worker = h.startWorker();
        await worker.waitUntilReady();
        await db.recoveryOutreachAttempt.update({
          where: { id: initial.id },
          data: { followUpDueAt: new Date() },
        });
        await job.promote();
        await vi.waitFor(
          async () => {
            expect(prepareSpy).toHaveBeenCalledOnce();
            expect(await job.getState()).toBe("delayed");
          },
          { timeout: 45_000, interval: 100 },
        );
        const deferred = await h.queue.getJob(job.id!);
        expect(deferred?.attemptsMade).toBe(0);
        expect(h.provider.requests).toHaveLength(before);
        expect(ports.assessments).toHaveLength(0);
        const sequenceTwo = await db.recoveryOutreachAttempt.findUniqueOrThrow({
          where: {
            checkoutRecoveryId_sequence: {
              checkoutRecoveryId: f.recovery.id,
              sequence: 2,
            },
          },
        });
        expect(sequenceTwo).toMatchObject({
          status: "PENDING",
          initiatedBy: null,
          initiationKey: null,
          outboundMessageId: null,
          sentAt: null,
        });
        expect(
          await db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: initial.id },
          }),
        ).toMatchObject({
          status: fault === "capacity" ? "NO_RESPONSE" : "WAITING_FOR_RESPONSE",
        });
        expect(
          await db.usageReservation.count({ where: { shopId: f.shop.id } }),
        ).toBe(1);

        if (fault === "capacity") {
          await db.shopEntitlementCounter.update({
            where: counterKey,
            data: { grantedQuantity: 2, version: { increment: 1 } },
          });
          // Advance the existing funding-work lease only, since the test
          // promotes the original job before its five-minute delay expires.
          await db.conversationAllowanceBlock.updateMany({
            where: {
              conversationId: f.conversation.id,
              fundingKind: "FOLLOW_UP",
              state: "PENDING",
            },
            data: { repairLeaseUntil: new Date(Date.now() - 1_000) },
          });
        }
        await expectCredits(db, f.shop.id, 0, 1);
        prepareSpy.mockRestore();
        ports.restore();
        ports = installFollowUpWorkerPorts({ db, h, f, fault: "none" });
        if (!deferred) throw new Error("Original deferred job disappeared");
        await deferred.promote();
        expect(
          await deferred.waitUntilFinished(h.events, 45_000),
        ).toMatchObject({
          kind: "sent",
          attemptId: sequenceTwo.id,
        });
        expect(ports.preparations).toHaveLength(1);
        expect(ports.preparations[0]?.attemptId).toBe(sequenceTwo.id);
        expect(h.provider.requests).toHaveLength(before + 1);
        await expectCredits(db, f.shop.id, 0, 2);
        const replay = await h.enqueueReplay(job.data);
        expect(await replay.waitUntilFinished(h.events, 30_000)).toMatchObject({
          kind: "suppressed",
          reason: "already-sent",
        });
        expect(h.provider.requests).toHaveLength(before + 1);
        expect(
          await db.recoveryOutreachAttempt.count({
            where: { checkoutRecoveryId: f.recovery.id },
          }),
        ).toBe(2);
        await expectCredits(db, f.shop.id, 0, 2);
      } finally {
        try {
          await worker?.close();
        } finally {
          prepareSpy.mockRestore();
          ports.restore();
        }
      }
    },
    120_000,
  );
});
