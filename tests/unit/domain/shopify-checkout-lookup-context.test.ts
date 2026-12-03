import { describe, expect, it } from "vitest";
import {
  mergeShopifyLookupContext,
  missingShopifyLookupFields,
} from "../../../src/domain/shopify-checkout-lookup-context.js";

const known = {
  abandonedCheckoutUrl: "https://shop.example/recover",
  checkoutCreatedAt: "2026-11-30T10:00:00.000Z",
};

describe("Shopify checkout lookup context", () => {
  it("reports only missing field names, never their values", () => {
    expect(missingShopifyLookupFields(known)).toEqual([]);
    expect(missingShopifyLookupFields({ checkoutCreatedAt: null })).toEqual([
      "abandoned-checkout-url",
      "checkout-created-at",
    ]);
    expect(
      missingShopifyLookupFields({ ...known, abandonedCheckoutUrl: " " }),
    ).toEqual(["abandoned-checkout-url"]);
  });

  it("does not overwrite known hints with missing or blank values", () => {
    expect(
      mergeShopifyLookupContext(
        { abandonedCheckoutUrl: "", checkoutCreatedAt: null },
        known,
        true,
      ),
    ).toEqual(known);
  });

  it("fills missing context but retains newer conflicting hints", () => {
    expect(
      mergeShopifyLookupContext(
        known,
        {
          abandonedCheckoutUrl: null,
          checkoutCreatedAt: "2026-11-30T11:00:00.000Z",
        },
        false,
      ),
    ).toEqual({
      abandonedCheckoutUrl: known.abandonedCheckoutUrl,
      checkoutCreatedAt: "2026-11-30T11:00:00.000Z",
    });
    expect(
      mergeShopifyLookupContext(
        known,
        { ...known, abandonedCheckoutUrl: "https://shop.example/new" },
        false,
      ).abandonedCheckoutUrl,
    ).toBe("https://shop.example/new");
  });
});
