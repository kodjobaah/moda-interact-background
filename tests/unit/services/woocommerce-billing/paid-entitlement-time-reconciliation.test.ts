import { describe, expect, it, vi } from "vitest";

import {
  currentWooEntitlementWindow,
  nextWooEntitlementReconciliationAt,
} from "../../../../src/services/woocommerce-billing/paid-entitlement-window.js";
import { WooPaidEntitlementTimeReconciliationService } from "../../../../src/services/woocommerce-billing/paid-entitlement-time-reconciliation.service.js";
import { transitionWooSubscription } from "../../../../src/services/woocommerce-billing/subscription-transition.service.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const activationEnd = new Date("2026-10-31T09:30:00.000Z");

describe("Woo paid entitlement window", () => {
  it("uses exact 30-day durations and skips directly to the current covered window", () => {
    const now = new Date(activationEnd.getTime() + 45 * DAY_MS);
    const window = currentWooEntitlementWindow(activationEnd, now);

    expect(window.periodStart).toEqual(
      new Date(activationEnd.getTime() + 30 * DAY_MS),
    );
    expect(window.periodEnd).toEqual(
      new Date(activationEnd.getTime() + 60 * DAY_MS),
    );
    expect(window.periodEnd.getTime() - window.periodStart.getTime()).toBe(
      30 * DAY_MS,
    );
    expect(window.periodStart.getTime()).toBeLessThanOrEqual(now.getTime());
    expect(window.periodEnd.getTime()).toBeGreaterThan(now.getTime());
  });

  it("keeps Woo payment dates outside Moda's indexed entitlement schedule", () => {
    const nextPaymentDate = new Date("2026-11-01T09:30:00.000Z");
    const scheduled = nextWooEntitlementReconciliationAt(
      activationEnd,
      new Date("2026-12-01T09:30:00.000Z"),
    );

    expect(scheduled).toEqual(activationEnd);
    expect(scheduled).not.toEqual(nextPaymentDate);
  });

  it("uses the provider coverage fence when it arrives before the next entitlement boundary", () => {
    const coverageEnd = new Date("2026-10-20T09:30:00.000Z");

    expect(
      nextWooEntitlementReconciliationAt(activationEnd, coverageEnd),
    ).toEqual(coverageEnd);
  });

  it("rejects a future Moda boundary", () => {
    expect(() =>
      currentWooEntitlementWindow(
        activationEnd,
        new Date(activationEnd.getTime() - 1),
      ),
    ).toThrow("not due");
  });
});

