import "dotenv/config";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import { checkoutRecoveryService } from "../../src/services/checkout-recovery.service.js";
import { outboundWhatsAppAdmissionService } from "../../src/services/outbound-whatsapp-admission.service.js";
import { RecoveryOutreachAttemptService } from "../../src/services/recovery-outreach-attempt.service.js";
import { writeLocalStop } from "../../src/services/whatsapp-contact-opt-out/stop-writer.js";
import { recipient } from "./fixtures/outreach-composite/checkout.js";
import { expectCredits } from "./fixtures/outreach-lifecycle/authority.js";
import {
  createInitialWorkerHarness,
  type InitialWorkerHarness,
} from "./fixtures/outreach-initial-worker/harness.js";
import { installInitialWorkerPorts } from "./fixtures/outreach-initial-worker/ports.js";
import { requireDisposableWorkerUrls } from "./fixtures/outreach-worker/harness.js";

const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;

integration("Initial outreach refusal reconciliation", () => {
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

  it.each(["stop", "changed-product"] as const)(
    "preserves the Shopify pre-provider refusal after late %s and blocks re-entry",
    async (refusal) => {
      const f = await h.seedDetected("SHOPIFY");
      const scope = {
        shopId: f.shop.id,
        recoveryId: f.recovery.id,
        outreachAttemptId: f.attempt.id,
      };
      const before = h.provider.requests.length;
      const ports = installInitialWorkerPorts({
        db,
        h,
        f,
        fault: "none",
        logo: false,
        afterAllowedModeration: async () => {
          if (refusal === "stop") {
            await writeLocalStop(db, {
              shopId: f.shop.id,
              canonical: recipient,
              eventId: randomUUID(),
              at: new Date(),
            });
          } else {
            await db.checkoutRecovery.update({
              where: { id: f.recovery.id },
              data: {
                lineItems: [{ ...f.lineItems[0]!, variantId: "changed-variant" }],
              },
            });
          }
        },
      });
      let worker: ReturnType<typeof h.startWorker> | undefined;
      try {
        worker = h.startWorker();
        await worker.waitUntilReady();
        await h.dispatch(f);
        expect(ports.preparations).toHaveLength(1);
        expect(ports.assessments).toHaveLength(1);
        expect(ports.resume).toHaveBeenCalledTimes(1);
        expect(await ports.resume.mock.results[0]?.value).toMatchObject({
          kind: "suppressed",
          reason:
            refusal === "stop"
              ? "conversation-invalid"
              : "TEMPLATE_REGISTRATION_UNAVAILABLE",
        });
        const messageId = ports.assessments[0]!;
        const failed = await db.recoveryOutreachAttempt.findUniqueOrThrow({
          where: { id: f.attempt.id },
        });
        expect(failed).toMatchObject({
          status: "FAILED",
          failureCode: "PRE_PROVIDER_REFUSED",
          outboundMessageId: messageId,
          sentAt: null,
          followUpDueAt: null,
        });
        expect(failed.closedAt).not.toBeNull();
        expect(
          await outboundWhatsAppAdmissionService.inspectInitialOutreachAdmission(
            scope,
          ),
        ).toMatchObject({
          kind: "failed",
          disposition: "pre-permit-refused",
          message: {
            id: messageId,
            status: "FAILED",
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
        await expect(
          checkoutRecoveryService.continueInitialOutreach({
            shopId: scope.shopId,
            recoveryId: scope.recoveryId,
          }),
        ).resolves.toEqual({
          kind: "blocked",
          recoveryId: f.recovery.id,
          reason: "pre-permit-refused",
        });
        // Re-enter the durable continuation once more. It must not create a
        // new prepared message, send, reserve capacity, or change the failure.
        await expect(
          checkoutRecoveryService.continueInitialOutreach({
            shopId: scope.shopId,
            recoveryId: scope.recoveryId,
          }),
        ).resolves.toMatchObject({
          kind: "blocked",
          reason: "pre-permit-refused",
        });
        expect(ports.resume).toHaveBeenCalledTimes(1);
        expect(ports.preparations).toHaveLength(1);
        expect(ports.assessments).toHaveLength(1);
        expect(h.provider.requests).toHaveLength(before);
        expect(
          await db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: f.attempt.id },
          }),
        ).toEqual(failed);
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
          await db.usageEvent.count({
            where: { idempotencyKey: `recovery-outreach:${f.attempt.id}` },
          }),
        ).toBe(0);
        expect(
          await db.usageReservation.count({
            where: { shopId: f.shop.id },
          }),
        ).toBe(1);
        expect(
          await db.usageReservation.count({
            where: { shopId: f.shop.id, status: "RELEASED" },
          }),
        ).toBe(1);
        await expectCredits(db, f.shop.id, 0, 0);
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

  it("records an unlinked initial failure only for the owning open attempt", async () => {
    const f = await h.seedDetected("SHOPIFY");
    const service = new RecoveryOutreachAttemptService(db);
    const input = {
      shopId: f.shop.id,
      recoveryId: f.recovery.id,
      outreachAttemptId: f.attempt.id,
      reason: "normal-cap-reached",
    };
    const original = await db.recoveryOutreachAttempt.findUniqueOrThrow({
      where: { id: f.attempt.id },
    });
    expect(original).toMatchObject({
      status: "PENDING",
      outboundMessageId: null,
      closedAt: null,
    });
    await expect(
      service.markInitialFailureIfOpen({ ...input, shopId: randomUUID() }),
    ).resolves.toEqual({ count: 0 });
    await expect(
      service.markInitialFailureIfOpen({ ...input, recoveryId: randomUUID() }),
    ).resolves.toEqual({ count: 0 });
    expect(
      await db.recoveryOutreachAttempt.findUniqueOrThrow({
        where: { id: f.attempt.id },
      }),
    ).toEqual(original);
    await expect(service.markInitialFailureIfOpen(input)).resolves.toEqual({
      count: 1,
    });
    const failed = await db.recoveryOutreachAttempt.findUniqueOrThrow({
      where: { id: f.attempt.id },
    });
    expect(failed).toMatchObject({
      status: "FAILED",
      failureCode: input.reason,
      outboundMessageId: null,
      sentAt: null,
    });
    await expect(
      service.markInitialFailureIfOpen({
        ...input,
        reason: "conversation-invalid",
      }),
    ).resolves.toEqual({ count: 0 });
    expect(
      await db.recoveryOutreachAttempt.findUniqueOrThrow({
        where: { id: f.attempt.id },
      }),
    ).toEqual(failed);
  }, 60_000);
});
