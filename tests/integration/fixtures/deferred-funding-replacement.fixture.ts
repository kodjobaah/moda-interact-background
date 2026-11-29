import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { PurchasedRecoveryReservationService } from "../../../src/services/purchased-recovery-reservation.service.js";
import type { createInitialOutreachCreditFixture } from "./arch056-initial-outreach-credit.fixture.js";
type Fixture = Awaited<ReturnType<typeof createInitialOutreachCreditFixture>>;

export async function consumeReleasedPurchasedCredit(f: Fixture) {
  const owner = new PurchasedRecoveryReservationService(f.db);
  const input = {
    shopId: f.shopId,
    sourceKey: `replacement-other-${randomUUID()}`,
  };
  const reserved = await owner.reserve(input);
  if (reserved.kind !== "reserved")
    throw new Error(`Fixture purchased reserve: ${reserved.kind}`);
  expect(await owner.commit(input)).toMatchObject({ kind: "committed" });
  return reserved.reservation;
}

export async function grantReplacementWooLot(f: Fixture) {
  if (f.provider !== "WOOCOMMERCE")
    throw new Error("Expected WooCommerce fixture");
  const id = randomUUID();
  const now = new Date();
  await f.db.$transaction(async (tx) => {
    const subscription = await tx.subscription.findUniqueOrThrow({
      where: { id: f.subscriptionId },
    });
    if (!subscription.planId) throw new Error("Missing fixture plan");
    await tx.recoveryCreditPurchase.create({
      data: {
        id,
        shopId: f.shopId,
        planId: subscription.planId,
        provider: "WOOCOMMERCE",
        providerReference: `replacement-purchase-${id}`,
        providerPurchaseAmount: "1.00",
        providerPurchaseCurrency: "USD",
        providerValuationConfirmedAt: now,
        providerPriceSnapshot: { amount: "1.00", currency: "USD" },
        creditsGranted: 1,
        currentAmount: 1,
        reservedAmount: 0,
        status: "ACTIVE",
        activatedAt: now,
      },
    });
    await tx.shopEntitlementCounter.update({
      where: {
        shopId_counter: {
          shopId: f.shopId,
          counter: "PURCHASED_RECOVERY_CREDITS",
        },
      },
      data: { grantedQuantity: { increment: 1 }, version: { increment: 1 } },
    });
  });
  return id;
}