describe("Woo paid entitlement time reconciliation scheduling", () => {
  it("selects only due Woo paid active subscriptions", async () => {
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      shop: {
        findUnique: vi
          .fn()
          .mockResolvedValue({ platform: "WOOCOMMERCE", status: "ACTIVE" }),
      },
      subscription: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ id: "sub-1", shopId: "shop-1" }]),
        findUnique: vi.fn().mockResolvedValue(null),
      },
    };
    const database = {
      subscription: transaction.subscription,
      $transaction: vi.fn(
        async (callback: (tx: typeof transaction) => Promise<unknown>) =>
          callback(transaction),
      ),
    };
    const service = new WooPaidEntitlementTimeReconciliationService(
      database as never,
      { schedule: vi.fn() },
      () => new Date("2026-10-31T09:30:00.000Z"),
    );
    const result = await service.reconcileOnce(10);

    expect(result).toMatchObject({ selected: 1, unchanged: 1, errors: 0 });
    expect(transaction.subscription.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "ACTIVE",
          providerSubscriptionId: { not: null },
          shop: { is: { platform: "WOOCOMMERCE", status: "ACTIVE" } },
          OR: expect.arrayContaining([
            { nextReconcileAt: { lte: new Date("2026-10-31T09:30:00.000Z") } },
            { nextReconcileAt: null, providerCoverageEndAt: { not: null } },
          ]),
        }),
      }),
    );
  });

  it.each([
    { title: "normal rollover", daysLate: 0, cancelAtPeriodEnd: false },
    {
      title:
        "restored coverage after multiple missed boundaries opens only the current window",
      daysLate: 75,
      cancelAtPeriodEnd: false,
    },
    {
      title: "scheduled cancellation before provider end",
      daysLate: 0,
      cancelAtPeriodEnd: true,
    },
  ])(
    "$title advances once using the current plan and resumes after commit",
    async ({ daysLate, cancelAtPeriodEnd }) => {
      const now = new Date(activationEnd.getTime() + daysLate * DAY_MS);
      const coverageEnd = new Date(now.getTime() + 31 * DAY_MS);
      const state = currentSubscription({
        now,
        coverageEnd,
        cancelAtPeriodEnd,
      });
      const harness = transitionHarness(state, now);
      const resume = {
        schedule: vi.fn(async () => {
          expect(harness.committed).toBe(true);
          return "resume-job";
        }),
      };
      const service = new WooPaidEntitlementTimeReconciliationService(
        harness.database as never,
        resume,
        () => now,
      );

      const result = await service.reconcileOnce(10);
      const expectedStart = new Date(
        activationEnd.getTime() + Math.floor(daysLate / 30) * 30 * DAY_MS,
      );

      expect(result).toMatchObject({ selected: 1, rolledOver: 1, errors: 0 });
      expect(harness.transaction.billingPeriod.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            periodStart: expectedStart,
            periodEnd: new Date(expectedStart.getTime() + 30 * DAY_MS),
            planId: "plan-switched-during-period",
            includedRecoveryCreditsGranted: 80,
          }),
        }),
      );
      expect(
        harness.transaction.billingPeriodEntitlementCounter.update,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { currentAllowanceQuantity: 80 },
        }),
      );
      expect(harness.transaction.subscription.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ currentPeriodStart: expectedStart }),
        }),
      );
      expect(resume.schedule).toHaveBeenCalledWith({
        shopId: "shop-1",
        trigger: "woo-billing-period-rollover",
      });
      const duplicate = await service.reconcileOnce(10);
      expect(duplicate.selected).toBe(0);
      expect(harness.transaction.billingPeriod.create).toHaveBeenCalledTimes(1);
    },
  );

  it("serializes concurrent worker scans and re-reads the period after the first commit", async () => {
    const now = new Date("2026-10-31T09:30:00.000Z");
    const state = currentSubscription({
      now,
      coverageEnd: new Date("2026-12-01T09:30:00.000Z"),
      cancelAtPeriodEnd: false,
    });
    const harness = transitionHarness(state, now);
    const resume = { schedule: vi.fn(async () => "resume-job") };
    const first = new WooPaidEntitlementTimeReconciliationService(
      harness.database as never,
      resume,
      () => now,
    );
    const second = new WooPaidEntitlementTimeReconciliationService(
      harness.database as never,
      resume,
      () => now,
    );

    const results = await Promise.all([
      first.reconcileOnce(10),
      second.reconcileOnce(10),
    ]);

    expect(
      results.reduce((count, result) => count + result.rolledOver, 0),
    ).toBe(1);
    expect(results.reduce((count, result) => count + result.unchanged, 0)).toBe(
      1,
    );
    expect(harness.transaction.billingPeriod.create).toHaveBeenCalledTimes(1);
    expect(resume.schedule).toHaveBeenCalledTimes(1);
  });

  it("freezes when non-canceled provider coverage expires without granting", async () => {
    const now = new Date("2026-10-31T09:30:00.000Z");
    const state = currentSubscription({
      now,
      coverageEnd: now,
      cancelAtPeriodEnd: false,
    });
    const harness = transitionHarness(state, now);
    const service = new WooPaidEntitlementTimeReconciliationService(
      harness.database as never,
      { schedule: vi.fn() },
      () => now,
    );

    const result = await service.reconcileOnce(10);

    expect(result).toMatchObject({ selected: 1, frozen: 1, errors: 0 });
    expect(harness.transaction.subscription.update).toHaveBeenCalledWith({
      where: { id: "subscription-1" },
      data: { status: "FROZEN", nextReconcileAt: null, lastSyncedAt: now },
    });
    expect(harness.transaction.billingPeriod.create).not.toHaveBeenCalled();
    expect(harness.transaction.billingPeriod.updateMany).not.toHaveBeenCalled();
  });

  it("repairs an existing Stripe period without granting credits on day 30", async () => {
    const providerEnd = new Date("2026-11-01T09:30:00Z");
    const state = currentSubscription({
      now: activationEnd,
      coverageEnd: providerEnd,
      cancelAtPeriodEnd: false,
    });
    state.providerSubscriptionId = "cs_test_existing";
    const harness = transitionHarness(state, activationEnd);
    const resume = { schedule: vi.fn() };
    const service = new WooPaidEntitlementTimeReconciliationService(
      harness.database as never,
      resume,
      () => activationEnd,
    );

    expect(await service.reconcileOnce(10)).toMatchObject({
      unchanged: 1,
      rolledOver: 0,
      errors: 0,
    });
    expect(state.currentPeriodEnd).toEqual(providerEnd);
    expect(state.nextReconcileAt).toEqual(providerEnd);
    expect(harness.transaction.billingPeriod.update).toHaveBeenCalledWith({
      where: { id: "period-old" },
      data: { periodEnd: providerEnd },
    });
    expect(
      harness.transaction.billingPeriodEntitlementCounter.upsert,
    ).not.toHaveBeenCalled();
    expect(resume.schedule).not.toHaveBeenCalled();
  });

  it("finalizes a scheduled cancellation at the coverage deadline and never resumes paid capacity", async () => {
    const now = new Date("2026-11-02T09:30:00.000Z");
    const coverageEnd = new Date("2026-11-01T09:30:00.000Z");
    const state = currentSubscription({
      now,
      coverageEnd,
      cancelAtPeriodEnd: true,
    });
    const laterPeriodEnd = new Date("2026-11-30T09:30:00.000Z");
    state.currentPeriodEnd = laterPeriodEnd;
    state.billingPeriod.periodEnd = laterPeriodEnd;
    const harness = transitionHarness(state, now);
    harness.transaction.billingPlan = {
      findMany: vi.fn().mockResolvedValue([{ id: "free-plan" }]),
    };
    const resume = { schedule: vi.fn() };
    const service = new WooPaidEntitlementTimeReconciliationService(
      harness.database as never,
      resume,
      () => now,
    );

    const result = await service.reconcileOnce(10);

    expect(result).toMatchObject({ selected: 1, ended: 1, errors: 0 });
    expect(harness.transaction.billingPeriod.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { periodEnd: coverageEnd },
      }),
    );
    expect(harness.transaction.billingPeriod.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "CLOSED",
          closeReason: "CONTRACT_ENDED",
        }),
      }),
    );
    expect(harness.transaction.subscription.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "ACTIVE",
          planId: "free-plan",
          providerSubscriptionId: null,
          providerCoverageEndAt: null,
          billingPeriodId: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false,
        }),
      }),
    );
    expect(resume.schedule).not.toHaveBeenCalled();
  });
});

