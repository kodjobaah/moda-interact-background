import { describe, expect, it, vi } from "vitest";
import type { CommerceToolResult } from "@modainteract/moda-interact-shared/commerce";
import {
  CommerceModelInvocationFailure,
  type CommerceModelInvoker,
  type ModelRequest,
} from "@modainteract/moda-interact-shared/commerce/runner";
import { OPTIONAL_ENRICHMENT_FALLBACK } from "../../../src/agents/initial-outreach-neutral-evaluation.js";
import { createInitialOutreachOfferGraph } from "../../../src/agents/initial-outreach-offer.graph.js";
import { InitialOutreachAgentContextSchema } from "../../../src/agents/initial-outreach-offer.types.js";
import type { OutreachMcpToolDescriptor } from "../../../src/services/recovery-offers/recovery-outreach-mcp-selector.service.js";

const offer = {
  offerId: "offer-1",
  title: "Welcome saving",
  method: "CODE" as const,
  code: "SAVE10",
  startsAt: null,
  endsAt: null,
  support: "SUPPORTED" as const,
  reasonCodes: [],
};

const details = {
  offer,
  providerDiscountId: "provider-discount-1",
  facts: {
    provider: "SHOPIFY" as const,
    completeness: "COMPLETE" as const,
    observedAt: "2026-10-31T12:00:00.000Z",
    providerStatus: "ACTIVE",
    unavailableAt: null,
    discountKind: "PERCENTAGE" as const,
    discountValue: "10",
    discountCurrency: "GBP",
    targeting: {
      kind: "PRODUCTS" as const,
      includedProductIds: ["gid://shopify/Product/1"],
      includedVariantIds: [],
      includedCategoryIds: [],
      includedCollectionIds: [],
      excludedProductIds: [],
      excludedVariantIds: [],
      excludedCategoryIds: [],
      excludedCollectionIds: [],
    },
    minimumSubtotal: null,
    maximumSubtotal: null,
    subtotalRequirementCurrency: null,
    minimumQuantity: null,
    usageLimit: 10,
    usageCount: 0,
    perCustomerLimit: 0,
    customerScope: "ALL" as const,
    excludesSaleItems: false,
    individualUse: null,
    combination: {
      discountClasses: ["PRODUCT" as const],
      shopifyPlus: null,
      combinesWith: {
        orderDiscounts: true,
        productDiscounts: true,
        shippingDiscounts: true,
      },
      discountTags: [],
      allowedSameLineProductTags: [],
    },
    unrepresentedConditions: [],
  },
};

function context() {
  return InitialOutreachAgentContextSchema.parse({
    shopId: "shop-1",
    checkoutRecoveryId: "recovery-1",
    outreachAttemptId: "attempt-1",
    checkoutUrl: "https://shop.example/checkout",
    environment: "TEST",
    platform: "SHOPIFY",
    mode: "AI_BEST_APPLICABLE",
    authorisedDiscountIds: [],
    basket: {
      currency: "GBP",
      subtotalMinor: null,
      totalMinor: null,
      fingerprint: "a".repeat(64),
      generation: 4,
      items: [
        {
          lineKey: "line-0001",
          productId: "gid://shopify/Product/1",
          variantId: "gid://shopify/ProductVariant/2",
          categoryIds: ["category-1"],
          collectionIds: null,
          isSaleItem: false,
          title: "Boots",
          category: "Shoes",
          quantity: 1,
          lineTotalMinor: null,
        },
      ],
    },
    priceReconciliation: {
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      generation: 4,
      basketFingerprint: "a".repeat(64),
      evaluatedAt: "2026-10-31T12:00:00.000Z",
      lines: [
        {
          lineKey: "line-0001",
          productId: "gid://shopify/Product/1",
          variantId: "gid://shopify/ProductVariant/2",
          quantity: 1,
          checkoutUnitPrice: null,
          checkoutCurrency: null,
          catalogueUnitPrice: null,
          catalogueCurrency: null,
          catalogueObservedAt: null,
          catalogueComparison: "INCOMPARABLE",
          checkoutPriceChange: "UNVERIFIABLE",
          reasonCodes: [],
        },
      ],
      reasonCodes: ["PRODUCT_PRICE_UNOBSERVED"],
      currentMerchandiseSubtotal: null,
      completeness: "PARTIAL",
    },
    platformInstructions: "Use source data only.",
    merchantInstructions: null,
    platformInstructionRevisionId: "platform-revision-1",
    merchantInstructionRevisionId: null,
  });
}

