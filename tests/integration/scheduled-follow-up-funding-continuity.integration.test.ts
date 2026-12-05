import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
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

integration("Scheduled follow-up funding continuity", () => {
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
      (["released", "expired"] as const).map((fault) => ({ platform, fault })),
    ),
  )(
    "$platform reuses the $fault original follow-up reservation",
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
      if (fault === "released") {
        // Definitive pre-provider revalidation release, before attaching the
        // allowance. Preserve the same logical attempt but relinquish its claim.
        await recoveryBillingService.releaseBeforeProvider(funding.admission);
        expect(
          await policy.releaseScheduledClaim({
            recoveryId: f.recovery.id,
            attemptId,
            initiationKey,
          }),
        ).toBe(true);
        await expectCredits(db, f.shop.id, 0, 1);
      } else {
        // Simulate interruption after attaching the source but before preparing
        // a message. Attaching clears the work lease; expire only the reservation.
        await recoveryAllowanceService.attachFollowUp(
          intent,
          funding.admission.sourceKey,
        );
        await db.usageReservation.update({
          where: { id: original.id },
          data: { expiresAt: new Date(Date.now() - 1_000) },
        });
        await expectCredits(db, f.shop.id, 1, 1);
      }
      if (fault === "released") {
        await db.conversationAllowanceBlock.update({
          where: { id: intent.id },
          data: { repairLeaseUntil: new Date(Date.now() - 1_000) },
        });
      }
      const ports = installFollowUpWorkerPorts({
        db,
        h,
        f,
        fault: "none",
        expectedReservedBeforePrepare: fault === "expired" ? 1 : 0,
      });
      let worker: ReturnType<typeof h.startWorker> | undefined;
      try {
        worker = h.startWorker();
        await worker.waitUntilReady();
        await job.promote();
        expect(await job.waitUntilFinished(h.events, 45_000)).toMatchObject({
          kind: "sent",
          attemptId,
        });
        expect(ports.preparations[0]?.attemptId).toBe(attemptId);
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
        } finally {
          ports.restore();
        }
      }
    },
    120_000,
  );
});
