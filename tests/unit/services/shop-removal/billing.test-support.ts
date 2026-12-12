import { vi } from "vitest";

export const installation = {
  id: "removal-1",
  activeShopId: "shop-1",
  shopifyShopId: "123",
  status: "INSTALLED" as const,
  installationGeneration: 1,
  lastRemovalCompletedAt: null as Date | null,
  remainingLifetimeCredits: null as number | null,
};

export function shopRemovalBillingFixture() {
  return {
    $queryRawUnsafe: vi.fn().mockResolvedValue([]),
    shopRemoval: { findUnique: vi.fn().mockResolvedValue(installation) },
    shopRemovalEvent: {
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "grant-event" }),
    },
    shopIdentity: vi.fn().mockResolvedValue({
      platform: "SHOPIFY",
      shopifyShopId: "gid://shopify/Shop/123",
    }),
    usageReservation: { findFirst: vi.fn().mockResolvedValue(null) },
  };
}