it("freezes an unpaid Stripe renewal, then uses the paid invoice dates and grants once after a late successful retry", async () => {
  const providerStart = new Date("2027-02-22T09:30:00Z");
  const renewal = new Date("2027-03-22T09:30:00Z");
  const payment = new Date("2027-02-24T09:30:00Z");
  const state = currentSubscription({
    now: providerStart,
    coverageEnd: providerStart,
    cancelAtPeriodEnd: false,
  });
  state.providerSubscriptionId = "cs_test_existing";
  state.currentPeriodStart = state.billingPeriod.periodStart = new Date(
    "2027-01-22T09:30:00Z",
  );
  state.currentPeriodEnd = state.billingPeriod.periodEnd = providerStart;
  const { transaction } = transitionHarness(state, payment);
  const wrap = (event: string, subscription: Record<string, unknown>) => ({
    topic: `saas_billing_contract.${event}`,
    normalizedPayload: {
      subscription: { id: state.providerSubscriptionId, ...subscription },
    },
  });
  const failed = wrap("paused", {
    status: "paused",
    billing_intents: [
      {
        id: "in_renewal",
        status: "failed",
        updated_at: providerStart.toISOString(),
      },
    ],
  });
  const paid = wrap("renewed", {
    status: "active",
    coverage_start_date: providerStart.toISOString(),
    next_payment_date: renewal.toISOString(),
    billing_intents: [
      {
        id: "in_renewal",
        status: "completed",
        updated_at: payment.toISOString(),
      },
    ],
    transactions: [
      {
        id: "in_renewal",
        billing_intent_id: "in_renewal",
        completed_at: payment.toISOString(),
      },
    ],
  });
  const input = {
    shopId: state.shopId,
    contractId: state.providerSubscriptionId,
    current: state as never,
    operations: [],
  };

  await transitionWooSubscription(transaction as never, {
    ...input,
    claimedReceipt: failed,
    receipts: [failed],
    now: providerStart,
  });
  expect(state.status).toBe("FROZEN");
  expect(transaction.billingPeriod.create).not.toHaveBeenCalled();

  expect(
    await transitionWooSubscription(transaction as never, {
      ...input,
      claimedReceipt: paid,
      receipts: [failed, paid],
      now: payment,
    }),
  ).toMatchObject({ paidPeriodRenewed: true });
  expect(state).toMatchObject({
    status: "ACTIVE",
    currentPeriodStart: providerStart,
    currentPeriodEnd: renewal,
    nextReconcileAt: renewal,
  });
  expect(transaction.billingPeriod.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        periodStart: providerStart,
        periodEnd: renewal,
        includedRecoveryCreditsGranted: 80,
      }),
    }),
  );

  await transitionWooSubscription(transaction as never, {
    ...input,
    claimedReceipt: paid,
    receipts: [paid, failed],
    now: payment,
  });
  const latePaymentForPriorPeriod = new Date("2027-02-25T09:30:00Z");
  const olderPeriod = wrap("renewed", {
    status: "active",
    coverage_start_date: "2027-01-22T09:30:00.000Z",
    next_payment_date: providerStart.toISOString(),
    billing_intents: [
      {
        id: "in_older",
        status: "completed",
        updated_at: latePaymentForPriorPeriod.toISOString(),
      },
    ],
    transactions: [
      {
        id: "in_older",
        billing_intent_id: "in_older",
        completed_at: latePaymentForPriorPeriod.toISOString(),
      },
    ],
  });
  await transitionWooSubscription(transaction as never, {
    ...input,
    claimedReceipt: olderPeriod,
    receipts: [olderPeriod, paid, failed],
    now: latePaymentForPriorPeriod,
  });
  expect(state).toMatchObject({ status: "ACTIVE", currentPeriodEnd: renewal });
  expect(transaction.billingPeriod.create).toHaveBeenCalledTimes(1);
  expect(
    transaction.billingPeriodEntitlementCounter.upsert,
  ).toHaveBeenCalledTimes(1);
});

