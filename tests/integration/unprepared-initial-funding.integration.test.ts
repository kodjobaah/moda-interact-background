import "dotenv/config";
import { randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import { findExactRecoveryReservationSource } from "../../src/services/recovery-delivery-compensation/lineage.js";
import { releaseReservedSource } from "../../src/services/recovery-delivery-compensation/reserved.js";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;

type Source = "free" | "paid" | "purchased" | "promotional";

async function fixture(
  source: Source = "free",
  outreachState: "unprepared" | "prepared" = "unprepared",
) {
  const f = await createInitialOutreachCreditFixture({
    source,
    outreachState,
    recipient: `447700${randomInt(100000, 999999)}`,
  });
  const scope = {
    shopId: f.shopId,
    recoveryId: f.recoveryId,
    outreachAttemptId: f.attemptId,
  };
  const read = () =>
    f.db.usageReservation.findUniqueOrThrow({
      where: { id: f.reservationId! },
    });
  const expire = () =>
    f.db.usageReservation.update({
      where: { id: f.reservationId! },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
  const release = () =>
    f.db.$transaction(async (tx) => {
      const existing = await findExactRecoveryReservationSource(
        tx,
        f.shopId,
        f.attemptId,
      );
      if (!existing) throw new Error("fixture funding missing");
      return releaseReservedSource(tx, existing);
    });
  const reserved = async () =>
    f.counterId
      ? (
          await f.db.shopEntitlementCounter.findUniqueOrThrow({
            where: { id: f.counterId },
          })
        ).reservedQuantity
      : f.periodCounterId
        ? (
            await f.db.billingPeriodEntitlementCounter.findUniqueOrThrow({
              where: { id: f.periodCounterId },
            })
          ).reservedQuantity
        : (
            await f.db.promotionalCreditGrant.findUniqueOrThrow({
              where: { id: f.grantId! },
            })
          ).reservedQuantity;
  const revalidate = () =>
    f.service.revalidateExistingInitialOutreach({
      ...scope,
      outboundMessageId: null,
    });
  const resume = () => f.service.resumeUnpreparedInitialOutreach(scope);
  return { ...f, scope, read, expire, release, reserved, revalidate, resume };
}

suite("unprepared original initial funding (PostgreSQL)", () => {
  it.each(["free", "paid", "purchased", "promotional"] as const)(
    "reactivates expired %s funding without manufacturing message or usage evidence",
    async (source) => {
      const f = await fixture(source);
      try {
        await f.expire();
        await expect(f.revalidate()).resolves.toMatchObject({
          kind: "held",
          reason: "reservation-expired",
        });
        for (let execution = 0; execution < 2; execution++) {
          await expect(f.resume()).resolves.toMatchObject({
            kind: "admitted",
            admission: { sourceKey: f.sourceKey },
          });
        }
        expect(await f.read()).toMatchObject({
          id: f.reservationId,
          status: "RESERVED",
          expiresAt: null,
          marketingDeferredAt: null,
          committedUsageEventId: null,
        });
        expect(await f.reserved()).toBe(1);
        expect(
          await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
        ).toBe(1);
        expect(
          await f.db.conversationMessage.count({
            where: { conversation: { checkoutRecoveryId: f.recoveryId } },
          }),
        ).toBe(0);
        expect(
          await f.db.usageEvent.count({ where: { shopId: f.shopId } }),
        ).toBe(0);
        expect(
          await f.db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: f.attemptId },
          }),
        ).toMatchObject({
          status: "PENDING",
          outboundMessageId: null,
          failureCode: null,
        });
      } finally {
        await f.close();
      }
    },
  );

  it("reuses a previously released original reservation without a deferral marker", async () => {
    const f = await fixture();
    try {
      await f.release();
      expect(await f.read()).toMatchObject({
        status: "RELEASED",
        marketingDeferredAt: null,
      });
      expect(await f.reserved()).toBe(0);
      await expect(f.revalidate()).resolves.toMatchObject({
        kind: "held",
        reason: "unprepared-funding-released",
      });
      await expect(f.resume()).resolves.toMatchObject({
        kind: "admitted",
        admission: { sourceKey: f.sourceKey },
      });
      expect(await f.read()).toMatchObject({
        id: f.reservationId,
        status: "RESERVED",
        marketingDeferredAt: null,
      });
      expect(await f.reserved()).toBe(1);
      expect(
        await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
      ).toBe(1);
    } finally {
      await f.close();
    }
  });

  it("does not reinterpret a prepared message as an unprepared claim", async () => {
    const f = await fixture("free", "prepared");
    try {
      await f.expire();
      const before = await f.read();
      await expect(f.resume()).resolves.toEqual({
        kind: "blocked",
        reason: "reservation-in-flight",
      });
      expect(await f.read()).toEqual(before);
      expect(await f.reserved()).toBe(1);
    } finally {
      await f.close();
    }
  });

  it("does not reopen a closed original attempt", async () => {
    const f = await fixture();
    try {
      await f.release();
      await f.db.recoveryOutreachAttempt.update({
        where: { id: f.attemptId },
        data: { status: "CANCELLED", closedAt: new Date() },
      });
      const before = await f.read();
      await expect(f.resume()).resolves.toEqual({
        kind: "blocked",
        reason: "reservation-in-flight",
      });
      expect(await f.read()).toEqual(before);
      expect(await f.reserved()).toBe(0);
    } finally {
      await f.close();
    }
  });

  it("does not reactivate a reservation after merchant opt-out", async () => {
    const f = await fixture();
    try {
      await f.release();
      await f.db.shopFeaturePreference.updateMany({
        where: { shopId: f.shopId },
        data: { enabled: false },
      });
      await expect(f.resume()).resolves.toEqual({
        kind: "blocked",
        reason: "feature-unavailable",
      });
      expect(await f.read()).toMatchObject({
        status: "RELEASED",
        committedUsageEventId: null,
      });
      expect(await f.reserved()).toBe(0);
    } finally {
      await f.close();
    }
  });
});
