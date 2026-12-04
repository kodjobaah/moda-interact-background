import { randomInt, randomUUID } from "node:crypto";
import { ScheduledFollowUpRetryOpeningService } from "../../src/services/recovery-delivery-retry/follow-up-opening.js";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";
import { FreeRecoveryReservationService } from "../../src/services/free-recovery-reservation.service.js";
import { describe, expect, it } from "vitest";
import { ScheduledFollowUpRetryFundingService } from "../../src/services/recovery-delivery-retry/follow-up-funding.js";
import { ScheduledFollowUpRetryReconciliationService } from "../../src/services/recovery-delivery-retry/follow-up-reconciliation.js";
import {
  followUpRetryDispatchKey,
  checkScheduledFollowUpRetryPermit,
} from "../../src/services/recovery-delivery-retry/follow-up-permit.js";
import { lockRecoveryContext } from "../../src/services/recovery-conversation/recovery-conversation.sql.js";
import { RecoveryDeliveryCompensationService } from "../../src/services/recovery-delivery-compensation/reconcile.service.js";
import {
  prepareCompensatedFollowUp,
  registerHistoricalSender,
} from "./fixtures/follow-up-retry.fixture.js";
import { withOneRecoveryTransactionFault } from "./fixtures/recovery-transaction-fault.fixture.js";

import { PurchasedRecoveryReservationService } from "../../src/services/purchased-recovery-reservation.service.js";
import { consumeReleasedPurchasedCredit } from "./fixtures/deferred-funding-replacement.fixture.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;

async function fundedFixture(
  source: "free" | "purchased",
  recipient = "15551234567",
  followUpFunding: "free" | "purchased" = "free",
) {
  const fixture = await prepareCompensatedFollowUp(
    source,
    recipient,
    followUpFunding,
  );
  try {
    const { f, conversation, intent } = fixture;
    const due = new Date(
      Math.max(Date.now(), intent.notBeforeAt!.getTime() + 1),
    );
    const scope = {
      shopId: f.shopId,
      recoveryId: f.recoveryId,
      conversationId: conversation.id,
      intentId: intent.id,
    };
    await f.db.shopSettings.create({
      data: {
        shopId: f.shopId,
        followUpEnabled: true,
        followUpDelayMinutes: 30,
      },
    });
    await registerHistoricalSender(fixture);
    const funding = await new ScheduledFollowUpRetryFundingService(
      f.db,
      () => due,
    ).claimAndFund(scope);
    if (funding.kind !== "funded")
      throw new Error(
        `Expected funded fixture, received ${funding.kind}${funding.kind === "held" ? `: ${funding.reason}` : ""}`,
      );
    const originalReservation = await f.db.usageReservation.findUniqueOrThrow({
      where: { id: fixture.reservation.id },
    });
    const originalBlock =
      await f.db.conversationAllowanceBlock.findUniqueOrThrow({
        where: { id: fixture.block.id },
      });
    const reconciler = new ScheduledFollowUpRetryReconciliationService(
      f.db,
      () => due,
    );
    const reservation = () =>
      f.db.usageReservation.findUniqueOrThrow({
        where: { id: funding.reservationId },
      });
    const block = () =>
      f.db.conversationAllowanceBlock.findUniqueOrThrow({
        where: { id: funding.blockId },
      });
    const attempt = () =>
      f.db.recoveryOutreachAttempt.findUniqueOrThrow({
        where: { id: funding.attemptId },
      });
    const assertHistory = async () => {
      expect(
        await f.db.usageReservation.findUniqueOrThrow({
          where: { id: fixture.reservation.id },
        }),
      ).toEqual(originalReservation);
      expect(
        await f.db.conversationAllowanceBlock.findUniqueOrThrow({
          where: { id: fixture.block.id },
        }),
      ).toEqual(originalBlock);
    };
    const prepare = async () => {
      const content = "Prepared follow-up retry";
      const message = await f.db.conversationMessage.create({
        data: {
          conversationId: conversation.id,
          direction: "OUTBOUND",
          senderType: "AUTOMATION",
          status: "PENDING",
          allowanceBlockId: funding.blockId,
          content,
        },
      });
      const usage = await f.db.usageEvent.create({
        data: {
          shopId: f.shopId,
          metric: "OUTBOUND_AUTOMATED_MESSAGE",
          quantity: 1,
          provider: f.provider,
          idempotencyKey: `recovery-outreach:${funding.attemptId}`,
          sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
          sourceId: message.id,
        },
      });
      return {
        message,
        usage,
        permit: async () =>
          f.db.$transaction(async (tx) => {
            const owner = await lockRecoveryContext(tx, conversation.id);
            if (!owner) throw new Error("Missing fixture owner");
            const check = await checkScheduledFollowUpRetryPermit(tx, owner, {
              ...scope,
              attemptId: funding.attemptId,
              messageId: message.id,
              recipient,
              expectedContent: content,
              sourceKey: funding.admission.sourceKey,
              now: due,
            });
            if (check.kind !== "ready")
              throw new Error(`Fixture permit held: ${check.reason}`);
            return tx.conversationMessage.update({
              where: { id: message.id },
              data: {
                providerDispatchKey: followUpRetryDispatchKey(
                  funding.attemptId,
                ),
                providerDispatchAdmittedAt: due,
                providerDispatchControlRevision: owner.revision,
                dispatchProviderAccountId: check.sender.providerAccountId,
                dispatchProviderPhoneNumberId:
                  check.sender.providerPhoneNumberId,
              },
            });
          }),
      };
    };
    return {
      ...fixture,
      due,
      scope,
      funding,
      reconciler,
      reservation,
      block,
      attempt,
      assertHistory,
      prepare,
    };
  } catch (error) {
    await fixture.f.close();
    throw error;
  }
}

