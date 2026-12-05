import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { outboundWhatsAppAdmissionService } from "../../src/services/outbound-whatsapp-admission.service.js";
import { connectionRedis } from "../../src/lib/redis.js";
import { createRecoveryOutreachFollowUpJobId } from "../../src/domain/recovery-outreach-follow-up.js";
import { ScheduledFollowUpJobRepair } from "../../src/services/checkout-recovery/scheduled-follow-up-job-repair.js";
import { recoveryOutreachFollowUpService } from "../../src/services/recovery-outreach-follow-up.service.js";
import { backgroundRuntimeConfigService } from "../../src/runtime/background-runtime-config.js";
import { recoveryAllowanceService } from "../../src/services/recovery-allowance/renewal.service.js";
import { recoveryBillingService } from "../../src/services/recovery-billing.service.js";
import { RecoveryFollowUpPolicyService } from "../../src/services/recovery-conversation/recovery-follow-up-policy.service.js";
import { recoveryOutreachAttemptService } from "../../src/services/recovery-outreach-attempt.service.js";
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

integration("Scheduled prepared follow-up continuity", () => {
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
      (["intact", "missing", "released", "expired"] as const).map((fault) => ({
        platform,
        fault,
      })),
    ),
  )(
    "$platform resumes the original prepared message with $fault funding/job evidence",
    async ({ platform, fault }) => {
      const { f, initial, job, before } = await h.establishInitial(platform);
      const now = new Date();
      await db.recoveryOutreachAttempt.update({
        where: { id: initial.id },
        data: { followUpDueAt: now },
      });
      const policy = new RecoveryFollowUpPolicyService();
      const initiationKey = `scheduled-no-response:${f.recovery.id}`;
      const claim = await policy.claimSequenceTwo({
        recoveryId: f.recovery.id,
        recipient: f.attempt.recipient,
        initiator: "scheduled_no_response",
        initiationKey,
        now,
      });
      if (claim.kind !== "claimed")
        throw new Error(`Unexpected claim: ${claim.reason}`);
      const attemptId = claim.attemptId;
      expect(
        await recoveryOutreachAttemptService.markNoResponseIfWaiting(
          initial.id,
        ),
      ).toMatchObject({ count: 1 });
      const intent = await recoveryAllowanceService.beginFollowUp({
        shopId: f.shop.id,
        recoveryId: f.recovery.id,
        attemptId,
        limits: await recoveryAllowanceService.limits(f.shop.id),
      });
      const funding = await recoveryBillingService.admit({
        shopId: f.shop.id,
        recoveryId: f.recovery.id,
        outreachAttemptId: attemptId,
      });
      if (funding.kind !== "admitted")
        throw new Error(`Unexpected funding: ${funding.reason}`);
      const original = await db.usageReservation.findUniqueOrThrow({
        where: { sourceKey: funding.admission.sourceKey },
      });
      await recoveryAllowanceService.attachFollowUp(
        intent,
        funding.admission.sourceKey,
      );
      const reserved = await outboundWhatsAppAdmissionService.reserve({
        shopId: f.shop.id,
        conversationId: f.conversation.id,
        idempotencyKey: `recovery-outreach:${attemptId}`,
        recoveryCreditSourceKey: funding.admission.sourceKey,
        senderType: "AUTOMATION",
        content:
          "Original follow-up preparation interrupted before provider permit",
      });
      if (reserved.kind !== "admitted" || reserved.terminal)
        throw new Error(
          `Unexpected prepared message reservation: ${JSON.stringify(reserved)}`,
        );
      const messageId = reserved.messageId;
      expect(
        await db.conversationMessage.findUniqueOrThrow({
          where: { id: messageId },
        }),
      ).toMatchObject({
        status: "PENDING",
        allowanceBlockId: intent.id,
        providerDispatchKey: null,
        providerMessageId: null,
      });
      await expectCredits(db, f.shop.id, 1, 1);
      if (fault === "released") {
        await recoveryBillingService.releaseBeforeProvider(funding.admission);
        await expectCredits(db, f.shop.id, 0, 1);
      } else if (fault === "expired") {
        await db.usageReservation.update({
          where: { id: original.id },
          data: { expiresAt: new Date(Date.now() - 1_000) },
        });
      }
      const ports = installFollowUpWorkerPorts({
        db,
        h,
        f,
        fault: "none",
        expectedReservedBeforePrepare: 1,
      });
      let worker: ReturnType<typeof h.startWorker> | undefined;
      const repairedId = createRecoveryOutreachFollowUpJobId(job.data, now);
      let runnable = job;
      try {
        if (fault !== "intact") {
          await job.remove();
          const repair = new ScheduledFollowUpJobRepair(db, {
            repairScheduled(data, at) {
              return data.checkoutRecoveryId === f.recovery.id
                ? recoveryOutreachFollowUpService.repairScheduled(data, at)
                : Promise.resolve("retained" as const);
            },
          });
          const input = {
            limit: 250,
            checkoutRecoveryLifetimeDays:
              backgroundRuntimeConfigService.current()
                .checkoutRecoveryLifetimeDays,
          };
          expect(await h.queue.getJob(repairedId)).toBeUndefined();
          await repair.runPage(input);
          const restored = await h.queue.getJob(repairedId);
          if (!restored)
            throw new Error("Prepared follow-up job was not restored");
          runnable = restored;
          await repair.runPage(input);
          expect((await h.queue.getJob(repairedId))?.id).toBe(restored.id);
          // Discovery is read-only: accounting recovery belongs to the worker.
          await expectCredits(db, f.shop.id, fault === "released" ? 0 : 1, 1);
          expect(h.provider.requests).toHaveLength(before);
        }
        worker = h.startWorker();
        await worker.waitUntilReady();
        if (fault === "intact") await runnable.promote();
        expect(
          await runnable.waitUntilFinished(h.events, 45_000),
        ).toMatchObject({
          kind: "sent",
          attemptId,
        });
        expect(ports.preparations[0]?.attemptId).toBe(attemptId);
        expect(ports.assessments).toEqual([messageId]);
        expect(
          await db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: attemptId },
          }),
        ).toMatchObject({ outboundMessageId: messageId });
        expect(
          await db.conversationMessage.findUniqueOrThrow({
            where: { id: messageId },
          }),
        ).toMatchObject({ status: "SENT", allowanceBlockId: intent.id });
        expect(
          await db.conversationMessage.count({
            where: { allowanceBlockId: intent.id },
          }),
        ).toBe(1);
        expect(h.provider.requests).toHaveLength(before + 1);
        await expectCredits(db, f.shop.id, 0, 2);
        expect(
          await db.usageReservation.findUniqueOrThrow({
            where: { id: original.id },
          }),
        ).toMatchObject({ status: "COMMITTED", marketingDeferredAt: null });
        expect(
          await db.conversationAllowanceBlock.findUniqueOrThrow({
            where: { id: intent.id },
          }),
        ).toMatchObject({ creditReservationId: original.id });
        expect(
          await db.usageReservation.count({ where: { shopId: f.shop.id } }),
        ).toBe(2);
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
          if (fault !== "intact")
            await (await h.queue.getJob(repairedId))?.remove();
        } finally {
          ports.restore();
        }
      }
    },
    120_000,
  );
});
