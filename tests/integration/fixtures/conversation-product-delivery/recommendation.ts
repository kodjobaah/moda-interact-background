import {
  CommerceProductSchema,
  exampleFinal,
} from "@modainteract/moda-interact-shared/commerce";
import type { CommercePresentationInput } from "../../../../src/services/conversation-wrappers/contracts.js";
import { brandName, platforms } from "../outreach-composite/checkout.js";
import type { LifecycleCheckout } from "../outreach-lifecycle/authority.js";

export type RecommendationScenario =
  | "with-logo"
  | "without-logo"
  | "multiple-products"
  | "missing-image"
  | "missing-image-evidence"
  | "composite-upload-failed"
  | "stop-between-parts"
  | "window-expires-between-parts";

export const scenarios: readonly RecommendationScenario[] = [
  "with-logo",
  "without-logo",
  "multiple-products",
  "missing-image",
  "missing-image-evidence",
  "composite-upload-failed",
  "stop-between-parts",
  "window-expires-between-parts",
];
export const hasLogo = (scenario: RecommendationScenario) =>
  scenario === "with-logo" || scenario === "composite-upload-failed";
export const textOnly = (scenario: RecommendationScenario) =>
  scenario === "missing-image" || scenario === "missing-image-evidence";
export const cancelledTail = (scenario: RecommendationScenario) =>
  scenario === "stop-between-parts" ||
  scenario === "window-expires-between-parts";
export const productSource = (index: number) =>
  `https://catalog.example.net/recommendation-${index}.jpg`;

/** The model/MCP boundary is deterministic, but all host composition and
 * media source selection remain real. No IDs are inferred from answer prose. */
export function recommendation(
  f: LifecycleCheckout,
  platform: (typeof platforms)[number],
  scenario: RecommendationScenario,
) {
  const products = Array.from(
    { length: scenario === "multiple-products" ? 2 : 1 },
    (_, index) =>
      CommerceProductSchema.parse({
        productId:
          platform === "SHOPIFY"
            ? `gid://shopify/Product/${101 + index}`
            : String(101 + index),
        variantId:
          platform === "SHOPIFY"
            ? `gid://shopify/ProductVariant/${201 + index}`
            : String(201 + index),
        title: index === 0 ? "Trail Coat" : "Rain Coat",
        url: `${f.website}/products/coat-${index}`,
        observedAt: new Date().toISOString(),
        imageUrl: scenario === "missing-image" ? null : productSource(index),
        available: true,
        unitPrice: "12.00",
        currency: "GBP",
        productType: null,
        vendor: null,
      }),
  );
  const pairs = products.map(({ productId, variantId }) => ({
    productId,
    variantId,
  }));
  const urls = products.map(({ url }) => {
    if (!url) throw new Error("Fixture requires a verified product URL");
    return url;
  });
  // Keep the recommendation under the caption target. This tests a complete
  // short answer rather than the existing long-caption compaction policy.
  const replyText = products.map((p, i) => `${p.title}: ${urls[i]}`).join("\n");
  const presentation: CommercePresentationInput = {
    envelope: {
      ...exampleFinal,
      answerKind: "ANSWER",
      referralReason: null,
      replyText,
      details: {},
    },
    verified: {
      schemaVersion: 1,
      brandName,
      locale: "en",
      disposition: "STANDARD",
      storeUrl: f.website,
      products: products.map((p, i) => ({
        scope: "PRODUCT_ONLY",
        title: p.title,
        quantity: 1,
        currentPrice: p.unitPrice,
        currency: p.currency,
        url: urls[i]!,
      })),
      productFacts: [],
      optionFacts: [],
      requiresShipping: null,
      policyUrl: null,
      includeNoVerifiedOffer: false,
    },
    productPairs: pairs,
    // Product identity is still known, but image-specific evidence can be absent.
    ...(scenario === "missing-image-evidence"
      ? {}
      : { verifiedProducts: { shopId: f.shop.id, platform, products } }),
    deadlineAt: Date.now() + 20_000,
  };
  return { presentation, pairs, urls, replyText };
}
