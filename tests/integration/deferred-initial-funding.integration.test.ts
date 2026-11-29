import "dotenv/config";
import { randomInt } from "node:crypto";
import { describe, expect, it } from "vitest";
import { reconcileTerminalInitialFunding } from "../../src/services/recovery-billing/terminal-initial-funding.js";
import {
  reactivatePreparedInitialFunding,
  releasePreparedInitialFunding,
} from "../../src/services/recovery-billing/deferred-initial-funding.js";
import { withOneRecoveryTransactionFault } from "./fixtures/recovery-transaction-fault.fixture.js";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";

import { InitialOutreachCreditService } from "../../src/services/recovery-billing/initial-outreach-credit.service.js";
import { hasDeferredOrExpiredInitialCredit } from "../../src/services/recovery-conversation/outbound-send-fence.service.js";
import {
  consumeReleasedPurchasedCredit,
  grantReplacementWooLot,
} from "./fixtures/deferred-funding-replacement.fixture.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;
type Source = "free" | "paid" | "purchased" | "promotional";
async function prepared(source: Source) {
  const f = await createInitialOutreachCreditFixture({
    source,
    outreachState: "prepared",
    recipient: `447700${randomInt(100000, 999999)}`,
  });
  try {
    // Assert genuine pre-dispatch evidence. Never turn an already-linked,
    // sent attempt back into an unsent one by rewriting immutable identity.
    expect(
      await f.db.recoveryOutreachAttempt.findUniqueOrThrow({
        where: { id: f.attemptId },
      }),
    ).toMatchObject({
      status: "PENDING",
      outboundMessageId: null,
      sentAt: null,
    });
    expect(
      await f.db.conversationMessage.findUniqueOrThrow({
        where: { id: f.messageId },
      }),
    ).toMatchObject({
      status: "PENDING",
      providerMessageId: null,
      sentAt: null,
      providerDispatchKey: null,
    });
    const usage = await f.db.usageEvent.create({
      data: {
        shopId: f.shopId,
        provider: f.provider,
        metric: "OUTBOUND_AUTOMATED_MESSAGE",
        quantity: 1,
        sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
        sourceId: f.messageId,
        idempotencyKey: `recovery-outreach:${f.attemptId}`,
        occurredAt: new Date(),
      },
    });
    const scope = {
      shopId: f.shopId,
      recoveryId: f.recoveryId,
      outreachAttemptId: f.attemptId,
      outboundMessageId: f.messageId,
    };
    const conversation = await f.db.conversation.findUniqueOrThrow({
      where: { checkoutRecoveryId: f.recoveryId },
      select: { id: true },
    });
    const terminalScope = {
      shopId: f.shopId,
      recoveryId: f.recoveryId,
      outreachAttemptId: f.attemptId,
      conversationId: conversation.id,
    };
    const cleanup = () =>
      reconcileTerminalInitialFunding(f.db, terminalScope, new Date());
    const read = () =>
      f.db.usageReservation.findUniqueOrThrow({
        where: { id: f.reservationId! },
      });
    const release = () =>
      f.db.$transaction((tx) =>
        releasePreparedInitialFunding(tx, scope, f.sourceKey!, new Date()),
      );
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
    return {
      ...f,
      scope,
      terminalScope,
      cleanup,
      read,
      release,
      reserved,
      usage,
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}
suite("deferred prepared initial outreach funding (PostgreSQL)", () => {
  it.each(["free", "paid", "purchased", "promotional"] as const)(
    "releases and reactivates the same %s reservation without duplicate message usage",
    async (source) => {
      const f = await prepared(source);
      try {
        await expect(f.release()).resolves.toBe(f.reservationId);
        const released = await f.read();
        expect(released).toMatchObject({
          status: "RELEASED",
          marketingDeferredAt: expect.any(Date),
          committedUsageEventId: null,
        });
        expect(await f.reserved()).toBe(0);
        await expect(f.release()).resolves.toBe(f.reservationId);
        expect((await f.read()).marketingDeferredAt).toEqual(
          released.marketingDeferredAt,
        );
        expect(await f.reserved()).toBe(0);
        await expect(
          f.service.revalidateExistingInitialOutreach(f.scope),
        ).resolves.toMatchObject({
          kind: "held",
          reason: "marketing-funding-deferred",
        });
        await expect(
          f.service.resumePreparedInitialOutreach(f.scope),
        ).resolves.toMatchObject({
          kind: "admitted",
          admission: { sourceKey: f.sourceKey },
        });
        await expect(
          f.service.resumePreparedInitialOutreach(f.scope),
        ).resolves.toMatchObject({
          kind: "admitted",
          admission: { sourceKey: f.sourceKey },
        });
        expect(await f.read()).toMatchObject({
          status: "RESERVED",
          marketingDeferredAt: null,
          expiresAt: null,
          committedUsageEventId: null,
        });
        expect(await f.reserved()).toBe(1);
        expect(
          await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
        ).toBe(1);
        expect(
          await f.db.usageEvent.findUnique({ where: { id: f.usage.id } }),
        ).not.toBeNull();
        expect(
          await f.db.conversationMessage.findUnique({
            where: { id: f.messageId },
          }),
        ).toMatchObject({ status: "PENDING", providerDispatchKey: null });
      } finally {
        await f.close();
      }
    },
  );
  it("replaces expired unused funding without a new reservation", async () => {
    const f = await prepared("free");
    try {
      await f.db.usageReservation.update({
        where: { id: f.reservationId! },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await expect(
        f.service.resumePreparedInitialOutreach(f.scope),
      ).resolves.toMatchObject({ kind: "admitted" });
      expect(await f.read()).toMatchObject({
        status: "RESERVED",
        expiresAt: null,
        marketingDeferredAt: null,
      });
      expect(await f.reserved()).toBe(1);
    } finally {
      await f.close();
    }
  });
  it("rejects ambiguous provider evidence and rolls back an interrupted release", async () => {
    const f = await prepared("free");
    try {
      await expect(
        f.db.$transaction(async (tx) => {
          await releasePreparedInitialFunding(
            tx,
            f.scope,
            f.sourceKey!,
            new Date(),
          );
          throw new Error("injected rollback");
        }),
      ).rejects.toThrow("injected rollback");
      expect(await f.read()).toMatchObject({
        status: "RESERVED",
        marketingDeferredAt: null,
      });
      await f.db.conversationMessage.update({
        where: { id: f.messageId },
        data: {
          status: "SENT",
          providerMessageId: f.providerMessageId,
          sentAt: new Date(),
        },
      });
      await expect(f.release()).rejects.toThrow("provider outcome uncertain");
      expect(await f.read()).toMatchObject({
        status: "RESERVED",
        marketingDeferredAt: null,
      });
      expect(await f.reserved()).toBe(1);
    } finally {
      await f.close();
    }
  });
  it("does not reactivate deferred funding after checkout completion", async () => {
    const f = await prepared("free");
    try {
      await f.release();
      await f.db.checkoutRecovery.update({
        where: { id: f.recoveryId },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      await expect(
        f.service.resumePreparedInitialOutreach(f.scope),
      ).resolves.toMatchObject({ kind: "blocked" });
      expect(await f.read()).toMatchObject({
        status: "RELEASED",
        marketingDeferredAt: expect.any(Date),
      });
      expect(await f.reserved()).toBe(0);
    } finally {
      await f.close();
    }
  });
});

suite("terminal prepared initial outreach funding (PostgreSQL)", () => {
  it.each(["free", "paid", "purchased", "promotional"] as const)(
    "releases unused historical %s funding and retains the refused message",
    async (source) => {
      const f = await prepared(source);
      try {
        await f.db.checkoutRecovery.update({
          where: { id: f.recoveryId },
          data: { status: "CANCELLED" },
        });
        await expect(f.cleanup()).resolves.toMatchObject({
          kind: "cancelled",
          released: true,
          reservationId: f.reservationId,
        });
        expect(await f.reserved()).toBe(0);
        expect(await f.read()).toMatchObject({
          status: "RELEASED",
          marketingDeferredAt: null,
          committedUsageEventId: null,
        });
        expect(
          await f.db.usageEvent.findUnique({ where: { id: f.usage.id } }),
        ).toBeNull();
        expect(
          await f.db.conversationMessage.findUnique({
            where: { id: f.messageId },
          }),
        ).toMatchObject({
          status: "FAILED",
          providerDispatchKey: null,
          failedAt: null,
        });
        expect(
          await f.db.recoveryOutreachAttempt.findUnique({
            where: { id: f.attemptId },
          }),
        ).toMatchObject({
          status: "FAILED",
          failureCode: "PRE_PROVIDER_REFUSED",
          outboundMessageId: f.messageId,
        });
        await expect(f.cleanup()).resolves.toMatchObject({
          kind: "unchanged",
          reason: "already-settled",
        });
        expect(await f.reserved()).toBe(0);
      } finally {
        await f.close();
      }
    },
  );
  it("clears the deferred marker and closes a prepared attempt without restoring credit twice", async () => {
    const f = await prepared("free");
    try {
      await f.release();
      const now = new Date();
      await f.db.checkoutRecovery.update({
        where: { id: f.recoveryId },
        data: { status: "EXPIRED", expiredAt: now },
      });
      await f.db.recoveryOutreachAttempt.update({
        where: { id: f.attemptId },
        data: { status: "CANCELLED", closedAt: now },
      });
      await expect(f.cleanup()).resolves.toMatchObject({
        kind: "cancelled",
        reason: "checkout-expired",
        released: false,
      });
      expect(await f.read()).toMatchObject({
        status: "RELEASED",
        marketingDeferredAt: null,
      });
      expect(await f.reserved()).toBe(0);
      expect(
        await f.db.usageEvent.findUnique({ where: { id: f.usage.id } }),
      ).toBeNull();
      await expect(
        f.service.resumePreparedInitialOutreach(f.scope),
      ).resolves.toMatchObject({ kind: "blocked" });
      expect(await f.reserved()).toBe(0);
    } finally {
      await f.close();
    }
  });
  it("preserves an existing period-close release reason", async () => {
    const f = await prepared("paid");
    try {
      await f.release();
      await f.db.usageReservation.update({
        where: { id: f.reservationId! },
        data: { marketingDeferredAt: null, releaseReason: "PERIOD_CLOSED" },
      });
      await f.db.checkoutRecovery.update({
        where: { id: f.recoveryId },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      await expect(f.cleanup()).resolves.toMatchObject({
        kind: "cancelled",
        released: false,
      });
      expect(await f.read()).toMatchObject({
        status: "RELEASED",
        releaseReason: "PERIOD_CLOSED",
        marketingDeferredAt: null,
      });
      expect(await f.reserved()).toBe(0);
    } finally {
      await f.close();
    }
  });
  it("holds live recoveries and terminal recoveries with an unacknowledged provider permit", async () => {
    const f = await prepared("free");
    try {
      await expect(f.cleanup()).resolves.toEqual({
        kind: "held",
        reason: "recovery-not-terminal",
      });
      await f.db.checkoutRecovery.update({
        where: { id: f.recoveryId },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      await f.db.conversationMessage.update({
        where: { id: f.messageId },
        data: {
          providerDispatchKey: `permit-${f.messageId}`,
          providerDispatchAdmittedAt: new Date(),
          providerDispatchControlRevision: 0,
        },
      });
      await expect(f.cleanup()).resolves.toEqual({
        kind: "held",
        reason: "provider-outcome-not-proven-unsent",
      });
      expect(await f.read()).toMatchObject({
        status: "RESERVED",
        marketingDeferredAt: null,
      });
      expect(await f.reserved()).toBe(1);
      expect(
        await f.db.usageEvent.findUnique({ where: { id: f.usage.id } }),
      ).not.toBeNull();
    } finally {
      await f.close();
    }
  });
  it("releases a reserved attempt with no message only when no unlinked outbound exists", async () => {
    const f = await prepared("free");
    try {
      await f.db.checkoutRecovery.update({
        where: { id: f.recoveryId },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      await f.db.usageEvent.delete({ where: { id: f.usage.id } });
      await expect(f.cleanup()).resolves.toEqual({
        kind: "held",
        reason: "unlinked-outbound-exists",
      });
      expect(await f.reserved()).toBe(1);
      await f.db.conversationMessage.delete({ where: { id: f.messageId } });
      await expect(f.cleanup()).resolves.toMatchObject({
        kind: "cancelled",
        released: true,
      });
      expect(await f.reserved()).toBe(0);
      expect(
        await f.db.recoveryOutreachAttempt.findUnique({
          where: { id: f.attemptId },
        }),
      ).toMatchObject({ status: "CANCELLED", outboundMessageId: null });
    } finally {
      await f.close();
    }
  });
  it.each(["rollback", "lost-ack"] as const)(
    "replays terminal cleanup after %s without a duplicate release",
    async (fault) => {
      const f = await prepared("free");
      try {
        await f.db.checkoutRecovery.update({
          where: { id: f.recoveryId },
          data: { status: "CANCELLED" },
        });
        const injected = withOneRecoveryTransactionFault(f.db, fault);
        await expect(
          reconcileTerminalInitialFunding(
            injected.database,
            f.terminalScope,
            new Date(),
          ),
        ).rejects.toMatchObject({ code: "P2028" });
        expect(injected.injected()).toBe(true);
        expect(await f.reserved()).toBe(fault === "rollback" ? 1 : 0);
        expect(await f.db.usageEvent.count({ where: { id: f.usage.id } })).toBe(
          fault === "rollback" ? 1 : 0,
        );
        await expect(f.cleanup()).resolves.toMatchObject({
          kind: fault === "rollback" ? "cancelled" : "unchanged",
        });
        expect(await f.reserved()).toBe(0);
        expect(await f.db.usageEvent.count({ where: { id: f.usage.id } })).toBe(
          0,
        );
        expect(await f.read()).toMatchObject({
          status: "RELEASED",
          marketingDeferredAt: null,
        });
      } finally {
        await f.close();
      }
    },
    60_000,
  );
  it("does not remove a provisional-looking usage event with an accounting correction", async () => {
    const f = await prepared("free");
    try {
      await f.db.checkoutRecovery.update({
        where: { id: f.recoveryId },
        data: { status: "CANCELLED" },
      });
      await f.db.usageEvent.create({
        data: {
          shopId: f.shopId,
          provider: f.provider,
          metric: "OUTBOUND_AUTOMATED_MESSAGE",
          quantity: -1,
          correctionOfUsageEventId: f.usage.id,
          idempotencyKey: `correction:${f.usage.id}`,
        },
      });
      await expect(f.cleanup()).resolves.toEqual({
        kind: "held",
        reason: "usage-not-provisional",
      });
      expect(await f.read()).toMatchObject({ status: "RESERVED" });
      expect(
        await f.db.usageEvent.findUnique({ where: { id: f.usage.id } }),
      ).not.toBeNull();
    } finally {
      await f.close();
    }
  });
});

suite("Audited deferred initial funding replacement (PostgreSQL)", () => {
  it("moves paid funding to the current period atomically, preserving the message and reservation", async () => {
    const f = await prepared("paid");
    try {
      const oldCounter =
        await f.db.billingPeriodEntitlementCounter.findUniqueOrThrow({
          where: { id: f.periodCounterId! },
        });
      await f.db.usageEvent.update({
        where: { id: f.usage.id },
        data: { billingPeriodId: oldCounter.billingPeriodId },
      });
      await f.release();
      const before = await f.read();
      const now = new Date();
      const periodStart = new Date(now.getTime() - 60_000),
        periodEnd = new Date(now.getTime() + 30 * 86400_000);
      const newCounter = await f.db.$transaction(async (tx) => {
        const sub = await tx.subscription.findUniqueOrThrow({
          where: { id: f.subscriptionId },
        });
        await tx.billingPeriod.update({
          where: { id: oldCounter.billingPeriodId },
          data: {
            status: "CLOSED",
            closedAt: now,
            closeReason: "RENEWED_SAME_PLAN",
          },
        });
        const period = await tx.billingPeriod.create({
          data: {
            shopId: f.shopId,
            subscriptionId: sub.id,
            planId: sub.planId,
            periodStart,
            periodEnd,
            status: "OPEN",
          },
        });
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            billingPeriodId: period.id,
            currentPeriodStart: periodStart,
            currentPeriodEnd: periodEnd,
          },
        });
        return tx.billingPeriodEntitlementCounter.create({
          data: {
            shopId: f.shopId,
            billingPeriodId: period.id,
            counter: "INCLUDED_RECOVERY_CREDITS",
            grantedQuantity: 1,
          },
        });
      });
      await expect(
        f.db.$transaction(async (tx) => {
          expect(
            await reactivatePreparedInitialFunding(tx, f.scope, now),
          ).toMatchObject({ kind: "admitted" });
          throw new Error("replacement rollback");
        }),
      ).rejects.toThrow("replacement rollback");
      expect(await f.read()).toEqual(before);
      expect(
        await f.db.deferredRecoveryFundingReplacement.count({
          where: { reservationId: before.id },
        }),
      ).toBe(0);
      expect(
        await f.db.billingPeriodEntitlementCounter.findUniqueOrThrow({
          where: { id: newCounter.id },
        }),
      ).toMatchObject({ reservedQuantity: 0 });
      const fault = withOneRecoveryTransactionFault(f.db, "lost-ack");
      const service = new InitialOutreachCreditService(fault.database);
      const admitted = await service.resumePreparedInitialOutreach(f.scope);
      expect(admitted).toMatchObject({
        kind: "admitted",
        admission: { kind: "paid" },
      });
      expect(fault.injected()).toBe(true);
      const after = await f.read();
      expect(after).toMatchObject({
        id: before.id,
        billingPeriodEntitlementCounterId: newCounter.id,
        status: "RESERVED",
        marketingDeferredAt: null,
        committedUsageEventId: null,
      });
      expect(after.sourceKey).not.toBe(before.sourceKey);
      expect(await service.resumePreparedInitialOutreach(f.scope)).toEqual(
        admitted,
      );
      const audit = await f.db.deferredRecoveryFundingReplacement.findMany({
        where: { reservationId: before.id },
      });
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        previousSourceKey: before.sourceKey,
        replacementSourceKey: after.sourceKey,
        previousUsageBillingPeriodId: oldCounter.billingPeriodId,
        replacementUsageBillingPeriodId: newCounter.billingPeriodId,
        outreachAttemptId: f.attemptId,
        outboundMessageId: f.messageId,
      });
      expect(
        await f.db.usageEvent.findUniqueOrThrow({ where: { id: f.usage.id } }),
      ).toMatchObject({
        billingPeriodId: newCounter.billingPeriodId,
        sourceId: f.messageId,
      });
      expect(
        await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
      ).toBe(1);
      expect(
        await f.db.billingPeriodEntitlementCounter.findUniqueOrThrow({
          where: { id: newCounter.id },
        }),
      ).toMatchObject({ reservedQuantity: 1, committedQuantity: 0 });
      expect(
        await f.db.billingPeriodEntitlementCounter.findUniqueOrThrow({
          where: { id: oldCounter.id },
        }),
      ).toMatchObject({ reservedQuantity: 0, committedQuantity: 0 });
      expect(
        await f.db.$transaction((tx) =>
          hasDeferredOrExpiredInitialCredit(tx, {
            shopId: f.shopId,
            idempotencyKey: `recovery-outreach:${f.attemptId}`,
            sourceKey: before.sourceKey,
            now,
          }),
        ),
      ).toBe(true);
    } finally {
      await f.close();
    }
  }, 300_000);

  it("uses another WooCommerce credit lot only when the released lot is exhausted", async () => {
    const f = await prepared("purchased");
    try {
      await f.release();
      const before = await f.read();
      const used = await consumeReleasedPurchasedCredit(f);
      expect(used.purchasedCreditPurchaseId).toBe(
        before.purchasedCreditPurchaseId,
      );
      expect(
        await f.service.resumePreparedInitialOutreach(f.scope),
      ).toMatchObject({ kind: "blocked" });
      expect(await f.read()).toEqual(before);
      expect(
        await f.db.deferredRecoveryFundingReplacement.count({
          where: { reservationId: before.id },
        }),
      ).toBe(0);
      const lotId = await grantReplacementWooLot(f);
      // A direct owner rewrite, even with otherwise valid foreign keys, cannot bypass the audit guard.
      await expect(
        f.db.usageReservation.update({
          where: { id: before.id },
          data: {
            purchasedCreditPurchaseId: lotId,
            marketingDeferredAt: null,
            status: "RESERVED",
          },
        }),
      ).rejects.toThrow(/DEFERRED_RECOVERY_FUNDING_REPLACEMENT_REQUIRES_AUDIT/);
      expect(
        await f.service.resumePreparedInitialOutreach(f.scope),
      ).toMatchObject({ kind: "admitted", admission: { kind: "purchased" } });
      expect(await f.read()).toMatchObject({
        id: before.id,
        sourceKey: before.sourceKey,
        purchasedCreditPurchaseId: lotId,
        status: "RESERVED",
        marketingDeferredAt: null,
      });
      expect(
        await f.db.deferredRecoveryFundingReplacement.findMany({
          where: { reservationId: before.id },
        }),
      ).toEqual([
        expect.objectContaining({
          previousOwnership: expect.objectContaining({
            purchasedCreditPurchaseId: before.purchasedCreditPurchaseId,
          }),
          replacementOwnership: expect.objectContaining({
            purchasedCreditPurchaseId: lotId,
          }),
        }),
      ]);
      expect(
        await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
      ).toBe(2);
      expect(
        await f.db.recoveryCreditPurchase.findUniqueOrThrow({
          where: { id: lotId },
        }),
      ).toMatchObject({ reservedAmount: 1, currentAmount: 1 });
      expect(
        await f.db.recoveryCreditPurchase.findUniqueOrThrow({
          where: { id: before.purchasedCreditPurchaseId! },
        }),
      ).toMatchObject({ currentAmount: 0, reservedAmount: 0 });
      expect(
        await f.db.usageEvent.findUniqueOrThrow({ where: { id: f.usage.id } }),
      ).toEqual(f.usage);
    } finally {
      await f.close();
    }
  }, 300_000);

  it("replaces an expired promotional grant with available free credit without another reservation", async () => {
    const f = await prepared("promotional");
    try {
      await f.release();
      const before = await f.read();
      const grant = await f.db.promotionalCreditGrant.findUniqueOrThrow({
        where: { id: f.grantId! },
      });
      await f.db.promotionCampaign.update({
        where: { id: grant.campaignId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const free = await f.db.shopEntitlementCounter.update({
        where: {
          shopId_counter: {
            shopId: f.shopId,
            counter: "LIFETIME_FREE_RECOVERY_CREDITS",
          },
        },
        data: { grantedQuantity: 1, version: { increment: 1 } },
      });
      expect(
        await f.service.resumePreparedInitialOutreach(f.scope),
      ).toMatchObject({
        kind: "admitted",
        admission: { kind: "lifetime-free" },
      });
      expect(await f.read()).toMatchObject({
        id: before.id,
        sourceKey: before.sourceKey,
        counterId: free.id,
        promotionalCreditGrantId: null,
        status: "RESERVED",
        marketingDeferredAt: null,
      });
      expect(
        await f.db.deferredRecoveryFundingReplacement.findMany({
          where: { reservationId: before.id },
        }),
      ).toEqual([
        expect.objectContaining({
          previousOwnership: expect.objectContaining({
            promotionalCreditGrantId: grant.id,
          }),
          replacementOwnership: expect.objectContaining({
            counterId: free.id,
            promotionalCreditGrantId: null,
          }),
        }),
      ]);
      expect(
        await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
      ).toBe(1);
      expect(
        await f.db.promotionalCreditGrant.findUniqueOrThrow({
          where: { id: grant.id },
        }),
      ).toMatchObject({ reservedQuantity: 0, committedQuantity: 0 });
      expect(
        await f.db.shopEntitlementCounter.findUniqueOrThrow({
          where: { id: free.id },
        }),
      ).toMatchObject({ reservedQuantity: 1, committedQuantity: 0 });
    } finally {
      await f.close();
    }
  }, 300_000);
});