const tools: OutreachMcpToolDescriptor[] = [
  {
    name: "commerce_get_discount_options",
    description: "List discounts",
    inputSchema: { type: "object" },
  },
  {
    name: "commerce_get_discount_details",
    description: "Read discount",
    inputSchema: { type: "object" },
  },
  {
    name: "commerce_search_products",
    description: "Search products",
    inputSchema: { type: "object" },
  },
  {
    name: "commerce_get_product",
    description: "Read product",
    inputSchema: { type: "object" },
  },
];

function success(data: unknown): CommerceToolResult {
  return {
    contractVersion: "commerce.v1",
    status: "OK",
    data,
    renderedText: "Source result.",
  };
}

type ModelCall = { name: string; arguments: Record<string, unknown> };
const alternativeProduct = {
  productId: "gid://shopify/Product/3",
  variantId: "gid://shopify/ProductVariant/4",
  title: "Matching scarf",
  url: "https://shop.example/products/scarf",
  available: true,
  unitPrice: null,
  currency: null,
  productType: "Accessories",
  vendor: "Shop",
  categories: ["Accessories"],
  categoryIds: ["category-2"],
  collectionIds: [],
  imageUrl: null,
  saleEvidence: null,
  observedAt: "2026-10-31T12:00:00.000Z",
};

