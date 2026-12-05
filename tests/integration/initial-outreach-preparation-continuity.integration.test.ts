import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import { checkoutRecoveryService } from "../../src/services/checkout-recovery.service.js";
import { outboundWhatsAppAdmissionService } from "../../src/services/outbound-whatsapp-admission.service.js";
import {
  injectLateInitialPermitFault,
  lateInitialPermitCases,
} from "./fixtures/outreach-lifecycle/late-initial-permit-fault.js";
import { expectCredits } from "./fixtures/outreach-lifecycle/authority.js";
import {
  createInitialWorkerHarness,
  type InitialWorkerHarness,
} from "./fixtures/outreach-initial-worker/harness.js";
import { installInitialWorkerPorts } from "./fixtures/outreach-initial-worker/ports.js";
import { requireDisposableWorkerUrls } from "./fixtures/outreach-worker/harness.js";

const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;

integration("Initial outreach preparation continuity", () => {
  let db: PrismaClient;
  let h: InitialWorkerHarness;

  beforeAll(async () => {
    const { databaseUrl } = requireDisposableWorkerUrls();
    db = new PrismaClient({ datasourceUrl: databaseUrl });
    h = await createInitialWorkerHarness(db);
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
    "%s retains the indexed initial job and exact funding after %s (%s)",
    async (platform, fault, reason) => {
      const f = await h.seedDetected(platform);
      const scope = {
        shopId: f.shop.id,
        recoveryId: f.recovery.id,
        outreachAttemptId: f.attempt.id,
      };
      const before = h.provider.requests.length;
      let restoreFault: (() => Promise<void>) | undefined;
      const ports = installInitialWorkerPorts({
        db,
        h,
        f,
        fault: "none",
        logo: false,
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
      try {
        worker = h.startWorker();
        await worker.waitUntilReady();
        const job = await h.dispatch(f, "delayed");
        expect(await job.getState()).toBe("delayed");
        expect(job.attemptsMade).toBe(0);
        expect(ports.preparations).toHaveLength(1);
        expect(ports.assessments).toHaveLength(1);
        const sender = platform === "SHOPIFY" ? ports.resume : ports.wooSend;
        expect(sender).toHaveBeenCalledTimes(1);
        expect(await sender.mock.results[0]?.value).toMatchObject({
          kind: "suppressed",
          reason,
          deliveryOutcome: {
            stage: "final_permit",
            reasonCode: reason,
            providerDispatchState: "NOT_DISPATCHED",
          },
        });
        const dispatch =
          platform === "SHOPIFY" ? ports.materialize : ports.wooDispatch;
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(await dispatch.mock.results[0]?.value).toMatchObject({
          ...(platform === "SHOPIFY"
            ? { outcome: "deferred-initial-preparation" }
            : { kind: "preparation-deferred" }),
          reason,
          dueAtMs: expect.any(Number),
        });
        const messageId = ports.assessments[0]!;
        const pending = await db.recoveryOutreachAttempt.findUniqueOrThrow({
          where: { id: f.attempt.id },
        });
        expect(pending).toMatchObject({
          status: "PENDING",
          failureCode: null,
          outboundMessageId: null,
          sentAt: null,
          followUpDueAt: null,
          closedAt: null,
        });
        expect(
          await outboundWhatsAppAdmissionService.inspectInitialOutreachAdmission(
            scope,
          ),
        ).toMatchObject({
          kind: "prepared",
          message: {
            id: messageId,
            status: "PENDING",
            providerMessageId: null,
            providerDispatchKey: null,
            providerDispatchAdmittedAt: null,
            providerDispatchControlRevision: null,
            sentAt: null,
            deliveredAt: null,
            readAt: null,
            failedAt: null,
            providerFailureCode: null,
          },
        });
        const reservations = await db.usageReservation.findMany({
          where: { shopId: f.shop.id },
        });
        expect(reservations).toHaveLength(1);
        expect(reservations[0]).toMatchObject({ status: "RESERVED" });
        await expectCredits(db, f.shop.id, 1, 0);
        // The outbound usage row is durable preparation ownership, not a
        // committed recovery credit or evidence of a physical send.
        expect(
          await db.usageEvent.findUniqueOrThrow({
            where: { idempotencyKey: `recovery-outreach:${f.attempt.id}` },
          }),
        ).toMatchObject({
          shopId: f.shop.id,
          metric: "OUTBOUND_AUTOMATED_MESSAGE",
          sourceId: messageId,
        });
        if (platform === "SHOPIFY") {
          for (let i = 0; i < 2; i++) {
            await expect(
              checkoutRecoveryService.continueInitialOutreach({
                shopId: scope.shopId,
                recoveryId: scope.recoveryId,
              }),
            ).resolves.toMatchObject({
              kind: "needs-preparation",
              recoveryId: scope.recoveryId,
              outreachAttemptId: scope.outreachAttemptId,
              outboundMessageId: messageId,
            });
          }
        }
        expect(
          await db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: f.attempt.id },
          }),
        ).toEqual(pending);
        expect(
          await db.usageReservation.findMany({
            where: { shopId: f.shop.id },
            select: { id: true, sourceKey: true, status: true },
          }),
        ).toEqual(
          reservations.map(({ id, sourceKey, status }) => ({
            id,
            sourceKey,
            status,
          })),
        );
        expect(
          await db.recoveryOutreachAttempt.count({
            where: { checkoutRecoveryId: f.recovery.id },
          }),
        ).toBe(1);
        expect(
          await db.conversationMessage.count({
            where: { conversationId: f.conversation.id, direction: "OUTBOUND" },
          }),
        ).toBe(1);
        expect(
          await db.conversationModerationAssessment.count({
            where: { conversationMessageId: messageId, decision: "ALLOW" },
          }),
        ).toBe(1);
        expect(sender).toHaveBeenCalledTimes(1);
        expect(h.provider.requests).toHaveLength(before);
        await expectCredits(db, f.shop.id, 1, 0);
      } finally {
        try {
          await worker?.close();
        } finally {
          try {
            await restoreFault?.();
          } finally {
            ports.restore();
          }
        }
      }
    },
    120_000,
  );
});
