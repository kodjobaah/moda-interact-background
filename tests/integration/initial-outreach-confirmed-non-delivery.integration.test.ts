import { describe, expect, it, vi } from "vitest";
import { OutboundAdmissionReservationService } from "../../src/services/outbound-whatsapp-admission/outbound-admission-reservation.service.js";
import { reconcileInitialNonDelivery } from "../../src/services/recovery-delivery-compensation/initial-non-delivery.js";
import { RecoveryDeliveryCompensationService } from "../../src/services/recovery-delivery-compensation/reconcile.service.js";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";
import { createInitialOutreachProgressFixture } from "./fixtures/initial-outreach-progress.fixture.js";
import { failure } from "./fixtures/recovery-retry-claim.fixture.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;

suite("Confirmed asynchronous initial non-delivery (PostgreSQL)", () => {
  it.each(["free", "purchased"] as const)(
    "preserves already compensated %s history after checkout activity",
    async (source) => {
      const f = await createInitialOutreachCreditFixture({
        source,
        sentAgeMs: 60 * 60_000,
      });
      try {
        const setup = await failure(f, "131049");
        const updatedAt = new Date();
        await f.db.checkoutRecovery.update({
          where: { id: f.recoveryId },
          data: { lastExternalActivityAt: updatedAt },
        });
        const admission = new OutboundAdmissionReservationService(f.db);
        const scope = {
          shopId: f.shopId,
          recoveryId: f.recoveryId,
          outreachAttemptId: f.attemptId,
        };
        const compensation = new RecoveryDeliveryCompensationService(f.db);
        const replay = vi.spyOn(compensation, "reconcileMessage");
        for (let n = 0; n < 2; n++) {
          const progress =
            await admission.inspectInitialOutreachAdmission(scope);
          expect(progress).toMatchObject({
            kind: "failed",
            disposition: "confirmed-non-delivery",
            reconciliationRequired: false,
          });
          if (
            progress.kind !== "failed" ||
            progress.disposition !== "confirmed-non-delivery"
          )
            throw new Error("Missing durable failure receipt");
          await reconcileInitialNonDelivery(progress, compensation);
        }
        expect(replay).not.toHaveBeenCalled();
        expect(
          await f.db.recoveryOutreachRetryIntent.findUniqueOrThrow({
            where: { id: setup.intent.id },
          }),
        ).toEqual(setup.intent);
        expect(
          await f.db.usageReservation.findUniqueOrThrow({
            where: { id: setup.reservation.id },
          }),
        ).toEqual(setup.reservation);
        expect(
          await f.db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: f.attemptId },
          }),
        ).toEqual(setup.original);
        expect(
          await f.db.conversationMessage.count({
            where: { conversationId: setup.conversation.id },
          }),
        ).toBe(1);
      } finally {
        await f.close();
      }
    },
    120_000,
  );

  it("reconciles an accepted failure before the original outreach finalizer has run", async () => {
    const f = await createInitialOutreachProgressFixture();
    try {
      await f.db.conversationMessage.update({
        where: { id: f.messageId },
        data: {
          status: "FAILED",
          providerFailureCode: "131049",
          failedAt: new Date(f.sentAt.getTime() + 2_000),
        },
      });
      const admission = new OutboundAdmissionReservationService(f.db);
      const scope = {
        shopId: f.shopId,
        recoveryId: f.recoveryId,
        outreachAttemptId: f.attemptId,
      };
      const compensation = new RecoveryDeliveryCompensationService(f.db);
      const progress = await admission.inspectInitialOutreachAdmission(scope);
      expect(progress).toMatchObject({
        kind: "failed",
        disposition: "confirmed-non-delivery",
        reconciliationRequired: true,
      });
      if (
        progress.kind !== "failed" ||
        progress.disposition !== "confirmed-non-delivery"
      )
        throw new Error("Missing durable failure receipt");
      await reconcileInitialNonDelivery(progress, compensation);
      expect(await f.attempt()).toMatchObject({
        status: "FAILED",
        outboundMessageId: f.messageId,
        sentAt: f.sentAt,
      });
      expect(
        await f.db.usageReservation.findUniqueOrThrow({
          where: { id: f.reservationId },
        }),
      ).toMatchObject({ status: "RELEASED" });
      expect(
        await f.db.usageEvent.count({
          where: { idempotencyKey: `recovery-outreach:${f.attemptId}` },
        }),
      ).toBe(0);
      expect(
        await f.db.recoveryOutreachRetryIntent.count({
          where: { failedAttemptId: f.attemptId },
        }),
      ).toBe(1);
      expect(
        await admission.inspectInitialOutreachAdmission(scope),
      ).toMatchObject({
        kind: "failed",
        disposition: "confirmed-non-delivery",
        reconciliationRequired: false,
      });
    } finally {
      await f.close();
    }
  }, 120_000);
});