suite(
  "Follow-up retry reconciliation (real PostgreSQL, seeded receipt evidence)",
  () => {
    it.each(["free", "purchased"] as const)(
      "holds a permit through expiry then settles the exact accepted %s-platform retry once",
      async (source) => {
        const t = await fundedFixture(source);
        try {
          expect(await t.reconciler.reconcile(t.funding.blockId)).toEqual({
            kind: "ready",
            reason: "unprepared",
          });
          const prepared = await t.prepare();
          expect(await t.reconciler.reconcile(t.funding.blockId)).toEqual({
            kind: "ready",
            reason: "prepared",
          });
          await prepared.permit();
          const expired = new Date(
            (await t.block()).repairDeadlineAt!.getTime() + 1,
          );
          const restarted = new ScheduledFollowUpRetryReconciliationService(
            t.f.db,
            () => expired,
          );
          expect(await restarted.reconcile(t.funding.blockId)).toEqual({
            kind: "held",
            reason: "opening-unknown",
          });
          expect(await t.reservation()).toMatchObject({
            status: "RESERVED",
            committedUsageEventId: null,
          });
          expect(await t.block()).toMatchObject({ state: "PENDING" });
          const providerMessageId = `wamid-${randomUUID()}`;
          await t.f.db.conversationMessage.update({
            where: { id: prepared.message.id },
            data: { status: "SENT", providerMessageId, sentAt: t.due },
          });
          const fault = withOneRecoveryTransactionFault(t.f.db, "lost-ack");
          const replay = new ScheduledFollowUpRetryReconciliationService(
            fault.database,
            () => expired,
          );
          expect(await replay.reconcile(t.funding.blockId)).toEqual({
            kind: "unchanged",
            reason: "block-active",
          });
          expect(fault.injected()).toBe(true);
          const settled = await t.reservation();
          expect(settled).toMatchObject({
            status: "COMMITTED",
            compensationUsageEventId: null,
          });
          expect(settled.committedUsageEventId).toBeTruthy();
          expect(await t.block()).toMatchObject({
            state: "ACTIVE",
            repairAt: null,
            creditReservationId: t.funding.reservationId,
          });
          expect(await t.attempt()).toMatchObject({
            status: "WAITING_FOR_RESPONSE",
            outboundMessageId: prepared.message.id,
            sentAt: t.due,
            followUpDueAt: null,
          });
          expect(await restarted.reconcile(t.funding.blockId)).toEqual({
            kind: "unchanged",
            reason: "block-active",
          });
          expect(await t.reservation()).toEqual(settled);
          // The existing provider-status compensation owner must be able to
          // correct this exact new commitment without touching the prior block.
          await t.f.db.conversationMessage.update({
            where: { id: prepared.message.id },
            data: {
              status: "FAILED",
              failedAt: expired,
              providerFailureCode: "131016",
            },
          });
          expect(
            await new RecoveryDeliveryCompensationService(t.f.db).reconcile(
              providerMessageId,
            ),
          ).toBe("restored-spendable");
          expect(await t.block()).toMatchObject({ state: "CANCELLED" });
          expect(await t.reservation()).toMatchObject({
            status: "COMMITTED",
            compensationReason: "WHATSAPP_DELIVERY_FAILED",
          });
          expect(
            await t.f.db.recoveryOutreachRetryIntent.findUniqueOrThrow({
              where: { failedAttemptId: t.funding.attemptId },
            }),
          ).toMatchObject({
            fundingReservationId: t.funding.reservationId,
            failedMessageId: prepared.message.id,
          });
          await t.assertHistory();
        } finally {
          await t.f.close();
        }
      },
      60_000,
    );

    it.each(["free", "purchased"] as const)(
      "cancels obsolete prepared %s-platform work without a permit and never recreates funding",
      async (source) => {
        const t = await fundedFixture(source);
        try {
          const prepared = await t.prepare();
          await t.f.db.recoveryOutreachRetryIntent.update({
            where: { id: t.intent.id },
            data: { cancelledAt: t.due },
          });
          expect(await t.reconciler.reconcile(t.funding.blockId)).toMatchObject(
            { kind: "cancelled", reservationId: t.funding.reservationId },
          );
          expect(await t.block()).toMatchObject({
            state: "CANCELLED",
            repairAt: null,
          });
          expect(await t.reservation()).toMatchObject({
            status: "RELEASED",
            committedUsageEventId: null,
          });
          expect(await t.attempt()).toMatchObject({
            status: "FAILED",
            failureCode: "PRE_PROVIDER_REFUSED",
            outboundMessageId: prepared.message.id,
          });
          expect(
            await t.f.db.usageEvent.findUnique({
              where: { id: prepared.usage.id },
            }),
          ).toBeNull();
          expect(await t.reconciler.reconcile(t.funding.blockId)).toEqual({
            kind: "unchanged",
            reason: "block-cancelled",
          });
          await t.assertHistory();
        } finally {
          await t.f.close();
        }
      },
      60_000,
    );

    it("reconciles definitive negative receipt before local acceptance settlement", async () => {
      const t = await fundedFixture("free");
      try {
        const prepared = await t.prepare();
        await prepared.permit();
        await t.f.db.conversationMessage.update({
          where: { id: prepared.message.id },
          data: {
            status: "FAILED",
            providerMessageId: `wamid-${randomUUID()}`,
            sentAt: t.due,
            failedAt: new Date(t.due.getTime() + 1000),
            providerFailureCode: "131016",
          },
        });
        expect(await t.reconciler.reconcile(t.funding.blockId)).toMatchObject({
          kind: "compensated",
          disposition: "released",
        });
        expect(await t.block()).toMatchObject({
          state: "CANCELLED",
          repairAt: null,
        });
        expect(await t.reservation()).toMatchObject({
          status: "RELEASED",
          committedUsageEventId: null,
        });
        expect(
          await t.f.db.recoveryOutreachRetryIntent.findUniqueOrThrow({
            where: { failedAttemptId: t.funding.attemptId },
          }),
        ).toMatchObject({
          fundingReservationId: t.funding.reservationId,
          failedMessageId: prepared.message.id,
        });
        await t.assertHistory();
      } finally {
        await t.f.close();
      }
    }, 60_000);
  },
);

