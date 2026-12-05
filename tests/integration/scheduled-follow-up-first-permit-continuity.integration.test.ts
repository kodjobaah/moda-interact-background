import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import { outboundWhatsAppAdmissionService } from "../../src/services/outbound-whatsapp-admission.service.js";
import { expectCredits } from "./fixtures/outreach-lifecycle/authority.js";
import {
  injectLateInitialPermitFault,
  lateInitialPermitCases,
} from "./fixtures/outreach-lifecycle/late-initial-permit-fault.js";
import {
  createFollowUpWorkerHarness,
  requireDisposableWorkerUrls,
  type FollowUpWorkerHarness,
} from "./fixtures/outreach-worker/harness.js";
import { installFollowUpWorkerPorts } from "./fixtures/outreach-worker/ports.js";

const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;

integration("Original scheduled follow-up final-permit continuity", () => {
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

  it.each(lateInitialPermitCases)(
    "%s defers and resumes the original follow-up after %s (%s)",
    async (platform, fault, reason) => {
      const { f, initial, job, before } = await h.establishInitial(platform);
      let restoreFault: (() => Promise<void>) | undefined;
      let ports = installFollowUpWorkerPorts({
        db,
        h,
        f,
        fault: "none",
        afterAllowedModeration: async () => {
          restoreFault = await injectLateInitialPermitFault(
            db,
            f,
            h.poolPhone,
            fault,
          );
        },
      });
      let worker: ReturnType<typeof h.startWorker> | undefined;
      const firstSend = vi.spyOn(
        outboundWhatsAppAdmissionService,
        "sendTemplate",
      );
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
            expect(firstSend).toHaveBeenCalledOnce();
            expect(await job.getState()).toBe("delayed");
          },
          { timeout: 45_000, interval: 100 },
        );
        expect(await firstSend.mock.results[0]?.value).toMatchObject({
          kind: "suppressed",
          deliveryOutcome: {
            stage: "final_permit",
            reasonCode: reason,
            providerDispatchState: "NOT_DISPATCHED",
          },
        });
        const deferred = await h.queue.getJob(job.id!);
        expect(deferred?.attemptsMade).toBe(0);
        expect(h.provider.requests).toHaveLength(before);
        expect(ports.assessments).toHaveLength(1);
        const messageId = ports.assessments[0]!;
        const attemptId = ports.preparations[0]!.attemptId;
        const message = await db.conversationMessage.findUniqueOrThrow({
          where: { id: messageId },
        });
        expect(message).toMatchObject({
          status: "PENDING",
          providerDispatchKey: null,
          providerDispatchAdmittedAt: null,
          providerMessageId: null,
          failedAt: null,
        });
        const block = await db.conversationAllowanceBlock.findUniqueOrThrow({
          where: { id: message.allowanceBlockId! },
        });
        const reservation = await db.usageReservation.findUniqueOrThrow({
          where: { id: block.creditReservationId! },
        });
        expect(reservation.status).toBe("RESERVED");
        const attempt = await db.recoveryOutreachAttempt.findUniqueOrThrow({
          where: { id: attemptId },
        });
        expect(attempt).toMatchObject({
          sequence: 2,
          status: "PENDING",
          initiatedBy: "AUTOMATION",
          initiationKey: `scheduled-no-response:${f.recovery.id}`,
          outboundMessageId: null,
          sentAt: null,
          failureCode: null,
        });
        expect(
          await db.usageEvent.findUniqueOrThrow({
            where: { idempotencyKey: `recovery-outreach:${attemptId}` },
          }),
        ).toMatchObject({ sourceId: messageId });
        await expectCredits(db, f.shop.id, 1, 1);
        await restoreFault?.();
        restoreFault = undefined;
        ports.restore();
        ports = installFollowUpWorkerPorts({
          db,
          h,
          f,
          fault: "none",
          expectedReservedBeforePrepare: 1,
        });
        if (!deferred)
          throw new Error("Original deferred follow-up job disappeared");
        await deferred.promote();
        expect(
          await deferred.waitUntilFinished(h.events, 45_000),
        ).toMatchObject({
          kind: "sent",
          attemptId,
        });
        expect(firstSend).toHaveBeenCalledOnce();
        expect(ports.assessments).toEqual([messageId]);
        expect(
          await db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: attemptId },
          }),
        ).toMatchObject({
          outboundMessageId: messageId,
          status: "WAITING_FOR_RESPONSE",
        });
        expect(
          await db.usageReservation.findUniqueOrThrow({
            where: { id: reservation.id },
          }),
        ).toMatchObject({ status: "COMMITTED" });
        expect(
          await db.conversationMessage.count({
            where: { allowanceBlockId: block.id },
          }),
        ).toBe(1);
        expect(
          await db.usageReservation.count({ where: { shopId: f.shop.id } }),
        ).toBe(2);
        await expectCredits(db, f.shop.id, 0, 2);
        expect(h.provider.requests).toHaveLength(before + 1);
        const replay = await h.enqueueReplay(job.data);
        expect(await replay.waitUntilFinished(h.events, 30_000)).toMatchObject({
          kind: "suppressed",
          reason: "already-sent",
        });
        expect(h.provider.requests).toHaveLength(before + 1);
      } finally {
        try {
          await worker?.close();
        } finally {
          try {
            await restoreFault?.();
          } finally {
            firstSend.mockRestore();
            ports.restore();
          }
        }
      }
    },
    150_000,
  );
});