function fixture(
  choices: Array<ModelCall | ModelCall[]>,
  options: {
    alternative?: boolean;
    detailOverride?: unknown;
    offerOverride?: Record<string, unknown>;
    evaluatedAt?: Date;
    invokeError?: Error;
    emptyStepFinishReason?: "length" | "stop";
    toolError?: { name: string; error: Error };
    maxMcpCalls?: number;
    platform?: "SHOPIFY" | "WOOCOMMERCE";
    mode?: "NONE";
    productCurrency?: string | null;
    productUnitPrice?: string | null;
    incompleteDiscountOptions?: boolean;
    availableTools?: OutreachMcpToolDescriptor[];
    genericData?: Record<string, unknown>;
    behaviourPrompt?: string;
    onVerbose?: (
      event: string,
      details: Readonly<Record<string, unknown>>,
      payload: unknown,
    ) => void;
  } = {},
) {
  const trustedContext = context();
  if (options.mode) trustedContext.mode = options.mode;
  if (options.platform === "WOOCOMMERCE") {
    trustedContext.platform = "WOOCOMMERCE";
    trustedContext.basket.items[0]!.productId = "1";
    trustedContext.basket.items[0]!.variantId = "2";
    trustedContext.priceReconciliation = null;
  }
  const selector = {
    connect: vi.fn(async () => undefined),
    tools: vi.fn(async () => options.availableTools ?? tools),
    profile: vi.fn(() => ({
      behaviourPrompt: options.behaviourPrompt ?? "Trusted profile behavior.",
    })),
    call: vi.fn(async (name: string, _arguments: unknown) => {
      if (options.toolError?.name === name) throw options.toolError.error;
      if (name === "commerce_get_discount_options")
        return success({
          mode: "AI_BEST_APPLICABLE",
          offers: [{ ...offer, ...options.offerOverride }],
          cursor: null,
          truncated: options.incompleteDiscountOptions ?? false,
        });
      if (name === "commerce_get_discount_details")
        return success({
          details:
            options.detailOverride ??
            (options.alternative
              ? {
                  ...details,
                  facts: {
                    ...details.facts,
                    targeting: {
                      ...details.facts.targeting,
                      includedProductIds: ["gid://shopify/Product/3"],
                    },
                  },
                }
              : details),
        });
      if (name === "commerce_search_products")
        return success({
          products: [alternativeProduct],
          cursor: null,
          truncated: false,
        });
      if (name === "commerce_get_product")
        return success({
          product: {
            ...alternativeProduct,
            productId: trustedContext.basket.items[0]!.productId,
            variantId: trustedContext.basket.items[0]!.variantId,
            unitPrice: options.productUnitPrice === undefined
              ? "12.00"
              : options.productUnitPrice,
            currency:
              options.productCurrency === undefined
                ? "GBP"
                : options.productCurrency,
          },
          ...(options.genericData ?? {}),
        });
      if (options.genericData) return success(options.genericData);
      throw new Error("unexpected tool");
    }),
    close: vi.fn(async () => undefined),
  };
  const requests: ModelRequest[] = [];
  const diagnostics = vi.fn();
  let step = 0;
  const modelInvoker: CommerceModelInvoker = {
    async invoke(request) {
      requests.push(request);
      if (options.invokeError) throw options.invokeError;
      const chosen = choices[step++];
      return {
        calls: chosen ? (Array.isArray(chosen) ? chosen : [chosen]) : [],
        outputTokens: 10,
        ...(!chosen && options.emptyStepFinishReason
          ? {
              text: "Let me check the discount details.",
              providerSummary: {
                finishReason: options.emptyStepFinishReason,
                hasVisibleText: true,
                hasReasoningBlocks: false,
                contentKind: "plain_text" as const,
              },
            }
          : {}),
      };
    },
  };
  const graph = createInitialOutreachOfferGraph({
    context: trustedContext,
    ...(options.maxMcpCalls !== undefined
      ? { maxMcpCalls: options.maxMcpCalls }
      : {}),
    selector: selector as never,
    modelInvoker,
    onDiagnostic: diagnostics,
    ...(options.onVerbose ? { onVerbose: options.onVerbose } : {}),
    signal: new AbortController().signal,
    startedAt: (
      options.evaluatedAt ?? new Date("2026-10-31T12:00:00.000Z")
    ).getTime(),
    now: () => options.evaluatedAt ?? new Date("2026-10-31T12:00:00.000Z"),
  });
  return { graph, selector, requests, diagnostics };
}

