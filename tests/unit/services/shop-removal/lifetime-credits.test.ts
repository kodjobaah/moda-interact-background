import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ensureLifetimeFreeCounterForMappedSubscription } from "../../../../src/services/billing-reconciliation/lifetime-free-counter-repair.js";
import {
  ensureActivationLifetimeCredits,
  lockInstalledShop,
} from "../../../../src/services/shop-removal/lifetime-credits.js";
import {
  installation,
  shopRemovalBillingFixture,
} from "./billing.test-support.js";

function setup() {
  const lifecycle = shopRemovalBillingFixture();
  let counter: { id: string; grantedQuantity: number } | null = null;
  const create = vi.fn(
    async ({ data }: { data: { grantedQuantity: number } }) => {
      counter = { id: "counter-1", grantedQuantity: data.grantedQuantity };
      return counter;
    },
  );
  const fixture = {
    ...lifecycle,
    shop: { findUnique: lifecycle.shopIdentity },
    usageEvent: { count: vi.fn().mockResolvedValue(0) },
    subscription: { findUnique: vi.fn().mockResolvedValue(null) },
    shopEntitlementCounter: {
      findUnique: vi.fn(async () => counter),
      create,
      upsert: vi.fn(),
    },
    platformBillingPolicy: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ lifetimeFreeRecoveryAllowance: 7 }),
    },
  };
  return { fixture, tx: fixture as unknown as Prisma.TransactionClient };
}

describe("Shopify lifetime credit reconciliation", () => {
  it.each([0, 3, 10])(
    "keeps the retained balance cap after removal (%s)",
    async (remaining) => {
      const { fixture, tx } = setup();
      const reinstalled = {
        ...installation,
        installationGeneration: 2,
        lastRemovalCompletedAt: new Date("2026-12-10T12:00:00Z"),
        remainingLifetimeCredits: remaining,
      };
      fixture.shopRemoval.findUnique.mockResolvedValue(reinstalled);
      fixture.shopRemovalEvent.findFirst
        .mockResolvedValueOnce({ installationGeneration: 1 })
        .mockResolvedValueOnce(null);
      const locked = (await lockInstalledShop(tx, "shop-1"))!;
      const expected = Math.min(remaining, 7);
      await expect(
        ensureActivationLifetimeCredits(tx, "shop-1", locked),
      ).resolves.toMatchObject({
        created: true,
        grantedQuantity: expected,
      });
      // A second activation observes the counter established by the first.
      await expect(
        ensureActivationLifetimeCredits(tx, "shop-1", locked),
      ).resolves.toMatchObject({
        created: false,
        grantedQuantity: expected,
      });
      expect(fixture.shopEntitlementCounter.create).toHaveBeenCalledOnce();
      expect(fixture.shopRemovalEvent.create).toHaveBeenCalledOnce();
    },
  );

  it("declines activation when a purge owns the generation", async () => {
    const { fixture, tx } = setup();
    fixture.shopRemoval.findUnique.mockResolvedValue({
      ...installation,
      status: "REMOVING",
    });
    await expect(lockInstalledShop(tx, "shop-1")).resolves.toBeNull();
    expect(fixture.$queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining("shopify-shop-removal:"),
      "123",
    );
    expect(fixture.shopEntitlementCounter.create).not.toHaveBeenCalled();
  });

  it("leaves a missing counter unresolved while a reservation is active", async () => {
    const { fixture, tx } = setup();
    fixture.usageReservation.findFirst.mockResolvedValue({
      id: "active-reservation",
    });
    await expect(
      ensureLifetimeFreeCounterForMappedSubscription(
        tx,
        "shop-1",
        installation,
      ),
    ).resolves.toEqual({
      kind: "history-conflict",
    });
    expect(fixture.shopEntitlementCounter.create).not.toHaveBeenCalled();
    expect(fixture.shopEntitlementCounter.upsert).not.toHaveBeenCalled();
  });
});