it.each([
  { plan: "Growth", allowance: 25, previousGrant: 10, price: 7500 },
  { plan: "Starter", allowance: 10, previousGrant: 25, price: 3500 },
])(
  "switches Stripe to $plan without moving the paid period or resetting usage",
  async ({ plan, allowance, previousGrant, price }) => {
    const now = new Date("2026-10-15T09:30:00Z");
    const providerEnd = new Date("2026-11-01T09:30:00Z");
    const handle = plan.toLowerCase();
    const granted = Math.max(previousGrant, allowance);
    const state = currentSubscription({
      now,
      coverageEnd: providerEnd,
      cancelAtPeriodEnd: false,
    });
    state.providerSubscriptionId = "cs_test_existing";
    state.currentPeriodEnd = state.billingPeriod.periodEnd = providerEnd;
    const { transaction } = transitionHarness(state, now);
    transaction.billingPeriodEntitlementCounter.findUnique
      .mockReset()
      .mockResolvedValue({
        id: "counter-old",
        shopId: state.shopId,
        grantedQuantity: previousGrant,
        committedQuantity: 3,
        reservedQuantity: 2,
        forfeitedQuantity: 0,
      });
    const tx = {
      ...transaction,
      billingOperation: {
        findUnique: vi.fn().mockResolvedValue({
          shopId: state.shopId,
          merchantPricingPlan: { shopifyPlanHandle: handle },
        }),
        updateMany: vi.fn(),
      },
      billingPlan: {
        findUnique: vi.fn().mockResolvedValue({
          id: `${handle}-plan`,
          name: plan,
          kind: "PAID_METERED",
          shopifyPlanHandle: handle,
          includedRecoveryConversationAllowance: allowance,
        }),
      },
    };
    const receipt = {
      topic: "saas_billing_contract.updated",
      normalizedPayload: {
        subscription: {
          id: state.providerSubscriptionId,
          status: "active",
          name: plan,
          price: (price / 100).toFixed(2),
          date_modified: now.toISOString(),
          next_payment_date: providerEnd.toISOString(),
        },
      },
    };
    await transitionWooSubscription(tx as never, {
      shopId: state.shopId,
      contractId: state.providerSubscriptionId,
      current: state as never,
      claimedReceipt: receipt,
      receipts: [receipt],
      now,
      operations: [
        {
          id: "switch",
          kind: "PLAN_SWITCH",
          state: "AWAITING_CONFIRMATION",
          createdAt: now,
          merchantPricingPlanId: `${handle}-catalogue`,
          quotedAmountMinor: price,
          merchantPricingPlan: {
            displayName: plan,
            shopifyPlanHandle: handle,
          },
          providerReference: state.providerSubscriptionId,
        },
      ],
    });

    expect(state).toMatchObject({
      planId: `${handle}-plan`,
      billingPeriodId: "period-old",
      currentPeriodEnd: providerEnd,
    });
    expect(transaction.billingPeriod.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          includedRecoveryCreditsGranted: granted,
        }),
      }),
    );
    expect(
      transaction.billingPeriodEntitlementCounter.update,
    ).toHaveBeenCalledWith({
      where: { id: "counter-old" },
      data: {
        currentAllowanceQuantity: allowance,
        grantedQuantity: granted,
        version: { increment: 1 },
      },
    });
    expect(transaction.billingPeriod.create).not.toHaveBeenCalled();
    expect(transaction.usageReservation.updateMany).not.toHaveBeenCalled();
  },
);
it("switches Stripe Starter to Growth without moving the paid period or resetting usage", async () => {
  const now = new Date("2026-10-15T09:30:00Z");
  const providerEnd = new Date("2026-11-01T09:30:00Z");
  const state = currentSubscription({
    now,
    coverageEnd: providerEnd,
    cancelAtPeriodEnd: false,
  });
  state.providerSubscriptionId = "cs_test_existing";
  state.currentPeriodEnd = state.billingPeriod.periodEnd = providerEnd;
  const { transaction } = transitionHarness(state, now);
  transaction.billingPeriodEntitlementCounter.findUnique
    .mockReset()
    .mockResolvedValue({
      id: "counter-old",
      shopId: state.shopId,
      grantedQuantity: 10,
      committedQuantity: 3,
      reservedQuantity: 2,
      forfeitedQuantity: 0,
    });
  const tx = {
    ...transaction,
    billingOperation: {
      findUnique: vi.fn().mockResolvedValue({
        shopId: state.shopId,
        merchantPricingPlan: { shopifyPlanHandle: "growth" },
      }),
      updateMany: vi.fn(),
    },
    billingPlan: {
      findUnique: vi.fn().mockResolvedValue({
        id: "growth-plan",
        name: "Growth",
        kind: "PAID_METERED",
        shopifyPlanHandle: "growth",
        includedRecoveryConversationAllowance: 25,
      }),
    },
  };
  const receipt = {
    topic: "saas_billing_contract.updated",
    normalizedPayload: {
      subscription: {
        id: state.providerSubscriptionId,
        status: "active",
        name: "Growth",
        price: "75.00",
        date_modified: now.toISOString(),
        next_payment_date: providerEnd.toISOString(),
      },
    },
  };
  await transitionWooSubscription(tx as never, {
    shopId: state.shopId,
    contractId: state.providerSubscriptionId,
    current: state as never,
    claimedReceipt: receipt,
    receipts: [receipt],
    now,
    operations: [
      {
        id: "switch",
        kind: "PLAN_SWITCH",
        state: "AWAITING_CONFIRMATION",
        createdAt: now,
        merchantPricingPlanId: "growth-catalogue",
        quotedAmountMinor: 7500,
        merchantPricingPlan: {
          displayName: "Growth",
          shopifyPlanHandle: "growth",
        },
        providerReference: state.providerSubscriptionId,
      },
    ],
  });

  expect(state).toMatchObject({
    planId: "growth-plan",
    billingPeriodId: "period-old",
    currentPeriodEnd: providerEnd,
  });
  expect(
    transaction.billingPeriodEntitlementCounter.update,
  ).toHaveBeenCalledWith({
    where: { id: "counter-old" },
    data: {
      currentAllowanceQuantity: 25,
      grantedQuantity: 25,
      version: { increment: 1 },
    },
  });
  expect(transaction.billingPeriod.create).not.toHaveBeenCalled();
  expect(transaction.usageReservation.updateMany).not.toHaveBeenCalled();
});

