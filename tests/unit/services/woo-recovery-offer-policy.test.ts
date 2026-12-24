import { describe, expect, it, vi } from "vitest";
import { RecoveryPolicyService } from "../../../src/services/recovery-policy.service.js";

vi.mock("../../../src/lib/db.js", () => ({ default: {} }));

const NOW = new Date("2026-10-15T15:00:00Z");
const shopId = "woo-shop-123";
const discount = (overrides: Record<string, unknown> = {}) => ({
  id: "db-discount-1",
  shopId,
  shopifyDiscountNodeId: "woo:coupon:99",
  method: "CODE",
  providerStatus: "ACTIVE",
  providerType: "WooCoupon:code",
  lastSeenSyncGeneration: 1,
  fixedSelectable: true,
  isAvailable: true,
  unavailableAt: null,
  singleRedeemCode: "MERCHANTCHOICE",
  title: "MERCHANTCHOICE",
  summary: "custom",
  startsAt: null,
  endsAt: null,
  providerSnapshot: { provider: "WOOCOMMERCE", discountType: "plugin-type" },
  catalogue: {
    status: "CURRENT",
    syncGeneration: 1,
    lastSuccessfulSyncAt: new Date("2026-10-15T12:00:00Z"),
  },
  ...overrides,
});
const settings = (d: Record<string, unknown> | null) => ({
  recoveryDelayMinutes: 30,
  recoveryOfferMode: "FIXED",
  fixedDiscountId: "db-discount-1",
  expiresAt: null,
  followUpEnabled: false,
  followUpDelayMinutes: null,
  fixedDiscount: d,
});

function fixture(
  platform: "WOOCOMMERCE" | "SHOPIFY",
  row: Record<string, unknown> | null,
) {
  const db = {
    shop: { findUnique: vi.fn().mockResolvedValue({ platform }) },
    shopSettings: { findUnique: vi.fn().mockResolvedValue(settings(null)) },
    shopifyDiscountCatalogue: { findUnique: vi.fn().mockResolvedValue(null) },
    shopifyDiscount: { findMany: vi.fn().mockResolvedValue([]) },
    shopRecoveryPolicyOverride: {
      findUnique: vi.fn().mockResolvedValue(settings(row)),
    },
  };
  return { db, policy: new RecoveryPolicyService(db as never) };
}

describe("fixed recovery discount policy", () => {
  it.each(["SHOPIFY", "WOOCOMMERCE"] as const)(
    "uses the entire current merchant selection for %s",
    async (platform) => {
      const { policy, db } = fixture(platform, null);
      db.shopRecoveryPolicyOverride.findUnique.mockResolvedValue(null);
      db.shopifyDiscountCatalogue.findUnique.mockResolvedValue({
        status: "CURRENT",
        syncGeneration: 3,
      });
      db.shopifyDiscount.findMany.mockResolvedValue([
        { id: "first" },
        { id: "second" },
      ]);

      expect(await policy.resolve(shopId, NOW)).toMatchObject({
        authorisedDiscountIds: ["first", "second"],
        fixedDiscountId: null,
        offerSnapshot: null,
      });
      expect(db.shopifyDiscount.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            shopId,
            isAvailable: true,
            fixedSelectable: true,
            unavailableAt: null,
            providerStatus: "ACTIVE",
            lastSeenSyncGeneration: 3,
          }),
        }),
      );
      db.shopifyDiscount.findMany.mockResolvedValue([]);
      expect((await policy.resolve(shopId, NOW)).authorisedDiscountIds).toEqual(
        [],
      );
    },
  );

  it("uses an active fixed override before the merchant selection", async () => {
    const { policy, db } = fixture("WOOCOMMERCE", discount());
    expect(await policy.resolve(shopId, NOW)).toMatchObject({
      source: "ADMIN_OVERRIDE",
      authorisedDiscountIds: ["db-discount-1"],
      fixedDiscountId: "db-discount-1",
    });
    expect(db.shopifyDiscount.findMany).not.toHaveBeenCalled();
  });

  it.each([
    { label: "provider expired", changes: { providerStatus: "EXPIRED" } },
    { label: "confirmed REMOVED", changes: { providerStatus: "REMOVED" } },
    {
      label: "removed timestamp",
      changes: { unavailableAt: new Date("2026-10-14T12:00:00Z") },
    },
    { label: "missing redeem code", changes: { singleRedeemCode: null } },
    { label: "unsafe redeem code", changes: { singleRedeemCode: "a\nb" } },
    {
      label: "never successfully observed",
      changes: { catalogue: { status: "ERROR", lastSuccessfulSyncAt: null } },
    },
    { label: "different shop", changes: { shopId: "someone-else" } },
    {
      label: "non-Woo provider ID",
      changes: { shopifyDiscountNodeId: "gid://shopify/Discount/123" },
    },
  ])("will not send $label", async ({ changes }) => {
    const { policy } = fixture("WOOCOMMERCE", discount(changes));
    expect(await policy.resolve(shopId, NOW)).toMatchObject({
      authorisedDiscountIds: [],
      offerSnapshot: null,
    });
  });

  it("preserves Shopify's expiry, provider status, fixedSelectable and CURRENT gating", async () => {
    const base = discount({
      shopifyDiscountNodeId: "gid://shopify/Discount/123",
      providerStatus: "ACTIVE",
    });
    const cases = [
      { providerStatus: "EXPIRED" },
      { fixedSelectable: false },
      { endsAt: new Date("2026-01-01T00:00:00Z") },
      { catalogue: { status: "ERROR", lastSuccessfulSyncAt: NOW } },
      { startsAt: new Date("2026-11-01T00:00:00Z") },
      { lastSeenSyncGeneration: 0 },
    ];
    expect(
      (await fixture("SHOPIFY", base).policy.resolve(shopId, NOW))
        .offerSnapshot,
    ).toMatchObject({ id: "db-discount-1" });
    for (const changes of cases) {
      expect(
        (
          await fixture("SHOPIFY", { ...base, ...changes }).policy.resolve(
            shopId,
            NOW,
          )
        ).offerSnapshot,
      ).toBeNull();
    }
  });
});