describe("InitialOutreachOffer shared evaluator facade", () => {
  it.each(["SHOPIFY", "WOOCOMMERCE"] as const)(
    "allows the saved-basket fallback when the only %s item has no live price",
    async (platform) => {
      const { graph, requests, selector } = fixture([], {
        platform,
        productUnitPrice: null,
      });
      expect((await graph.invoke()).finalDecision).toMatchObject({
        kind: "FAILURE",
        reasonCode: "OUTREACH_EVALUATION_PRICE_UNAVAILABLE",
        optionalEnrichmentFailure: "PRICE_UNVERIFIABLE",
      });
      expect(requests).toHaveLength(0);
      expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
        "commerce_get_product",
      ]);
    },
  );

  it.each([null, "EUR"])(
    "uses the WooCommerce product amount with source currency %s",
    async (productCurrency) => {
      const { graph } = fixture([], {
        mode: "NONE",
        platform: "WOOCOMMERCE",
        productCurrency,
      });
      const result = await graph.invoke();
      expect(result.finalDecision).toMatchObject({
        evaluation: {
          kind: "ready",
          currentMerchandiseSubtotal: {
            amountDecimal: "12.00",
            currency: "GBP",
          },
        },
      });
    },
  );

  it("records the discount result and empty model call array before evaluator validation", async () => {
    const events: Array<{ event: string; payload: unknown }> = [];
    const { graph } = fixture(
      [
        {
          name: "commerce_get_discount_options",
          arguments: { limit: 10, cursor: null },
        },
      ],
      {
        onVerbose: (event, _details, payload) => {
          events.push({ event, payload: structuredClone(payload) });
        },
      },
    );
    const result = await graph.invoke();
    expect(result.finalDecision.kind).toBe("FAILURE");
    expect(
      events.some(
        (entry) =>
          entry.event === "tool.response" &&
          JSON.stringify(entry.payload).includes("SAVE10"),
      ),
    ).toBe(true);
    expect(
      events.filter((entry) => entry.event === "model.request")[1]?.payload,
    ).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ tool: "commerce_get_discount_options" }),
      ]),
    });
    expect(
      events.filter((entry) => entry.event === "model.response")[1]?.payload,
    ).toMatchObject({ calls: [] });
  });

  it("does not change the evaluation outcome if the verbose sink throws", async () => {
    const choices = [
      {
        name: "commerce_get_discount_options",
        arguments: { limit: 10, cursor: null },
      },
    ];
    const baseline = await fixture(choices).graph.invoke();
    const observed = await fixture(choices, {
      onVerbose: () => {
        throw new Error("diagnostic sink unavailable");
      },
    }).graph.invoke();
    expect(observed).toEqual(baseline);
  });
  it.each(["SHOPIFY", "WOOCOMMERCE"] as const)(
    "uses verified neutral product evidence after typed model failure on %s",
    async (platform) => {
      const failure = new CommerceModelInvocationFailure({
        stage: "model.invoke",
        reasonCode: "MODEL_INVOCATION_FAILED",
      });
      const { graph, selector, requests } = fixture([], {
        invokeError: failure,
        platform,
      });
      const { finalDecision } = await graph.invoke();
      expect(finalDecision).toMatchObject({
        kind: "NO_VERIFIED_OFFER",
        reason: OPTIONAL_ENRICHMENT_FALLBACK,
        discoveryIncomplete: false,
        evaluation: {
          kind: "ready",
          offerDecision: { kind: "NO_VERIFIED_OFFER" },
          lines: [
            {
              productId:
                platform === "SHOPIFY" ? "gid://shopify/Product/1" : "1",
            },
          ],
        },
      });
      expect(requests).toHaveLength(1);
      expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
        "commerce_get_product",
        "commerce_get_product",
        "commerce_get_product",
      ]);
    },
  );

  it("degrades a temporary discount read failure without inventing an offer", async () => {
    const { graph, selector } = fixture(
      [
        {
          name: "commerce_get_discount_options",
          arguments: { limit: 10, cursor: null },
        },
      ],
      {
        toolError: {
          name: "commerce_get_discount_options",
          error: Object.assign(new Error("discount endpoint unavailable"), {
            code: "UNAVAILABLE",
          }),
        },
      },
    );
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "NO_VERIFIED_OFFER",
      reason: OPTIONAL_ENRICHMENT_FALLBACK,
      evaluation: { kind: "ready" },
    });
    expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
      "commerce_get_product",
      "commerce_get_discount_options",
      "commerce_get_product",
      "commerce_get_product",
    ]);
  });

  it("uses verified no-offer evidence when the model requests discount details with empty arguments", async () => {
    const { graph, selector, requests } = fixture(
      [
        {
          name: "commerce_get_discount_options",
          arguments: { limit: 20, cursor: null },
        },
        { name: "commerce_get_discount_details", arguments: {} },
      ],
      { incompleteDiscountOptions: true },
    );

    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "NO_VERIFIED_OFFER",
      reason: OPTIONAL_ENRICHMENT_FALLBACK,
      evaluation: {
        kind: "ready",
        offerDecision: { kind: "NO_VERIFIED_OFFER" },
      },
    });
    expect(requests[1]?.instructions.join("\n")).toContain(
      "copy the exact offerId field",
    );
    expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
      "commerce_get_product",
      "commerce_get_discount_options",
      "commerce_get_product",
    ]);
  });

  it("uses already revalidated products when a neutral choice follows incomplete discount discovery", async () => {
    const { graph, selector } = fixture(
      [
        {
          name: "commerce_get_discount_options",
          arguments: { limit: 10, cursor: null },
        },
        {
          name: "submitInitialOutreachOffer",
          arguments: { kind: "NO_VERIFIED_OFFER" },
        },
      ],
      { incompleteDiscountOptions: true },
    );
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "NO_VERIFIED_OFFER",
      reason: OPTIONAL_ENRICHMENT_FALLBACK,
      evaluation: { kind: "ready" },
    });
    expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
      "commerce_get_product",
      "commerce_get_discount_options",
      "commerce_get_product",
    ]);
  });

  it.each(["length", "stop"] as const)(
    "handles an empty offer tool response with finish reason %s",
    async (finishReason) => {
      const { graph, selector, requests } = fixture(
        [
          {
            name: "commerce_get_discount_options",
            arguments: { limit: 20, cursor: null },
          },
        ],
        { emptyStepFinishReason: finishReason },
      );
      const { finalDecision } = await graph.invoke();
      const toolsCalled = selector.call.mock.calls.map(([name]) => name);
      expect(requests).toHaveLength(2);
      if (finishReason === "length") {
        expect(finalDecision).toMatchObject({
          kind: "NO_VERIFIED_OFFER",
          reason: OPTIONAL_ENRICHMENT_FALLBACK,
          evaluation: {
            kind: "ready",
            offerDecision: { kind: "NO_VERIFIED_OFFER" },
          },
        });
        expect(toolsCalled).toEqual([
          "commerce_get_product",
          "commerce_get_discount_options",
          "commerce_get_product",
          "commerce_get_product",
        ]);
      } else {
        expect(finalDecision).toMatchObject({
          kind: "FAILURE",
          reasonCode: "OUTREACH_EVALUATION_INVALID_RESULT",
        });
        expect(toolsCalled).toEqual([
          "commerce_get_product",
          "commerce_get_discount_options",
        ]);
      }
    },
  );

  it("preserves an explicitly non-retryable discount failure", async () => {
    const { graph, selector } = fixture(
      [
        {
          name: "commerce_get_discount_options",
          arguments: { limit: 10, cursor: null },
        },
      ],
      {
        toolError: {
          name: "commerce_get_discount_options",
          error: Object.assign(new Error("discount read not retryable"), {
            code: "UNAVAILABLE",
            retryable: false,
          }),
        },
      },
    );
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      reasonCode: "OUTREACH_EVALUATION_PROVIDER_UNAVAILABLE_NON_RETRYABLE",
      retryable: false,
    });
    expect(selector.call).toHaveBeenCalledTimes(2);
  });

  it("does not restart evaluation when the original shared call budget cannot cover both product reads", async () => {
    const { graph, selector } = fixture([], {
      invokeError: new CommerceModelInvocationFailure({
        stage: "model.invoke",
        reasonCode: "MODEL_INVOCATION_FAILED",
      }),
      maxMcpCalls: 3,
    });
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "OUTREACH_EVALUATION_PROVIDER_UNAVAILABLE",
      retryable: true,
    });
    expect(selector.call).toHaveBeenCalledTimes(1);
  });

  it("identifies a denied MCP connection as an optional catalogue failure", async () => {
    const { graph, selector } = fixture([]);
    selector.connect.mockRejectedValueOnce(
      Object.assign(new Error("MCP connection denied"), { code: "DENIED" }),
    );

    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      code: "DENIED",
      optionalEnrichmentFailure: "MCP_UNAVAILABLE",
    });
    expect(selector.call).not.toHaveBeenCalled();
  });

  it("permits the no-offer fallback for an invalid MCP product response", async () => {
    const { graph, selector } = fixture([]);
    selector.call.mockRejectedValueOnce(
      Object.assign(new Error("Invalid MCP product result"), {
        code: "INVALID_RESULT",
        retryable: false,
      }),
    );

    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      code: "INVALID_RESULT",
      optionalEnrichmentFailure: "MCP_UNAVAILABLE",
    });
    expect(selector.call).toHaveBeenCalledOnce();
  });

  it.each(["UNAVAILABLE", "DENIED", "BUDGET_EXHAUSTED"])(
    "does not create neutral evidence when exact product access returns %s",
    async (code) => {
      const { graph, selector, requests } = fixture([], {
        toolError: {
          name: "commerce_get_product",
          error: Object.assign(new Error("product read failed"), { code }),
        },
      });
      if (code === "DENIED") {
        selector.call.mockResolvedValueOnce({
          contractVersion: "commerce.v1",
          status: "ERROR",
          code: "DENIED",
          retryable: false,
        });
      }
      const result = (await graph.invoke()).finalDecision;
      expect(result).toMatchObject({
        kind: "FAILURE",
        code,
        retryable: code !== "DENIED",
      });
      if (code === "DENIED")
        expect(result).toHaveProperty(
          "optionalEnrichmentFailure",
          "MCP_UNAVAILABLE",
        );
      expect(result).not.toHaveProperty("evaluation");
      expect(selector.call).toHaveBeenCalledTimes(1);
      expect(requests).toHaveLength(0);
    },
  );
  it("performs exact product/options/details and final revalidation before an identifier-only checkout choice", async () => {
    const { graph, selector, requests } = fixture([
      {
        name: "commerce_get_discount_options",
        arguments: { limit: 10, cursor: null },
      },
      {
        name: "commerce_get_discount_details",
        arguments: { offerId: "offer-1" },
      },
      {
        name: "submitInitialOutreachOffer",
        arguments: { kind: "CHECKOUT_DISCOUNT", offerIds: ["offer-1"] },
      },
    ]);
    const state = await graph.invoke();
    expect(state.finalDecision).toMatchObject({
      kind: "CHECKOUT_DISCOUNT",
      offerSet: {
        offers: [
          {
            offerId: "offer-1",
            providerDiscountId: "provider-discount-1",
            code: "SAVE10",
          },
        ],
      },
      members: [
        {
          eligibility: {
            verdict: "SUPPORTED",
            eligibleLineKeys: ["line-0001"],
          },
        },
      ],
      generation: 4,
      fingerprint: "a".repeat(64),
    });
    expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
      "commerce_get_product",
      "commerce_get_discount_options",
      "commerce_get_discount_details",
      "commerce_get_product",
      "commerce_get_discount_details",
    ]);
    expect(requests).toHaveLength(3);
    expect(
      requests[2]!.tools.find((t) => t.name === "submitInitialOutreachOffer")!
        .inputSchema,
    ).not.toHaveProperty("code");
  });
  it("rejects model-authored URL/product provenance instead of falling back to an alternative", async () => {
    const { graph } = fixture([
      {
        name: "commerce_get_discount_options",
        arguments: { limit: 10, cursor: null },
      },
      {
        name: "commerce_get_discount_details",
        arguments: { offerId: "offer-1" },
      },
      {
        name: "submitInitialOutreachOffer",
        arguments: {
          kind: "ALTERNATIVE_PRODUCT_PROMOTION",
          offerId: "offer-1",
          productId: "invented",
          variantId: null,
          url: "https://attacker.example/claim",
        },
      },
    ]);
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      reasonCode: "OUTREACH_EVALUATION_OUTSIDE_CHECKOUT",
    });
  });
  it("logs invalid offer inputs and prepares no discount after applying first-page defaults", async () => {
    const { graph, selector, diagnostics } = fixture([
      {
        name: "commerce_get_discount_options",
        arguments: { limit: 100, cursor: "unexpected-cursor" },
      },
      {
        name: "commerce_get_discount_details",
        arguments: { offerId: "offer-1" },
      },
      {
        name: "submitInitialOutreachOffer",
        arguments: {
          kind: "CHECKOUT_DISCOUNT",
          offerIds: ["offer-1"],
          code: "INVENTED",
          providerDiscountId: "invented-provider-id",
        },
      },
    ]);
    const result = (await graph.invoke()).finalDecision;
    expect(result).toMatchObject({
      kind: "NO_VERIFIED_OFFER",
      reason: OPTIONAL_ENRICHMENT_FALLBACK,
      evaluation: { kind: "ready" },
    });
    expect(selector.call.mock.calls[1]?.[1]).toEqual({ limit: 20, cursor: null });
    expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "commerce_get_discount_options",
      offerRequest: expect.objectContaining({
        action: "USE_FIRST_PAGE_DEFAULTS",
        reason: "INVALID_ARGUMENTS",
        issues: [{ field: "limit", code: "too_big" }],
      }),
    }), undefined);
    expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({
      toolName: "submitInitialOutreachOffer",
      offerRequest: expect.objectContaining({
        action: "PREPARE_NO_OFFER",
        reason: "INVALID_ARGUMENTS",
        omittedVerifiedOfferIds: ["offer-1"],
        requestedArguments: expect.objectContaining({ code: "INVENTED" }),
      }),
    }), undefined);
    expect(JSON.stringify(result)).not.toMatch(/INVENTED|invented-provider-id/);
  });
  it("rejects discount details that do not match the observed option identity", async () => {
    const { graph, selector } = fixture(
      [
        {
          name: "commerce_get_discount_options",
          arguments: { limit: 10, cursor: null },
        },
        {
          name: "commerce_get_discount_details",
          arguments: { offerId: "offer-1" },
        },
      ],
      {
        detailOverride: {
          ...details,
          offer: { ...offer, offerId: "different-shop-offer" },
        },
      },
    );
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      reasonCode: "OUTREACH_EVALUATION_IDENTITY_MISMATCH",
    });
    expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
      "commerce_get_product",
      "commerce_get_discount_options",
      "commerce_get_discount_details",
    ]);
  });
  it("revalidates the basket and prepares no discount if a model submits before reading options", async () => {
    const { graph, selector } = fixture([
      {
        name: "submitInitialOutreachOffer",
        arguments: { kind: "NO_VERIFIED_OFFER" },
      },
    ]);
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "NO_VERIFIED_OFFER",
      reason: OPTIONAL_ENRICHMENT_FALLBACK,
      evaluation: { kind: "ready" },
    });
    expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
      "commerce_get_product",
      "commerce_get_product",
    ]);
  });
  it("refuses product search and never selects a noncheckout product", async () => {
    const { graph, selector } = fixture(
      [
        {
          name: "commerce_get_discount_options",
          arguments: { limit: 10, cursor: null },
        },
        {
          name: "commerce_get_discount_details",
          arguments: { offerId: "offer-1" },
        },
        {
          name: "commerce_search_products",
          arguments: { query: "matching accessory" },
        },
      ],
      { alternative: true },
    );
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      reasonCode: "OUTREACH_EVALUATION_OUTSIDE_CHECKOUT",
    });
    expect(selector.call.mock.calls.map(([name]) => name)).not.toContain(
      "commerce_search_products",
    );
  });
  it.each([
    ["expired", { endsAt: "2026-10-31T11:59:59.999Z" }, "ACTIVE", null],
    [
      "not-yet-started",
      { startsAt: "2026-10-31T12:00:00.001Z" },
      "ACTIVE",
      null,
    ],
    ["disabled", {}, "DISABLED", null],
    ["unavailable", {}, "ACTIVE", "2026-10-31T11:00:00.000Z"],
  ] as const)(
    "does not authorize a checkout or alternative promotion for a %s offer",
    async (_label, dateOverrides, providerStatus, unavailableAt) => {
      const changed = { ...offer, ...dateOverrides };
      const { graph } = fixture(
        [
          {
            name: "commerce_get_discount_options",
            arguments: { limit: 10, cursor: null },
          },
          {
            name: "commerce_get_discount_details",
            arguments: { offerId: "offer-1" },
          },
          {
            name: "submitInitialOutreachOffer",
            arguments: { kind: "CHECKOUT_DISCOUNT", offerIds: ["offer-1"] },
          },
        ],
        {
          offerOverride: changed,
          detailOverride: {
            ...details,
            offer: changed,
            facts: { ...details.facts, providerStatus, unavailableAt },
          },
        },
      );
      expect((await graph.invoke()).finalDecision).toMatchObject({
        kind: "NO_VERIFIED_OFFER",
      });
    },
  );
  it("blocks product search even after details support checkout, with no unsafe fallback", async () => {
    const { graph, selector } = fixture([
      {
        name: "commerce_get_discount_options",
        arguments: { limit: 10, cursor: null },
      },
      [
        {
          name: "commerce_get_discount_details",
          arguments: { offerId: "offer-1" },
        },
        {
          name: "commerce_search_products",
          arguments: { query: "another product" },
        },
      ],
    ]);
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      reasonCode: "OUTREACH_EVALUATION_OUTSIDE_CHECKOUT",
    });
    expect(selector.call.mock.calls.map(([name]) => name)).toEqual([
      "commerce_get_product",
      "commerce_get_discount_options",
      "commerce_get_discount_details",
    ]);
  });
});

