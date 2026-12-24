import { describe, expect, it, vi } from "vitest";
import {
  loadRecommendationContext,
  refreshRecommendationPolicy,
} from "../../../../src/commerce/recommendations/context.js";

describe("loadRecommendationContext", () => {
  it.each(["NONE", "FIXED"] as const)(
    "loads one owned prompt set and the %s policy",
    async (mode) => {
      const platform = {
        scope: "PLATFORM",
        shopId: null,
        activePromptRevisionId: "platform-rev",
        activePromptRevision: {
          id: "platform-rev",
          status: "PUBLISHED",
          promptText: "Platform instructions",
          prompt: { scope: "PLATFORM", shopId: null },
        },
      };
      const findMany = vi.fn(async () => [platform]);
      const shopSettings = {
        findUnique: vi.fn(async () => ({
          recoveryDelayMinutes: 30,
          recoveryOfferMode: mode,
          followUpEnabled: false,
          followUpDelayMinutes: null,
        })),
      };
      const selected = vi.fn(async () => [
        { id: "coupon-a" },
        { id: "coupon-b" },
      ]);
      const db = {
        shop: { findUnique: vi.fn(async () => ({ platform: "WOOCOMMERCE" })) },
        shopifyDiscountCatalogue: {
          findUnique: vi.fn(async () => ({
            status: "CURRENT",
            syncGeneration: 1,
          })),
        },
        shopifyDiscount: { findMany: selected },
        commerceAgentConfiguration: { findMany },
        shopSettings,
        shopRecoveryPolicyOverride: { findUnique: vi.fn(async () => null) },
      } as never;
      const signal = new AbortController().signal;
      const assertCurrent = vi.fn(async () => undefined);
      const now = () => new Date("2026-11-05T00:00:00.000Z");
      const result = await loadRecommendationContext({
        recovery: {
          id: "recovery-1",
          shopId: "shop-1",
          generation: 1,
          currency: "GBP",
          lineItems: [],
          shop: { platform: "WOOCOMMERCE", domain: "store.example/shop" },
        },
        turn: {
          contractVersion: "commerce.v1",
          shopId: "shop-1",
          checkoutRecoveryId: "recovery-1",
          conversationId: "c1",
          inboundVersion: 2,
        },
        grant: { id: "g1", releaseId: "rel1" },
        db,
        environment: "TEST",
        signal,
        assertCurrent,
        now,
      });
      expect(result.provider).toBe("WOOCOMMERCE");
      expect(result.policy).toMatchObject({
        mode,
        authorisedDiscountIds: mode === "FIXED" ? ["coupon-a", "coupon-b"] : [],
      });
      expect(result.storeUrl).toBe("https://store.example/shop");
      expect(findMany).toHaveBeenCalledOnce();
      if (mode === "FIXED") {
        selected.mockResolvedValueOnce([{ id: "coupon-b" }]);
        await expect(
          refreshRecommendationPolicy({
            context: result,
            db,
            signal,
            assertCurrent,
            now,
          }),
        ).rejects.toMatchObject({ code: "DENIED" });
      }
    },
  );
});