function currentSubscription(input: {
  now: Date;
  coverageEnd: Date;
  cancelAtPeriodEnd: boolean;
}) {
  return {
    id: "subscription-1",
    shopId: "shop-1",
    status: "ACTIVE",
    planId: "plan-switched-during-period",
    providerSubscriptionId: "woo-contract-1",
    providerCoverageEndAt: input.coverageEnd,
    cancelAtPeriodEnd: input.cancelAtPeriodEnd,
    billingPeriodId: "period-old",
    currentPeriodStart: new Date("2026-10-01T09:30:00.000Z"),
    currentPeriodEnd: activationEnd,
    nextReconcileAt: input.now,
    plan: {
      id: "plan-switched-during-period",
      kind: "PAID_METERED",
      name: "Current paid plan",
      shopifyPlanHandle: "current-plan-handle",
      includedRecoveryConversationAllowance: 80,
    },
    billingPeriod: {
      id: "period-old",
      status: "OPEN",
      planKindSnapshot: "PAID_METERED",
      periodStart: new Date("2026-10-01T09:30:00.000Z"),
      periodEnd: activationEnd,
    },
  };
}

function transitionHarness(
  state: ReturnType<typeof currentSubscription>,
  now: Date,
) {
  let due = true;
  let committed = false;
  let transactionTail = Promise.resolve();
  const transaction = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    shop: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ platform: "WOOCOMMERCE", status: "ACTIVE" }),
    },
    subscription: {
      findMany: vi.fn(),
      findUnique: vi.fn().mockResolvedValue(state),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (
          data.nextReconcileAt === null ||
          data.currentPeriodEnd instanceof Date
        )
          due = false;
        Object.assign(state, data);
        if (
          data.billingPeriodId === "period-new" &&
          data.currentPeriodStart instanceof Date &&
          data.currentPeriodEnd instanceof Date
        ) {
          state.billingPeriod = {
            ...state.billingPeriod,
            id: "period-new",
            periodStart: data.currentPeriodStart,
            periodEnd: data.currentPeriodEnd,
          };
        }
      }),
    },
    billingPeriod: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "period-new" }),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    billingPeriodEntitlementCounter: {
      findUnique: vi
        .fn()
        .mockResolvedValueOnce({
          id: "counter-old",
          grantedQuantity: 100,
          committedQuantity: 20,
          reservedQuantity: 0,
          forfeitedQuantity: 0,
          version: 1,
        })
        .mockResolvedValueOnce({
          id: "counter-old",
          grantedQuantity: 100,
          committedQuantity: 20,
          reservedQuantity: 0,
          forfeitedQuantity: 80,
          version: 2,
        })
        .mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn(),
      upsert: vi.fn(),
    },
    usageEvent: { updateMany: vi.fn() },
    usageReservation: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: 0 } }),
      updateMany: vi.fn(),
    },
    billingPlan: { findMany: vi.fn() },
  };
  const database = {
    subscription: {
      findMany: vi.fn(async () =>
        due ? [{ id: state.id, shopId: state.shopId }] : [],
      ),
    },
    $transaction: vi.fn(
      async (callback: (tx: typeof transaction) => Promise<unknown>) => {
        const previous = transactionTail;
        let release = () => {};
        transactionTail = new Promise<void>((resolve) => {
          release = resolve;
        });
        await previous;
        try {
          const result = await callback(transaction);
          committed = true;
          return result;
        } finally {
          release();
        }
      },
    ),
  };
  return {
    transaction,
    database,
    get committed() {
      return committed;
    },
    now,
  };
}