const uniqueRecipient = () => `447${randomInt(100_000_000, 1_000_000_000)}`;
const content = "Deferred follow-up retry";
async function marketingHold(t: Awaited<ReturnType<typeof fundedFixture>>) {
  const at = new Date(t.due.getTime() + 60_000);
  const other = await createInitialOutreachCreditFixture({
    source: t.f.provider === "SHOPIFY" ? "purchased" : "free",
    recipient: t.recipient,
  });
  try {
    await other.db.conversationMessage.update({
      where: { id: other.messageId },
      data: {
        status: "FAILED",
        providerFailureCode: "131049",
        failedAt: at,
      },
    });
    const config = await t.f.db.backgroundRuntimeConfig.findUniqueOrThrow({
      where: { id: "default" },
    });
    return {
      at,
      due: new Date(
        at.getTime() +
          config.recoveryDeliveryMarketingRetryDelayMinutes * 60_000,
      ),
    };
  } finally {
    await other.close();
  }
}

suite("Deferred follow-up funding (real PostgreSQL)", () => {
  it.each(["free", "purchased"] as const)(
    "releases and reacquires exact %s funding beyond the immutable deadline",
    async (source) => {
      const t = await fundedFixture(source, uniqueRecipient(), source);
      try {
        const opening = new ScheduledFollowUpRetryOpeningService(
          t.f.db,
          () => t.due,
        );
        const prepared = await opening.prepare(t.scope, content);
        if (prepared.kind !== "prepared")
          throw new Error(`Fixture opening held: ${prepared.reason}`);
        const original = await t.reservation();
        const originalDeadline = (await t.block()).repairDeadlineAt!;
        const usage = await t.f.db.usageEvent.findUniqueOrThrow({
          where: { idempotencyKey: `recovery-outreach:${t.funding.attemptId}` },
        });
        const hold = await marketingHold(t);
        const fault = withOneRecoveryTransactionFault(t.f.db, "lost-ack");
        const reconcile = new ScheduledFollowUpRetryReconciliationService(
          fault.database,
          () => hold.at,
        );
        expect(await reconcile.reconcile(t.funding.blockId)).toMatchObject({
          kind: "held",
          reason: "recipient-retry-cooldown",
        });
        expect(fault.injected()).toBe(true);
        expect(await t.reservation()).toMatchObject({
          id: original.id,
          status: "RELEASED",
          marketingDeferredAt: hold.at,
          committedUsageEventId: null,
        });
        const released = await t.reservation();
        expect(await reconcile.reconcile(t.funding.blockId)).toMatchObject({
          kind: "held",
          reason: "recipient-retry-cooldown",
        });
        expect(await t.reservation()).toEqual(released);
        expect(await t.block()).toMatchObject({
          state: "PENDING",
          repairDeadlineAt: originalDeadline,
          resumedFundingRepairDeadlineAt: null,
        });
        expect(await t.attempt()).toMatchObject({
          status: "PENDING",
          outboundMessageId: null,
        });
        expect(
          await t.f.db.conversationMessage.findUniqueOrThrow({
            where: { id: prepared.messageId },
          }),
        ).toMatchObject({ status: "PENDING", providerDispatchKey: null });
        expect(
          await new ScheduledFollowUpRetryOpeningService(
            t.f.db,
            () => hold.at,
          ).prepare(t.scope, content),
        ).toMatchObject({ kind: "held" });
        const resumeAt = new Date(
          Math.max(originalDeadline.getTime() + 1, hold.due.getTime() + 1),
        );
        expect(
          await new ScheduledFollowUpRetryReconciliationService(
            t.f.db,
            () => resumeAt,
          ).reconcile(t.funding.blockId),
        ).toEqual({ kind: "ready", reason: "deferred-prepared" });
        const resumed = new ScheduledFollowUpRetryOpeningService(
          t.f.db,
          () => resumeAt,
        );
        expect(await resumed.prepare(t.scope, content)).toEqual(prepared);
        expect(await resumed.prepare(t.scope, content)).toEqual(prepared);
        expect(await t.reservation()).toMatchObject({
          id: original.id,
          sourceKey: original.sourceKey,
          status: "RESERVED",
          marketingDeferredAt: null,
          counterId: original.counterId,
          purchasedCreditPurchaseId: original.purchasedCreditPurchaseId,
          committedUsageEventId: null,
        });
        expect(await t.block()).toMatchObject({
          state: "PENDING",
          repairDeadlineAt: originalDeadline,
          resumedFundingRepairDeadlineAt: new Date(
            resumeAt.getTime() + 24 * 60 * 60_000,
          ),
          creditReservationId: original.id,
        });
        expect(
          await t.f.db.usageEvent.findUniqueOrThrow({
            where: { id: usage.id },
          }),
        ).toEqual(usage);
        expect(
          await t.f.db.conversationMessage.count({
            where: { allowanceBlockId: t.funding.blockId },
          }),
        ).toBe(1);
        expect(
          await t.f.db.$transaction(async (tx) => {
            const owner = await lockRecoveryContext(tx, t.conversation.id);
            if (!owner) throw new Error("Missing owner");
            return checkScheduledFollowUpRetryPermit(tx, owner, {
              ...t.scope,
              attemptId: t.funding.attemptId,
              messageId: prepared.messageId,
              recipient: t.recipient,
              expectedContent: content,
              sourceKey: prepared.sourceKey,
              now: resumeAt,
            });
          }),
        ).toMatchObject({ kind: "ready" });
        await t.assertHistory();
      } finally {
        await t.f.close();
      }
    },
    300_000,
  );

  it("retains an unprepared retry without funding and rolls back deadline extension if capacity is consumed", async () => {
    const t = await fundedFixture("free", uniqueRecipient());
    try {
      const hold = await marketingHold(t);
      const originalDeadline = (await t.block()).repairDeadlineAt!;
      const reconciler = new ScheduledFollowUpRetryReconciliationService(
        t.f.db,
        () => hold.at,
      );
      expect(await reconciler.reconcile(t.funding.blockId)).toMatchObject({
        kind: "held",
        reason: "recipient-retry-cooldown",
      });
      const before = await t.reservation();
      expect(before).toMatchObject({
        status: "RELEASED",
        marketingDeferredAt: hold.at,
      });
      const owner = new FreeRecoveryReservationService(t.f.db);
      const other = {
        shopId: t.f.shopId,
        sourceKey: `deferred-fixture-${randomUUID()}`,
      };
      expect(await owner.reserve(other)).toMatchObject({ kind: "reserved" });
      const resumeAt = new Date(
        Math.max(originalDeadline.getTime() + 1, hold.due.getTime() + 1),
      );
      expect(
        await new ScheduledFollowUpRetryReconciliationService(
          t.f.db,
          () => resumeAt,
        ).reconcile(t.funding.blockId),
      ).toEqual({ kind: "ready", reason: "deferred-unprepared" });
      const opening = new ScheduledFollowUpRetryOpeningService(
        t.f.db,
        () => resumeAt,
      );
      expect(await opening.prepare(t.scope, content)).toMatchObject({
        kind: "held",
      });
      expect(await t.reservation()).toEqual(before);
      expect(await t.block()).toMatchObject({
        repairDeadlineAt: originalDeadline,
        resumedFundingRepairDeadlineAt: null,
      });
      expect(
        await t.f.db.conversationMessage.count({
          where: { allowanceBlockId: t.funding.blockId },
        }),
      ).toBe(0);
      expect(await owner.release(other)).toMatchObject({ kind: "released" });
      expect(await opening.prepare(t.scope, content)).toMatchObject({
        kind: "prepared",
      });
      expect(await t.reservation()).toMatchObject({
        id: before.id,
        status: "RESERVED",
        marketingDeferredAt: null,
      });
    } finally {
      await t.f.close();
    }
  }, 300_000);

  it("cleans up a superseded deferred opener without returning the same credit twice", async () => {
    const t = await fundedFixture("free", uniqueRecipient());
    try {
      const opening = new ScheduledFollowUpRetryOpeningService(
        t.f.db,
        () => t.due,
      );
      const prepared = await opening.prepare(t.scope, content);
      if (prepared.kind !== "prepared")
        throw new Error(`Fixture opening held: ${prepared.reason}`);
      const hold = await marketingHold(t);
      const reconciler = new ScheduledFollowUpRetryReconciliationService(
        t.f.db,
        () => hold.at,
      );
      expect(await reconciler.reconcile(t.funding.blockId)).toMatchObject({
        kind: "held",
        reason: "recipient-retry-cooldown",
      });
      const released = await t.reservation();
      const counter = await t.f.db.shopEntitlementCounter.findUniqueOrThrow({
        where: { id: released.counterId! },
      });
      await t.f.db.recoveryOutreachRetryIntent.update({
        where: { id: t.intent.id },
        data: { cancelledAt: hold.at },
      });
      expect(await reconciler.reconcile(t.funding.blockId)).toEqual({
        kind: "cancelled",
        reservationId: released.id,
      });
      expect(await reconciler.reconcile(t.funding.blockId)).toEqual({
        kind: "unchanged",
        reason: "block-cancelled",
      });
      expect(await t.reservation()).toMatchObject({
        id: released.id,
        status: "RELEASED",
        marketingDeferredAt: null,
        committedUsageEventId: null,
      });
      expect(
        await t.f.db.shopEntitlementCounter.findUniqueOrThrow({
          where: { id: released.counterId! },
        }),
      ).toEqual(counter);
      expect(
        await t.f.db.usageEvent.findUnique({
          where: { idempotencyKey: `recovery-outreach:${t.funding.attemptId}` },
        }),
      ).toBeNull();
      expect(await t.attempt()).toMatchObject({
        status: "FAILED",
        failureCode: "PRE_PROVIDER_REFUSED",
        outboundMessageId: prepared.messageId,
      });
      expect(await opening.prepare(t.scope, content)).toMatchObject({
        kind: "held",
      });
      await t.assertHistory();
    } finally {
      await t.f.close();
    }
  }, 300_000);

  it("reacquires expired unused funding without a new reservation or opening", async () => {
    const t = await fundedFixture("free", uniqueRecipient());
    try {
      const opening = new ScheduledFollowUpRetryOpeningService(
        t.f.db,
        () => t.due,
      );
      const prepared = await opening.prepare(t.scope, content);
      if (prepared.kind !== "prepared")
        throw new Error(`Fixture opening held: ${prepared.reason}`);
      const original = await t.reservation();
      await t.f.db.usageReservation.update({
        where: { id: original.id },
        data: { expiresAt: t.due },
      });
      expect(await t.reconciler.reconcile(t.funding.blockId)).toEqual({
        kind: "ready",
        reason: "deferred-prepared",
      });
      expect(await t.reservation()).toMatchObject({
        id: original.id,
        status: "RELEASED",
        marketingDeferredAt: t.due,
      });
      expect(await opening.prepare(t.scope, content)).toEqual(prepared);
      expect(await t.reservation()).toMatchObject({
        id: original.id,
        status: "RESERVED",
        marketingDeferredAt: null,
        expiresAt: null,
      });
      expect(
        await t.f.db.conversationMessage.count({
          where: { allowanceBlockId: t.funding.blockId },
        }),
      ).toBe(1);
      await t.assertHistory();
    } finally {
      await t.f.close();
    }
  }, 300_000);

  it("cannot extend either deadline on an ordinary funded block", async () => {
    const t = await fundedFixture("free", uniqueRecipient());
    try {
      const deadline = (await t.block()).repairDeadlineAt!;
      const extended = new Date(deadline.getTime() + 60_000);
      await expect(
        t.f.db.conversationAllowanceBlock.update({
          where: { id: t.funding.blockId },
          data: { repairDeadlineAt: extended },
        }),
      ).rejects.toThrow("ALLOWANCE_REPAIR_DEADLINE_IMMUTABLE");
      await expect(
        t.f.db.conversationAllowanceBlock.update({
          where: { id: t.funding.blockId },
          data: { resumedFundingRepairDeadlineAt: extended },
        }),
      ).rejects.toThrow("ALLOWANCE_RESUMED_FUNDING_REQUIRES_DEFERRED_SOURCE");
      expect(await t.block()).toMatchObject({
        repairDeadlineAt: deadline,
        resumedFundingRepairDeadlineAt: null,
      });
    } finally {
      await t.f.close();
    }
  }, 300_000);
});

