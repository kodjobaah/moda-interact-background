import { randomInt, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";
import { failure } from "./fixtures/recovery-retry-claim.fixture.js";
import {
  FailedRecoveryResumptionService,
  isFailedRecoverySuccessor,
} from "../../src/services/checkout-recovery/failed-recovery-resumption.service.js";
import { readRecipientRetryWindow } from "../../src/services/recovery-delivery-retry/recipient-window.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;

suite("Failed checkout resumption", () => {
  it("supersedes the settled Shopify snapshot without undoing billing or the recipient hold", async () => {
    const recipient = `447${randomInt(100_000_000, 1_000_000_000)}`;
    const f = await createInitialOutreachCreditFixture({
      source: "free",
      recipient,
      sentAgeMs: 10 * 60_000,
    });
    try {
      const settled = await failure(f, "131049", {
        recipient,
        phone: BigInt(`0x${randomUUID().replace(/-/g, "")}`).toString(),
        account: "918273645546372819",
      });
      const existing = await f.db.checkoutRecovery.findUniqueOrThrow({
        where: { id: f.recoveryId },
      });
      const resumed = new FailedRecoveryResumptionService(f.db);
      expect(await resumed.reconsider(existing, f.sentAt)).toBe("unchanged");
      const activityAt = new Date();
      expect(await resumed.reconsider(existing, activityAt)).toBe("successor");
      const closed = await f.db.checkoutRecovery.findUniqueOrThrow({
        where: { id: f.recoveryId },
      });
      expect(closed).toMatchObject({
        status: "CANCELLED",
        generation: existing.generation,
        lastExternalActivityAt: activityAt,
      });
      expect(
        await f.db.recoveryOutreachRetryIntent.findUniqueOrThrow({
          where: { id: settled.intent.id },
        }),
      ).toMatchObject({
        cancelledAt: activityAt,
        notBeforeAt: settled.intent.notBeforeAt,
        policy: "PROVIDER_POLICY_HOLD",
        fundingReservationId: settled.reservation.id,
        failedMessageId: f.messageId,
      });
      expect(
        await f.db.usageReservation.findUniqueOrThrow({
          where: { id: settled.reservation.id },
        }),
      ).toEqual(settled.reservation);
      expect(await resumed.reconsider(closed, activityAt)).toBe("successor");
      expect(
        await isFailedRecoverySuccessor(
          f.db,
          closed,
          closed.generation + 1,
          activityAt,
        ),
      ).toBe(true);
      expect(
        await isFailedRecoverySuccessor(
          f.db,
          closed,
          closed.generation + 2,
          activityAt,
        ),
      ).toBe(false);
      expect(
        await f.db.checkoutRecoveryStatusHistory.count({
          where: {
            checkoutRecoveryId: closed.id,
            reason: "FAILED_OUTREACH_CHECKOUT_RESUMED",
          },
        }),
      ).toBe(1);
      expect(
        await readRecipientRetryWindow(f.db, {
          intentId: null,
          recipient,
          now: activityAt,
        }),
      ).toEqual({
        kind: "held",
        reason: "recipient-retry-cooldown",
        notBeforeAt: settled.intent.notBeforeAt,
      });
      expect(
        await readRecipientRetryWindow(f.db, {
          intentId: null,
          recipient,
          now: settled.intent.notBeforeAt!,
        }),
      ).toEqual({ kind: "ready" });
    } finally {
      await f.close();
    }
  }, 300_000);
});
