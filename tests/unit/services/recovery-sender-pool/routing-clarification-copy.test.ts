import { describe, expect, it } from "vitest";
import {
  routingClarificationBody,
  routingClarificationFallback,
} from "../../../../src/services/recovery-sender-pool/routing-clarification-copy.js";
import type { RoutingCandidate } from "../../../../src/services/recovery-sender-pool/routing-store.js";

const candidate: RoutingCandidate = {
  optionKey: "internal-option",
  conversationId: "internal-conversation",
  routeId: "internal-route",
  shopId: "internal-shop",
  controlRevision: 1,
  facts: {
    shopLabel: "snowboards.example",
    lineItems: [
      {
        productId: "gid://shopify/Product/10464892354858",
        variantId: "gid://shopify/ProductVariant/53744798368042",
        sku: "internal-sku",
        title: "The Complete Snowboard",
        variantTitle: "Ice",
        quantity: 1,
        price: "699.95",
        customNote: "private note",
      },
    ],
    currency: "USD",
    totalPrice: "699.95",
    lastExternalActivityAt: "2026-12-03T15:05:00.000Z",
  },
};
const body = (
  candidates: RoutingCandidate[],
  shopScoped = true,
  overLimit = false,
) =>
  routingClarificationBody({
    candidates,
    shopScoped,
    overLimit,
    semanticEnabled: true,
  });

describe("customer-facing routing clarification", () => {
  it("formats the saved basket rather than serializing internal data", () => {
    const result = body([candidate]);
    expect(result).toBe(
      "1. Basket — snowboards.example\n  • 1 × The Complete Snowboard — Ice\n  Total: USD 699.95\n  Last checkout activity: 2026-12-03 15:05 UTC",
    );
    expect(result).not.toMatch(
      /internal-|gid:\/\/|wamid\.|private note|lineItems|productId|variantId/,
    );
  });
  it("preserves frozen basket numbering even when descriptions are identical", () => {
    expect(
      body([
        candidate,
        { ...candidate, optionKey: "second", conversationId: "second" },
      ]),
    ).toContain("\n\n2. Basket — snowboards.example");
  });
  it("shows only unique shop labels in neutral scope, not cross-shop basket details", () => {
    expect(
      body(
        [
          candidate,
          candidate,
          {
            ...candidate,
            routeId: "other-route",
            facts: {
              shopLabel: "other.example",
              lineItems: [{ title: "private item" }],
            },
          },
        ],
        false,
      ),
    ).toBe("1. Shop — snowboards.example\n\n2. Shop — other.example");
  });
  it("does not use internal IDs or fabricate facts for missing or malformed data", () => {
    const missing = {
      ...candidate,
      facts: {
        lineItems: [{ productId: "internal-id" }],
        totalPrice: "wrong",
        currency: "USD",
      },
    };
    expect(body([missing])).toBe(
      "1. Basket\n  • Some basket details are unavailable. Please check the original message.",
    );
    expect(body([missing], false)).toBe(routingClarificationFallback(false));
  });
  it("flattens untrusted titles and ignores unsafe identifiers and markup", () => {
    const result = body([
      {
        ...candidate,
        facts: {
          shopLabel: "store.example",
          lineItems: [
            {
              title: "*Snowboard*\n2. Basket — other",
              variantTitle: "Default Title",
              quantity: 2,
            },
            { title: "wamid.provider" },
          ],
        },
      },
    ]);
    expect(result).toContain("  • 2 × Snowboard 2. Basket — other");
    expect(result).not.toMatch(/\n2\. Basket|wamid\.|\*|Default Title/);
  });
  it("uses non-numbered original-message guidance for empty or oversized option sets", () => {
    const fallback = routingClarificationFallback(true);
    expect(body([])).toBe(fallback);
    expect(body([candidate], true, true)).toBe(fallback);
    expect(
      body(
        Array.from({ length: 40 }, (_, index) => ({
          ...candidate,
          optionKey: String(index),
        })),
      ),
    ).toBe(fallback);
    expect(body([candidate], false, true)).toBe(
      routingClarificationFallback(false),
    );
  });
});