suite("Audited deferred follow-up funding replacement (PostgreSQL)", () => {
  it("reuses the same allowance and message after switching exhausted purchased funding to free capacity", async () => {
    const t = await fundedFixture("purchased", uniqueRecipient(), "purchased");
    try {
      const prepared = await new ScheduledFollowUpRetryOpeningService(
        t.f.db,
        () => t.due,
      ).prepare(t.scope, content);
      if (prepared.kind !== "prepared")
        throw new Error(`Fixture opening held: ${prepared.reason}`);
      const originalDeadline = (await t.block()).repairDeadlineAt!;
      const hold = await marketingHold(t);
      expect(
        await new ScheduledFollowUpRetryReconciliationService(
          t.f.db,
          () => hold.at,
        ).reconcile(t.funding.blockId),
      ).toMatchObject({ kind: "held", reason: "recipient-retry-cooldown" });
      const before = await t.reservation();
      expect(before).toMatchObject({
        status: "RELEASED",
        marketingDeferredAt: hold.at,
      });
      const used = await consumeReleasedPurchasedCredit(t.f);
      expect(used.purchasedCreditPurchaseId).toBe(
        before.purchasedCreditPurchaseId,
      );
      const free = await t.f.db.shopEntitlementCounter.update({
        where: {
          shopId_counter: {
            shopId: t.f.shopId,
            counter: "LIFETIME_FREE_RECOVERY_CREDITS",
          },
        },
        data: { grantedQuantity: { increment: 1 }, version: { increment: 1 } },
      });
      const resumeAt = new Date(
        Math.max(originalDeadline.getTime() + 1, hold.due.getTime() + 1),
      );
      const opening = new ScheduledFollowUpRetryOpeningService(
        t.f.db,
        () => resumeAt,
      );
      expect(await opening.prepare(t.scope, content)).toEqual(prepared);
      expect(await opening.prepare(t.scope, content)).toEqual(prepared);
      expect(await t.reservation()).toMatchObject({
        id: before.id,
        counterId: free.id,
        purchasedCreditPurchaseId: null,
        status: "RESERVED",
        marketingDeferredAt: null,
      });
      expect(await t.block()).toMatchObject({
        creditReservationId: before.id,
        repairDeadlineAt: originalDeadline,
        state: "PENDING",
      });
      expect(
        await t.f.db.deferredRecoveryFundingReplacement.findMany({
          where: { reservationId: before.id },
        }),
      ).toEqual([
        expect.objectContaining({
          previousOwnership: expect.objectContaining({
            purchasedCreditPurchaseId: before.purchasedCreditPurchaseId,
          }),
          replacementOwnership: expect.objectContaining({
            counterId: free.id,
            purchasedCreditPurchaseId: null,
          }),
        }),
      ]);
      await expect(
        new PurchasedRecoveryReservationService(t.f.db).release({
          shopId: t.f.shopId,
          sourceKey: before.sourceKey,
        }),
      ).rejects.toThrow("Reservation funding owner has changed");
      expect(
        await t.f.db.conversationMessage.count({
          where: { allowanceBlockId: t.funding.blockId },
        }),
      ).toBe(1);
      expect(
        await t.f.db.usageEvent.count({
          where: { idempotencyKey: `recovery-outreach:${t.funding.attemptId}` },
        }),
      ).toBe(1);
      await t.assertHistory();
    } finally {
      await t.f.close();
    }
  }, 300_000);
});
