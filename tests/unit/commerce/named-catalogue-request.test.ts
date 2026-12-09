import { describe, expect, it } from "vitest";
import {
  namedCatalogueMatches,
  namedCatalogueRequest,
} from "../../../src/commerce/named-catalogue-request.js";
import type { TurnRecommendationObservations } from "../../../src/commerce/recommendations/observations.js";

describe("named recovery catalogue requests", () => {
  it("extracts the new catalogue subject without treating basket follow-ups as names", () => {
    expect(
      namedCatalogueRequest(
        "Can you find a brand-new grand piano in this shop, with a verified price and a product link?",
      ),
    ).toBe("grand piano");
    expect(
      namedCatalogueRequest(
        "Can you find up to two similar items that cost less, in the same currency?",
      ),
    ).toBeNull();
    expect(
      namedCatalogueRequest("Can you find the cheaper one again?"),
    ).toBeNull();
  });

  it("excludes the old snowboard even when a broad search returns it", () => {
    const product = {
      productId: "snowboard",
      variantId: "ice",
      title: "The Complete Snowboard",
      url: null,
      available: true,
      unitPrice: "600.00",
      currency: "USD",
      productType: null,
      vendor: null,
      categoryIds: [],
      collectionIds: [],
      imageUrl: null,
      observedAt: "2026-12-09T03:21:00.000Z",
    };
    const entries = [
      {
        arguments: { query: "grand piano" },
        output: {
          products: [
            product,
            {
              ...product,
              productId: "piano",
              variantId: "black",
              title: "Grand Piano",
            },
          ],
          cursor: null,
          truncated: false,
        },
      },
      {
        arguments: { query: "snowboard" },
        output: { products: [product], cursor: null, truncated: false },
      },
    ];
    const observations = {
      all: () => entries,
    } as unknown as TurnRecommendationObservations;
    expect(
      namedCatalogueMatches("grand piano", observations).map(
        (row) => row.productId,
      ),
    ).toEqual(["piano"]);
    expect(namedCatalogueMatches("concert harp", observations)).toEqual([]);
  });
});