describe("checkout-only ports reject unrelated generic outreach reads", () => {
  const fifth = {
    name: "commerce_read_reference",
    description: "Reference",
    inputSchema: { type: "object" },
  };
  it("refuses a fifth read without granting offer/product authority", async () => {
    const { graph, selector, requests } = fixture(
      [{ name: fifth.name, arguments: {} }],
      {
        availableTools: [fifth],
        genericData: {
          offerId: "forged",
          savings: "100",
          url: "https://forged.example",
        },
      },
    );
    const result = (await graph.invoke()).finalDecision;
    expect(result).toMatchObject({ kind: "FAILURE", code: "DENIED" });
    expect(result).not.toHaveProperty("optionalEnrichmentFailure");
    expect(result).not.toHaveProperty("evaluation");
    expect(selector.call).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });
  it("cannot manufacture a checkout offer from generic fields", async () => {
    const { graph, selector } = fixture([{ name: fifth.name, arguments: {} }], {
      availableTools: [fifth],
      genericData: { offers: [offer], details },
    });
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      code: "DENIED",
    });
    expect(selector.call).not.toHaveBeenCalled();
  });
  it("does not invent removed discount tools to authorize a no-offer result", async () => {
    const { graph, selector } = fixture(
      [
        {
          name: "submitInitialOutreachOffer",
          arguments: { kind: "NO_VERIFIED_OFFER" },
        },
      ],
      { availableTools: [fifth] },
    );
    expect((await graph.invoke()).finalDecision).toMatchObject({
      kind: "FAILURE",
      code: "DENIED",
    });
    expect(selector.call).not.toHaveBeenCalled();
  });
  it("keeps the fixed result budget and rejects oversized source data", async () => {
    const { graph } = fixture([], {
      genericData: { text: "x".repeat(33 * 1024) },
    });
    const result = (await graph.invoke()).finalDecision;
    expect(result).toMatchObject({
      kind: "FAILURE",
      reasonCode: "OUTREACH_EVALUATION_RESULT_TOO_LARGE",
    });
    expect(result).not.toHaveProperty("evaluation");
  });
});

it("retains pinned published behavior below host safety while using checkout-only ports", async () => {
  const { graph, requests } = fixture(
    [
      {
        name: "commerce_get_discount_options",
        arguments: { limit: 10, cursor: null },
      },
      {
        name: "submitInitialOutreachOffer",
        arguments: { kind: "NO_VERIFIED_OFFER" },
      },
    ],
    { behaviourPrompt: "Ask about delivery preferences." },
  );
  expect((await graph.invoke()).finalDecision.kind).toBe("CHECKOUT_DISCOUNT");
  const instructions = requests[0]!.instructions.join("\n");
  expect(instructions).toContain("Use source data only.");
  expect(instructions.indexOf("Consent, authorization")).toBeLessThan(
    instructions.indexOf("Ask about delivery preferences."),
  );
  expect(requests[0]!.tools.map((t) => t.name)).not.toContain(
    "commerce_search_products",
  );
});
