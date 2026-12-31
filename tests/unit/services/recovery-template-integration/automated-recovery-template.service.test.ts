import { observedContentHash } from "../../../../src/services/meta-template-management/contracts.js";
import { readyEvaluation } from "../../fixtures/initial-outreach-evaluation.js";
import { exactProduct, ok, outreachContext } from "../../fixtures/outreach-context.js";
import type { CommerceDiscountDetails } from "@modainteract/moda-interact-shared/commerce";
import { InitialOutreachEvaluationResultSchema } from "@modainteract/moda-interact-shared/commerce/outreach";
import { createHash } from "node:crypto";
import type { OutreachAttemptIdentity } from "../../../../src/domain/recovery-outreach-identity.js";
import { retryOutreachAttemptId } from "../../../../src/domain/recovery-outreach-identity.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLogger,
  type LogRecord,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import {
  AutomatedRecoveryTemplateService,
  previousPromise,
} from "../../../../src/services/recovery-template-integration/automated-recovery-template.service.js";
import { prepareAutomatedTemplateInput } from "../../../../src/services/conversation-moderation/automated-template-input.js";
import { fingerprintRecoveryPricingBasket } from "../../../../src/services/recovery-pricing/price-comparison.js";
import { RecoveryTemplatePreparer } from "../../../../src/services/recovery-template-preparation/recovery-template-preparer.service.js";
import { templateSendFields } from "../../../../src/services/recovery-template-integration/prepared-template-send.js";
import { CheckoutRecoveryLifetimePolicyUnavailableError } from "../../../../src/services/recovery-lifetime/checkout-recovery-lifetime.js";
import { CommerceHostError } from "../../../../src/commerce/mcp-client.js";
import { LiveBudgetPolicyError } from "../../../../src/commerce/live-budget.js";
import { hostDiagnostic } from "../../../../src/commerce/host-diagnostics.js";
import {
  InitialOfferEnrichmentError,
  InitialOutreachOfferSelectionService,
} from "../../../../src/services/recovery-offers/initial-outreach-offer-selection.service.js";
import { CurrentOutreachOfferRevalidationService } from "../../../../src/services/recovery-offers/current-outreach-offer-revalidation.service.js";
import { InitialOutreachAgentContextSchema } from "../../../../src/agents/initial-outreach-offer.types.js";
import { runInitialOutreachOfferAgent } from "../../../../src/agents/initial-outreach-offer.agent.js";
import { InitialNoOfferFallbackService } from "../../../../src/services/recovery-template-integration/initial-no-offer-fallback.service.js";
import { outboundWhatsAppAdmissionService } from "../../../../src/services/outbound-whatsapp-admission.service.js";
import type {
  AssignedVariantRow,
  RecoveryTemplateRepository,
} from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";
import type { PreparedRecoveryTemplate } from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";

const now = new Date("2026-10-26T09:00:00.000Z");
const hash = "a".repeat(64);
const basePrepared: PreparedRecoveryTemplate = {
  outcome: "prepared",
  shopId: "shop-1",
  senderWabaId: "waba-1",
  purpose: "INITIAL_NO_OFFER",
  canonicalLanguageTag: "en-GB",
  selectionSource: "merchant-fallback",
  variantId: "variant-1",
  registrationId: "registration-1",
  definitionId: "definition-1",
  providerTemplateId: "meta-1",
  providerTemplateName: "moda_template",
  providerLanguageCode: "en_GB",
  submittedContentHash: hash,
  bindingFingerprint: hash,
  initialCheckoutItemsBodyPosition: 1,
  template: {
    name: "moda_template",
    language: { code: "en_GB" },
    components: [
      {
        type: "body",
        parameters: [{ type: "text", text: "2 × Shoes (Blue)" }],
      },
    ],
  },
};
const policy = {
  recoveryOfferMode: "NONE" as const,
  authorisedDiscountIds: [],
  fixedDiscountId: null,
  offerSnapshot: null,
};
const initialAttempt: OutreachAttemptIdentity = {
  id: "attempt-1",
  checkoutRecoveryId: "recovery-1",
  sequence: 1,
  trigger: "INITIAL",
  recipient: "15551234567",
  initiatedBy: null,
  status: "WAITING_FOR_RESPONSE",
  sentAt: now,
  customerRespondedAt: null,
  outboundMessageId: "message-1",
  outboundMessage: {
    id: "message-1",
    conversationId: "conversation-1",
    direction: "OUTBOUND",
    senderType: "AUTOMATION",
    status: "SENT",
    providerMessageId: "wamid-1",
    sentAt: now,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
  },
  deliveryRetryIntent: null,
};
const recovered = {
  id: "recovery-1",
  shopId: "shop-1",
  checkoutUrl: "https://shop.test/checkouts/abc",
  generation: 1,
  currency: "GBP",
  lineItems: [{ title: "Shoes", variantTitle: "Blue", quantity: 2 }],
  updatedAt: new Date("2026-10-26T08:59:00Z"),
  status: "DETECTED",
  lastExternalActivityAt: new Date(now.getTime() - 60_000),
  expiredAt: null,
  customer: { firstName: "Alice" },
  shop: {
    id: "shop-1",
    domain: "shop.test",
    status: "ACTIVE",
    defaultLanguageTag: "en-GB",
  },
  conversation: { id: "conversation-1" },
  outreachAttempts: [initialAttempt],
};
const storedPromise = (promise: unknown) =>
  JSON.stringify({
    contract: "moda.whatsapp.automated-template-parameters.v1",
    recoveryPromise: promise,
  });
function fixture(
  recovery = recovered,
  log = { warn: vi.fn(), error: vi.fn() },
) {
  const offers = {
    resolve: vi.fn(async () => ({
      kind: "NO_OFFER" as const,
      reason: "POLICY_NONE" as const,
    })),
  };
  const preparer = { prepare: vi.fn(async () => basePrepared) };
  const database = {
    checkoutRecovery: { findUnique: vi.fn(async () => recovery) },
    backgroundRuntimeConfig: {
      findUnique: vi.fn(async () => ({ checkoutRecoveryLifetimeDays: 21 })),
    },
    conversationMessage: {
      findUnique: vi.fn(async () => ({
        content: storedPromise({ kind: "NO_OFFER" }),
        status: "SENT",
        providerMessageId: "wamid-1",
        senderType: "AUTOMATION",
        direction: "OUTBOUND",
      })),
    },
  };
  const context = {
    shopId: "shop-1",
    checkoutRecoveryId: "recovery-1",
    outreachAttemptId: "attempt-1",
    mode: "NONE",
    authorisedDiscountIds: [],
    priceReconciliation: null,
    basket: {
      generation: recovery.generation,
      fingerprint: fingerprintRecoveryPricingBasket({
        shopId: recovery.shopId,
        checkoutRecoveryId: recovery.id,
        generation: recovery.generation,
        currency: recovery.currency,
        lineItems: recovery.lineItems,
      }),
    },
  };
  const initialOffers = {
    resolve: vi.fn(async () => ({
      result: {
        kind: "NO_VERIFIED_OFFER",
        reason: "POLICY_NONE",
        discoveryIncomplete: false,
      },
      context,
      currentContext: context,
      signal: new AbortController().signal,
    })),
  };
  const initialFallback = {
    prepare: vi.fn(
      async ({
        trigger,
      }: {
        trigger:
          | "MERCHANT_MODE_NONE"
          | "OUTREACH_BUDGET_EXHAUSTED"
          | "NO_VERIFIED_PROMOTION"
          | "AI_UNAVAILABLE"
          | "MCP_UNAVAILABLE"
          | "DISCOUNT_REVALIDATION_UNAVAILABLE"
          | "DISCOUNT_INVALID_OR_INCOMPATIBLE"
          | "PRICE_UNVERIFIABLE"
          | "ALTERNATIVE_PRODUCT_UNVERIFIABLE"
          | "IMAGE_UNAVAILABLE";
      }) => {
        const lifetime = await database.backgroundRuntimeConfig.findUnique({
          where: { id: "default" },
          select: { checkoutRecoveryLifetimeDays: true },
        });
        const prepared = await preparer.prepare({
          shopId: recovery.shopId,
          senderWabaId: "waba-1",
          stage: "INITIAL",
          outreachEvaluation: readyEvaluation(
            recovery.shopId,
            "attempt-1",
            recovery.lineItems,
          ),
          promotionTarget: "CHECKOUT",
          offerPresentation: "NO_OFFER",
          conversationLanguageTag: null,
          merchantLanguageTag: recovery.shop.defaultLanguageTag,
          customerFirstName: recovery.customer.firstName,
          shopName: { shopId: recovery.shopId, value: recovery.shop.domain },
          checkout: {
            shopId: recovery.shopId,
            url: recovery.checkoutUrl,
            lastExternalActivityAt: recovery.lastExternalActivityAt,
            checkoutRecoveryLifetimeDays:
              lifetime?.checkoutRecoveryLifetimeDays ?? 21,
            expiresAt: recovery.expiredAt,
            approvedHosts: ["shop.test"],
          },
          checkoutItems: {
            shopId: recovery.shopId,
            lineItems: recovery.lineItems,
          },
        });
        if (prepared.outcome !== "prepared")
          return {
            kind: "BLOCKED" as const,
            reason: "APPROVED_BINDING_UNAVAILABLE" as const,
          };
        return {
          kind: "PREPARED" as const,
          trigger,
          prepared,
          send: templateSendFields(prepared, { kind: "NO_OFFER" }),
        };
      },
    ),
  };
  const setCheckoutDecision = (
    mode: "FIXED" | "AI_BEST_APPLICABLE",
    kind: "CODE" | "AUTOMATIC",
    code: string | null,
    conditional = false,
  ) => {
    const offerId = mode === "FIXED" ? "fixed-discount-1" : "offer-1";
    context.mode = mode;
    context.authorisedDiscountIds = mode === "FIXED" ? [offerId] : [];
    const offer = {
      offerId,
      providerDiscountId: "provider-offer-1",
      method: kind,
      code,
    };
    const verdict = conditional ? "UNVERIFIABLE" : "SUPPORTED";
    const reasonCodes = conditional ? ["CHECKOUT_VALIDATION_REQUIRED"] : [];
    initialOffers.resolve.mockResolvedValueOnce({
      context,
      currentContext: context,
      signal: new AbortController().signal,
      result: {
        kind: "CHECKOUT_DISCOUNT",
        offerSet: {
          schemaVersion: "moda.outreach.checkout-offers.v1",
          offers: [offer],
        },
        members: [
          {
            ...offer,
            description: "Save £10",
            eligibility: {
              verdict,
              eligibleLineKeys: conditional ? [] : ["line-0001"],
              reasonCodes,
            },
          },
        ],
        group: { verdict, offerIds: [offerId], reasonCodes },
        shopId: "shop-1",
        checkoutRecoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        generation: context.basket.generation,
        fingerprint: context.basket.fingerprint,
        priceReconciliation: null,
        discoveryIncomplete: false,
      },
    } as never);
  };
  // Only structurally valid explicit successful fixtures carry evaluation;
  // malformed discounts and error/alternative results never acquire new proof.
  const evaluatedInitialOffers = {
    resolve: async (request: never) => {
      const selected = (await initialOffers.resolve(request)) as any;
      if (
        selected.result.kind === "FAILURE" ||
        selected.result.kind === "ALTERNATIVE_PRODUCT_PROMOTION" ||
        selected.result.evaluation
      )
        return selected;
      const evaluation = readyEvaluation(
        recovery.shopId,
        "attempt-1",
        recovery.lineItems.map((line) => ({
          ...line,
          selectedOptions: line.variantTitle
            ? [{ name: "Colour", value: line.variantTitle }]
            : [],
        })),
      );
      if (selected.result.kind === "CHECKOUT_DISCOUNT") {
        const candidate = InitialOutreachEvaluationResultSchema.safeParse({
          ...evaluation,
          offerDecision: {
            kind: "CHECKOUT_DISCOUNT",
            offerSet: selected.result.offerSet,
            members: selected.result.members.map((member: any) => ({
              ...member,
              eligibility: { ...member.eligibility, offerId: member.offerId },
            })),
            group: selected.result.group,
            discoveryIncomplete: selected.result.discoveryIncomplete,
          },
        });
        if (
          candidate.success &&
          candidate.data.kind === "ready" &&
          candidate.data.offerDecision.kind === "CHECKOUT_DISCOUNT"
        )
          return {
            ...selected,
            result: {
              ...selected.result,
              members: candidate.data.offerDecision.members,
              evaluation: candidate.data,
            },
          };
        return selected;
      }
      return { ...selected, result: { ...selected.result, evaluation } };
    },
  };
  const implementation = new AutomatedRecoveryTemplateService(
    offers as never,
    preparer as never,
    database as never,
    async () => "waba-1",
    () => now,
    log as never,
    undefined,
    evaluatedInitialOffers as never,
    undefined,
    initialFallback as never,
  );
  const service = {
    prepare: (input: Parameters<typeof implementation.prepare>[0]) =>
      implementation.prepare(
        input.stage === "INITIAL" && !input.outreachAttemptId
          ? { ...input, outreachAttemptId: "attempt-1" }
          : input,
      ),
  };
  return {
    offers,
    preparer,
    database,
    logger: log,
    service,
    initialOffers,
    initialFallback,
    context,
    setCheckoutDecision,
    evaluatedInitialOffers,
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right, "en"))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
    .join(",")}}`;
}

function approvedInitialVariant(
  binding: "offer.code" | "offer.codes" | null,
  image = false,
  includeCheckoutUrl = false,
): AssignedVariantRow {
  const suffix =
    (binding === "offer.code" ? "single" : binding === "offer.codes" ? "plural" : "no_offer") +
    (image ? "_image" : "");
  const providerTemplateName = binding ? `approved_${suffix}_code` : "approved_initial_no_offer";
  const variables = [
    ...(binding ? [binding] : []),
    "shop.name",
    "checkout.itemsSummary",
    ...(includeCheckoutUrl ? ["checkout.url"] : []),
  ];
  const bodyText = binding ? "Use {{1}} from {{2}} with {{3}}" : "{{1}} saved {{2}}";
  const components = [
    ...(image ? [{ type: "HEADER", format: "IMAGE" }] : []),
    {
      type: "BODY",
      text: includeCheckoutUrl ? `${bodyText}. Continue {{${variables.length}}}` : bodyText,
    },
  ];
  const parameterBindings = {
    promotionTarget: "CHECKOUT",
    ...(image ? { schemaVersion: 1, headerMediaRole: "LOGO" } : {}),
    header: [],
    body: variables.map((variable, index) => ({ position: index + 1, variable })),
    buttons: [],
  };
  const contentHash = createHash("sha256")
    .update(
      stableJson({
        schemaVersion: 1,
        family: "META_RECOVERY",
        category: "MARKETING",
        components,
        parameterBindings,
      }),
    )
    .digest("hex");
  const definition = {
    id: `definition-${suffix}`,
    kind: "META_RECOVERY",
    purpose: "INITIAL",
    offerType: binding ? "CODE_OFFER" : "NO_OFFER",
    status: "PUBLISHED",
    category: "MARKETING",
    providerTemplateName,
    publishedAt: now,
    retiredAt: null,
  };
  const locale = {
    id: `locale-${suffix}`,
    languageTag: "en-GB",
    providerLanguageCode: "en_GB",
    status: "REVIEWED",
    contentHash,
    definition,
  };
  const registration = {
    id: `registration-${suffix}`,
    wabaId: "waba-1",
    providerTemplateName,
    providerLanguageCode: "en_GB",
    providerTemplateId: `provider-${suffix}`,
    category: "MARKETING",
    providerStatus: "APPROVED",
    submissionState: "APPROVED",
    failureCode: null,
    driftDetectedAt: null,
    lastObservedContentHash: observedContentHash(
      components as Parameters<typeof observedContentHash>[0],
    ),
    lastObservedCategory: "MARKETING",
    submittedContentHash: contentHash,
    componentsSnapshot: components,
    parameterBindingsSnapshot: parameterBindings,
    locale,
  };
  return {
    id: `variant-${suffix}`,
    shopId: "shop-1",
    providerAccountId: "waba-1",
    purpose: binding ? "INITIAL_CODE_OFFER" : "INITIAL_NO_OFFER",
    languageTag: "en-GB",
    providerLanguageCode: "en_GB",
    providerTemplateName,
    providerTemplateId: `provider-${suffix}`,
    status: "APPROVED",
    enabled: true,
    metaRegistrationId: registration.id,
    metaRegistration: registration,
  } as unknown as AssignedVariantRow;
}

function createRealPreparer(
  variants: readonly AssignedVariantRow[],
  logger: { warn: () => void; error: () => void },
) {
  const repository: RecoveryTemplateRepository = {
    readCatalogue: async ({ purpose }) => ({
      shop: { id: "shop-1", status: "ACTIVE", defaultLanguageTag: "en-GB" },
      variants: variants.filter((variant) => variant.purpose === purpose),
    }),
    readShopBrand: async () => null,
    readShopCategory: async () => null,
  };
  return new RecoveryTemplatePreparer(
    repository,
    async () => "waba-1",
    async () => null,
    [],
    () => now,
    logger,
  );
}

beforeEach(() => vi.clearAllMocks());

describe("ARCH-047 shared automated recovery offer/template coordinator", () => {
  it.each([
    ["SHOPIFY", true],
    ["SHOPIFY", false],
    ["WOOCOMMERCE", true],
    ["WOOCOMMERCE", false],
  ] as const)(
    "prepares the same approved basket reminder as Studio for %s (coupon item verified: %s)",
    async (platform, couponItemVerified) => {
      const savedBasketSummary = "1 × Shirt, 1 × Hat, 1 × Socks and +1";
      const baseContext = outreachContext(platform);
      const items = ["Shirt", "Hat", "Socks", "Shoes"].map((title, index) => ({
        ...baseContext.basket.items[0]!,
        title,
        quantity: 1,
        variantId: null,
        productId: platform === "SHOPIFY" ? `gid://shopify/Product/${index + 1}` : String(index + 1),
        lineKey: `line-000${index + 1}`,
        checkoutUnitPrice: "12.00",
        lineTotalMinor: 1200,
      }));
      const shirt = items[0]!;
      const shoes = items[3]!;
      const pendingAttempt = {
        ...initialAttempt,
        status: "PENDING" as const,
        sentAt: null,
        outboundMessageId: null,
        outboundMessage: null,
        followUpDueAt: null,
      };
      const recovery = {
        ...recovered,
        lineItems: items.map((item) => ({
          ...item,
          price: item.checkoutUnitPrice,
          variantTitle: "Default title",
        })),
        shop: { ...recovered.shop, platform },
        outreachAttempts: [pendingAttempt],
      };
      const f = fixture(recovery);
      const details: CommerceDiscountDetails = {
        offer: {
          offerId: "offer-1", title: "Save ten percent", method: "CODE", code: "SAVE10",
          startsAt: null, endsAt: null, support: "SUPPORTED", reasonCodes: [],
        },
        providerDiscountId: "provider-1",
        facts: {
          provider: platform, completeness: "COMPLETE", observedAt: now.toISOString(),
          providerStatus: "ACTIVE", unavailableAt: null, discountKind: "PERCENTAGE",
          discountValue: "10", discountCurrency: "GBP",
          targeting: {
            kind: "PRODUCTS",
            includedProductIds: [(couponItemVerified ? shirt : shoes).productId],
            includedVariantIds: [], includedCategoryIds: [], includedCollectionIds: [],
            excludedProductIds: [], excludedVariantIds: [], excludedCategoryIds: [], excludedCollectionIds: [],
          },
          minimumSubtotal: null, maximumSubtotal: null, subtotalRequirementCurrency: null,
          minimumQuantity: null, usageLimit: 10, usageCount: 0, perCustomerLimit: 0,
          customerScope: "ALL", excludesSaleItems: false,
          individualUse: platform === "WOOCOMMERCE" ? false : null,
          combination: {
            discountClasses: platform === "SHOPIFY" ? ["PRODUCT"] : null,
            shopifyPlus: null,
            combinesWith: { orderDiscounts: true, productDiscounts: true, shippingDiscounts: true },
            discountTags: [], allowedSameLineProductTags: [],
          },
          unrepresentedConditions: [],
        },
      };
      const authorisedDiscountIds = [details.offer.offerId];
      const context = InitialOutreachAgentContextSchema.parse({
        ...baseContext,
        checkoutUrl: recovered.checkoutUrl,
        mode: "FIXED",
        authorisedDiscountIds,
        basket: { ...baseContext.basket, ...f.context.basket, items, totalMinor: 4800 },
      });
      const selector = {
        connect: async () => {},
        tools: async () => [
          { name: "commerce_get_product" },
          { name: "commerce_get_discount_details" },
        ],
        call: vi.fn(async (name: string, args: { productId?: string; offerId?: string }) => {
          if (name === "commerce_get_discount_details") {
            expect(args.offerId).toBe(details.offer.offerId);
            return ok({ details });
          }
          expect(name).toBe("commerce_get_product");
          const item = items.find(({ productId }) => productId === args.productId);
          if (!item || item === shoes) return ok({ product: null });
          return ok({ product: {
            ...exactProduct(baseContext),
            productId: item.productId,
            variantId: null,
            title: item.title,
            observedAt: now.toISOString(),
          } });
        }),
        close: async () => {},
      };
      const contextBuilder = { build: async () => context };
      const readFence = vi.fn(async () => ({
        kind: "AVAILABLE" as const,
        fence: {
          shopId: context.shopId,
          platform,
          syncGeneration: 1,
          selectedOfferIds: authorisedDiscountIds,
          snapshotDigest: hash,
        },
      }));
      const revalidator = new CurrentOutreachOfferRevalidationService({
        contextBuilder,
        createSelector: () => selector as never,
        readFence,
        clock: () => now,
      });
      const selection = new InitialOutreachOfferSelectionService({
        environment: "TEST",
        logger: { info: vi.fn(), ...f.logger },
        contextBuilder,
        createSelector: () => selector as never,
        agent: (input, deps) => runInitialOutreachOfferAgent(input, { ...deps, now: () => now }),
        revalidator,
      });
      const preparer = createRealPreparer([
        approvedInitialVariant("offer.code", false, true),
        approvedInitialVariant(null, false, true),
      ], f.logger);
      const database = {
        ...f.database,
        recoveryOutreachAttempt: { findFirst: async () => pendingAttempt },
      };
      const resolveSender = async () => "waba-1";
      const fallback = new InitialNoOfferFallbackService(
        database as never, preparer, resolveSender, () => now, f.logger,
      );
      const service = new AutomatedRecoveryTemplateService(
        f.offers as never, preparer, database as never, resolveSender, () => now, f.logger,
        undefined,
        { resolve: (request) => selection.resolve({ ...request, signal: new AbortController().signal }) },
        undefined,
        fallback,
      );
      const inspect = vi.spyOn(outboundWhatsAppAdmissionService, "inspectInitialOutreachAdmission")
        .mockResolvedValue({ kind: "absent" });
      try {
        const result = await service.prepare({
          shopId: "shop-1",
          recoveryId: "recovery-1",
          outreachAttemptId: "attempt-1",
          stage: "INITIAL",
          policy: { ...policy, recoveryOfferMode: "FIXED", authorisedDiscountIds } as never,
          conversationLanguageTag: null,
        });
        expect(result.kind, JSON.stringify({ result, warnings: f.logger.warn.mock.calls })).toBe("prepared");
        const body = [...(couponItemVerified ? ["SAVE10"] : []), "shop.test", savedBasketSummary, recovered.checkoutUrl];
        expect(result).toMatchObject({
          kind: "prepared",
          prepared: {
            purpose: couponItemVerified ? "INITIAL_CODE_OFFER" : "INITIAL_NO_OFFER",
            template: {
              name: couponItemVerified ? "approved_single_code" : "approved_initial_no_offer",
              language: { code: "en_GB" },
              components: [{ type: "body", parameters: body.map((text) => ({ type: "text", text })) }],
            },
          },
          send: {
            bodyParameters: body,
            recoveryPromise: couponItemVerified
              ? { kind: "CHECKOUT_DISCOUNT", offerSet: { offers: [{ offerId: "offer-1", code: "SAVE10" }] } }
              : { kind: "NO_OFFER" },
          },
        });
        expect(readFence).toHaveBeenCalledTimes(couponItemVerified ? 2 : 0);
        expect(inspect).toHaveBeenCalledTimes(couponItemVerified ? 0 : 1);
      } finally {
        inspect.mockRestore();
      }
    },
  );

  it("prefers the Woo checkout first name over an older profile name", async () => {
    const recovery = {
      ...recovered,
      customer: { firstName: "Dario" },
      checkoutContactSnapshot: { firstName: "Henry" },
    };
    const f = fixture(recovery);
    const result = await f.service.prepare({
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      stage: "INITIAL",
      policy: policy as never,
      conversationLanguageTag: null,
      customerFirstName: "Dario",
    });
    expect(result.kind).toBe("prepared");
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ customerFirstName: "Henry" }),
    );
  });

  it("uses the stored Shopify locale for initial recovery outreach", async () => {
    const conversation = {
      id: "conversation-1",
      languageTag: "fr-BE",
      languageSource: "SHOPIFY",
    };
    const f = fixture({ ...recovered, conversation });
    const result = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: policy as never,
      conversationLanguageTag: null,
    });
    expect(result.kind).toBe("prepared");
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationLanguageTag: "fr-BE",
        merchantLanguageTag: "en-GB",
      }),
    );
  });

  it("uses the claimed French recipient ahead of the saved Shopify locale", async () => {
    const f = fixture({
      ...recovered,
      conversation: {
        id: "conversation-1",
        languageTag: "en-US",
        languageSource: "SHOPIFY",
      },
      outreachAttempts: [{ ...initialAttempt, recipient: "33612345678" }],
    });
    await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: policy as never,
      conversationLanguageTag: null,
      outreachAttemptId: initialAttempt.id,
    });
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationLanguageTag: "fr",
        shopperLanguageFallbackTag: "en-US",
        merchantLanguageTag: "en-GB",
        proactiveLanguageFallback: true,
      }),
    );
  });

  it("uses the shop default on sequence one and passes immutable prepared body through unchanged", async () => {
    const f = fixture();
    const result = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: policy as never,
      conversationLanguageTag: "fr-CA",
    });
    expect(result.kind).toBe("prepared");
    if (result.kind !== "prepared") throw new Error("missing preparation");
    expect(result.send).toMatchObject({
      bodyParameters: ["2 × Shoes (Blue)"],
      recoveryPromise: { kind: "NO_OFFER" },
      templateRegistration: { variantId: "variant-1", shopId: "shop-1" },
    });
    expect(f.offers.resolve).not.toHaveBeenCalled();
    expect(f.initialOffers.resolve).toHaveBeenCalledOnce();
    expect(f.initialFallback.prepare).not.toHaveBeenCalled();
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "INITIAL",
        offerPresentation: "NO_OFFER",
        conversationLanguageTag: null,
        merchantLanguageTag: "en-GB",
        senderWabaId: "waba-1",
        customerFirstName: "Alice",
        checkout: expect.objectContaining({
          shopId: "shop-1",
          approvedHosts: ["shop.test"],
          lastExternalActivityAt: recovered.lastExternalActivityAt,
          checkoutRecoveryLifetimeDays: 21,
          expiresAt: null,
        }),
        checkoutItems: { shopId: "shop-1", lineItems: recovered.lineItems },
      }),
    );
    expect(f.database.backgroundRuntimeConfig.findUnique).toHaveBeenCalledWith({
      where: { id: "default" },
      select: { checkoutRecoveryLifetimeDays: true },
    });
  });

  it.each([
    new InitialOfferEnrichmentError(
      "MCP_UNAVAILABLE",
      new CommerceHostError("DENIED", false),
    ),
    new CommerceHostError(
      "UNAVAILABLE",
      false,
      hostDiagnostic("mcp.connection", "MCP_HTTP_SERVICE_UNAVAILABLE", {
        statusCode: 503,
      }),
    ),
    new CommerceHostError(
      "DENIED",
      false,
      hostDiagnostic("mcp.authorization", "MCP_HTTP_FORBIDDEN", {
        statusCode: 403,
      }),
    ),
    new CommerceHostError(
      "CANCELLED",
      false,
      hostDiagnostic("mcp.connection", "HOST_CANCELLED"),
    ),
    new CommerceHostError(
      "INVALID_INPUT",
      false,
      hostDiagnostic("mcp.authorization", "CONTEXT_ASSERTION_INVALID"),
    ),
  ])(
    "prepares an approved no-offer fallback for an MCP failure outside the offer agent",
    async (failure) => {
      const f = fixture();
      f.initialOffers.resolve.mockRejectedValueOnce(failure);

      const result = await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
        outreachAttemptId: "attempt-1",
      });

      expect(result.kind).toBe("prepared");
      if (result.kind !== "prepared") throw new Error("missing preparation");
      expect(result.send.recoveryPromise).toEqual({ kind: "NO_OFFER" });
      expect(f.initialFallback.prepare).toHaveBeenCalledOnce();
      expect(f.initialFallback.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger: "MCP_UNAVAILABLE",
          expectedGeneration: recovered.generation,
          expectedBasketFingerprint: expect.any(String),
        }),
      );
    },
  );

  it.each([
    new Error("unexpected offer-agent failure"),
    new CommerceHostError("DENIED", false),
  ])(
    "does not prepare a fallback for an unclassified or unsafe exception",
    async (original) => {
      const f = fixture();
      f.initialOffers.resolve.mockRejectedValueOnce(original);

      await expect(
        f.service.prepare({
          shopId: "shop-1",
          recoveryId: "recovery-1",
          stage: "INITIAL",
          policy: {
            ...policy,
            recoveryOfferMode: "AI_BEST_APPLICABLE",
          } as never,
          conversationLanguageTag: null,
          outreachAttemptId: "attempt-1",
        }),
      ).rejects.toBe(original);

      expect(f.initialFallback.prepare).not.toHaveBeenCalled();
    },
  );

  it.each(["SHOPIFY", "WOOCOMMERCE"] as const)(
    "passes the exact persisted %s checkout URL to template preparation",
    async (platform) => {
      const checkoutUrl =
        "https://checkout.example/continue?token=A%2FB&keep=%2B";
      const f = fixture({
        ...recovered,
        checkoutUrl,
        shop: { ...recovered.shop, platform },
      });

      const result = await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: policy as never,
        conversationLanguageTag: null,
      });

      expect(result.kind).toBe("prepared");
      expect(f.preparer.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          checkout: expect.objectContaining({
            shopId: "shop-1",
            url: checkoutUrl,
          }),
        }),
      );
    },
  );

  it.each([
    ["FIXED", "CODE_OFFER", "SAVE10"],
    ["AI_BEST_APPLICABLE", "AUTOMATIC_OFFER", null],
  ] as const)(
    "accepts independently verified %s %s evidence",
    async (mode, kind, code) => {
      const f = fixture();
      f.setCheckoutDecision(
        mode,
        kind === "CODE_OFFER" ? "CODE" : "AUTOMATIC",
        code,
      );
      f.preparer.prepare.mockResolvedValueOnce({
        ...basePrepared,
        purpose: `INITIAL_${kind}`,
      } as never);
      const result = await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: {
          ...policy,
          recoveryOfferMode: mode,
          authorisedDiscountIds: mode === "FIXED" ? ["fixed-discount-1"] : [],
          fixedDiscountId: null,
        } as never,
        conversationLanguageTag: null,
      });
      expect(result.kind).toBe("prepared");
      expect(f.preparer.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          offerPresentation: kind,
          verifiedOffer: expect.objectContaining({
            kind,
            verified: true,
            shopId: "shop-1",
            description: "Save £10",
          }),
        }),
      );
      expect(f.offers.resolve).not.toHaveBeenCalled();
      if (result.kind === "prepared")
        expect(result.send.recoveryPromise).toMatchObject({
          kind: "CHECKOUT_DISCOUNT",
          promotionTarget: "CHECKOUT",
          offerSet: {
            offers: [
              {
                providerDiscountId: "provider-offer-1",
                method: kind === "CODE_OFFER" ? "CODE" : "AUTOMATIC",
                code,
              },
            ],
          },
        });
    },
  );

  it("prepares the initial code reminder for an active offer subject to checkout validation", async () => {
    const f = fixture();
    f.setCheckoutDecision("AI_BEST_APPLICABLE", "CODE", "SHIPFREE", true);
    f.preparer.prepare.mockResolvedValueOnce({
      ...basePrepared,
      purpose: "INITIAL_CODE_OFFER",
    });

    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
      }),
    ).resolves.toMatchObject({
      kind: "prepared",
      send: {
        recoveryPromise: {
          kind: "CHECKOUT_DISCOUNT",
          offerSet: { offers: [{ code: "SHIPFREE" }] },
        },
      },
    });
  });

  it("keeps the largest verified homogeneous group and persists only that actual set", async () => {
    const f = fixture();
    f.context.mode = "AI_BEST_APPLICABLE";
    const offers = [
      {
        offerId: "code-offer",
        providerDiscountId: "provider-code",
        method: "CODE",
        code: "SAVE10",
      },
      {
        offerId: "automatic-one",
        providerDiscountId: "provider-auto-1",
        method: "AUTOMATIC",
        code: null,
      },
      {
        offerId: "automatic-two",
        providerDiscountId: "provider-auto-2",
        method: "AUTOMATIC",
        code: null,
      },
    ];
    f.initialOffers.resolve.mockResolvedValueOnce({
      context: f.context,
      currentContext: f.context,
      signal: new AbortController().signal,
      result: {
        kind: "CHECKOUT_DISCOUNT",
        offerSet: { schemaVersion: "moda.outreach.checkout-offers.v1", offers },
        members: offers.map((offer) => ({
          ...offer,
          description: `Description ${offer.offerId}`,
          eligibility: {
            verdict: "SUPPORTED",
            eligibleLineKeys: ["line-0001"],
            reasonCodes: [],
          },
        })),
        group: {
          verdict: "SUPPORTED",
          offerIds: offers.map(({ offerId }) => offerId),
          reasonCodes: [],
        },
        shopId: "shop-1",
        checkoutRecoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        generation: f.context.basket.generation,
        fingerprint: f.context.basket.fingerprint,
        priceReconciliation: null,
        discoveryIncomplete: false,
      },
    } as never);
    f.preparer.prepare.mockResolvedValueOnce({
      ...basePrepared,
      purpose: "INITIAL_AUTOMATIC_OFFER",
    });

    const result = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
      conversationLanguageTag: null,
    });

    expect(result.kind).toBe("prepared");
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        offerPresentation: "AUTOMATIC_OFFER",
        verifiedOffer: expect.objectContaining({
          description: "Description automatic-one, Description automatic-two",
        }),
      }),
    );
    if (result.kind === "prepared")
      expect(result.send.recoveryPromise).toMatchObject({
        kind: "CHECKOUT_DISCOUNT",
        promotionTarget: "CHECKOUT",
        offerSet: {
          offers: [{ offerId: "automatic-one" }, { offerId: "automatic-two" }],
        },
      });
  });

  it.each([
    {
      proposedCount: 3,
      survivingCodes: ["SAVE10", "SHIPFREE"],
      variantId: "variant-plural",
    },
    {
      proposedCount: 2,
      survivingCodes: ["SAVE10"],
      variantId: "variant-single",
    },
  ])(
    "selects and receipts the approved revision after a fresh $proposedCount-to-$survivingCodes.length trim",
    async ({ proposedCount, survivingCodes, variantId }) => {
      const f = fixture();
      f.context.mode = "AI_BEST_APPLICABLE";
      const proposed = Array.from({ length: proposedCount }, (_, index) => ({
        offerId: `offer-${index + 1}`,
        providerDiscountId: `provider-${index + 1}`,
        method: "CODE" as const,
        code: index === 0 ? "SAVE10" : index === 1 ? "SHIPFREE" : "TAKE5",
      }));
      const surviving = proposed.filter((offer) =>
        survivingCodes.includes(offer.code),
      );
      f.initialOffers.resolve.mockResolvedValueOnce({
        context: f.context,
        currentContext: f.context,
        signal: new AbortController().signal,
        result: {
          kind: "CHECKOUT_DISCOUNT",
          offerSet: {
            schemaVersion: "moda.outreach.checkout-offers.v1",
            offers: surviving,
          },
          members: surviving.map((offer) => ({
            ...offer,
            description: `Description ${offer.offerId}`,
            eligibility: {
              verdict: "SUPPORTED",
              eligibleLineKeys: ["line-0001"],
              reasonCodes: [],
            },
          })),
          group: {
            verdict: "SUPPORTED",
            offerIds: surviving.map(({ offerId }) => offerId),
            reasonCodes: [],
          },
          shopId: "shop-1",
          checkoutRecoveryId: "recovery-1",
          outreachAttemptId: "attempt-1",
          generation: f.context.basket.generation,
          fingerprint: f.context.basket.fingerprint,
          priceReconciliation: null,
          discoveryIncomplete: false,
        },
      } as never);
      const realPreparer = createRealPreparer(
        [
          approvedInitialVariant("offer.code"),
          approvedInitialVariant("offer.code", true),
          approvedInitialVariant("offer.codes"),
          approvedInitialVariant("offer.codes", true),
        ],
        f.logger,
      );
      const service = new AutomatedRecoveryTemplateService(
        f.offers as never,
        realPreparer,
        f.database as never,
        async () => "waba-1",
        () => now,
        f.logger as never,
        undefined,
        f.evaluatedInitialOffers as never,
      );

      const result = await service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
        outreachAttemptId: "attempt-1",
      });

      expect(result.kind).toBe("prepared");
      if (result.kind !== "prepared")
        throw new Error("missing prepared trimmed offer set");
      expect(result.prepared.variantId).toBe(variantId);
      expect(result.send.bodyParameters).toEqual([
        survivingCodes.join(", "),
        "shop.test",
        "2 × Shoes (Blue)",
      ]);
      const receipt = JSON.parse(
        prepareAutomatedTemplateInput({
          ...result.send,
          to: "15551234567",
        }).effectiveText,
      ) as {
        bodyParameters: string[];
        recoveryPromise: {
          promotionTarget: string;
          offerSet: { offers: unknown[] };
        };
      };
      expect(receipt.bodyParameters).toEqual([
        survivingCodes.join(", "),
        "shop.test",
        "2 × Shoes (Blue)",
      ]);
      expect(receipt.recoveryPromise.promotionTarget).toBe("CHECKOUT");
      expect(receipt.recoveryPromise.offerSet.offers).toEqual(surviving);
      expect(receipt.recoveryPromise.offerSet.offers).not.toContainEqual(
        expect.objectContaining({
          offerId: proposed[proposedCount - 1]!.offerId,
        }),
      );
      expect(f.initialOffers.resolve).toHaveBeenCalledTimes(1);
      expect(f.offers.resolve).not.toHaveBeenCalled();
    },
  );

  it("fails closed rather than binding a singular revision to a surviving plural set", async () => {
    const f = fixture();
    f.context.mode = "AI_BEST_APPLICABLE";
    const surviving = [
      {
        offerId: "offer-1",
        providerDiscountId: "provider-1",
        method: "CODE",
        code: "SAVE10",
      },
      {
        offerId: "offer-2",
        providerDiscountId: "provider-2",
        method: "CODE",
        code: "SHIPFREE",
      },
    ];
    f.initialOffers.resolve.mockResolvedValueOnce({
      context: f.context,
      currentContext: f.context,
      signal: new AbortController().signal,
      result: {
        kind: "CHECKOUT_DISCOUNT",
        offerSet: {
          schemaVersion: "moda.outreach.checkout-offers.v1",
          offers: surviving,
        },
        members: surviving.map((offer) => ({
          ...offer,
          description: `Description ${offer.offerId}`,
          eligibility: {
            verdict: "SUPPORTED",
            eligibleLineKeys: ["line-0001"],
            reasonCodes: [],
          },
        })),
        group: {
          verdict: "SUPPORTED",
          offerIds: surviving.map(({ offerId }) => offerId),
          reasonCodes: [],
        },
        shopId: "shop-1",
        checkoutRecoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        generation: f.context.basket.generation,
        fingerprint: f.context.basket.fingerprint,
        priceReconciliation: null,
        discoveryIncomplete: false,
      },
    } as never);
    const realPreparer = createRealPreparer(
      [approvedInitialVariant("offer.code")],
      f.logger,
    );
    const service = new AutomatedRecoveryTemplateService(
      f.offers as never,
      realPreparer,
      f.database as never,
      async () => "waba-1",
      () => now,
      f.logger as never,
      undefined,
      f.evaluatedInitialOffers as never,
      undefined,
      {
        prepare: vi.fn(async () => ({
          kind: "BLOCKED" as const,
          reason: "TEMPLATE_UNAPPROVED" as const,
        })),
      },
    );

    expect(
      await service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
        outreachAttemptId: "attempt-1",
      }),
    ).toEqual({
      kind: "unavailable",
      reason: "INITIAL_FALLBACK_TEMPLATE_UNAPPROVED",
    });
    expect(f.initialOffers.resolve).toHaveBeenCalledTimes(1);
  });

  it("requires authenticated exact-product provenance before preparing an alternative promotion", async () => {
    const f = fixture();
    f.context.mode = "AI_BEST_APPLICABLE";
    const product = {
      productId: "product-2",
      variantId: "variant-2",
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
      observedAt: now.toISOString(),
    };
    const result = {
      kind: "ALTERNATIVE_PRODUCT_PROMOTION",
      offerId: "offer-1",
      providerDiscountId: "provider-offer-1",
      method: "AUTOMATIC",
      code: null,
      description: "a current sale price",
      productId: "product-2",
      variantId: "variant-2",
      product: {
        sourceTool: "commerce_get_product",
        authenticatedShopId: "shop-1",
        shopId: "shop-1",
        product,
      },
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      generation: f.context.basket.generation,
      fingerprint: f.context.basket.fingerprint,
      discoveryIncomplete: false,
    };
    f.initialOffers.resolve.mockResolvedValueOnce({
      context: f.context,
      currentContext: f.context,
      result,
      signal: new AbortController().signal,
    } as never);
    const prepared = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
      conversationLanguageTag: null,
    });
    expect(prepared).toEqual({
      kind: "unavailable",
      reason: "OUTSIDE_CHECKOUT",
    });
    expect(f.preparer.prepare).not.toHaveBeenCalled();
    expect(f.initialFallback.prepare).not.toHaveBeenCalled();

    const crossShop = fixture();
    crossShop.context.mode = "AI_BEST_APPLICABLE";
    crossShop.initialOffers.resolve.mockResolvedValueOnce({
      context: crossShop.context,
      currentContext: crossShop.context,
      signal: new AbortController().signal,
      result: {
        ...result,
        product: { ...result.product, authenticatedShopId: "other-shop" },
      },
    } as never);
    const crossShopResult = await crossShop.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
      conversationLanguageTag: null,
    });
    expect(crossShopResult).toEqual({
      kind: "unavailable",
      reason: "OUTSIDE_CHECKOUT",
    });
    expect(crossShop.initialFallback.prepare).not.toHaveBeenCalled();
    expect(crossShop.preparer.prepare).not.toHaveBeenCalled();
  });

  it("uses the initial recipient and persisted sent promise for a no-response follow-up", async () => {
    const f = fixture({
      ...recovered,
      status: "MESSAGE_SENT",
      outreachAttempts: [{ ...initialAttempt, recipient: "4915123456789" }],
    });
    f.preparer.prepare.mockResolvedValueOnce({
      ...basePrepared,
      purpose: "FOLLOW_UP_NO_OFFER",
    });
    const result = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "FOLLOW_UP",
      policy: policy as never,
      conversationLanguageTag: "fr-CA",
    });
    expect(result.kind).toBe("prepared");
    expect(f.offers.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "FOLLOW_UP",
        previouslyPromisedOffer: { kind: "NO_OFFER" },
      }),
    );
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "FOLLOW_UP",
        conversationLanguageTag: "de",
      }),
    );
  });

  it("forwards a persisted merchant template choice without changing follow-up offer verification", async () => {
    const f = fixture({ ...recovered, status: "MESSAGE_SENT" });
    f.preparer.prepare.mockResolvedValueOnce({
      ...basePrepared,
      purpose: "FOLLOW_UP_NO_OFFER",
    });
    const requestedTemplate = {
      templateName: "approved_text_follow_up",
      languageCode: "en_GB",
    };
    await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "FOLLOW_UP",
      policy: policy as never,
      conversationLanguageTag: "fr-CA",
      requestedTemplate,
    });
    expect(f.offers.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "FOLLOW_UP",
        previouslyPromisedOffer: { kind: "NO_OFFER" },
      }),
    );
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { kind: "EXACT", ...requestedTemplate },
      }),
    );
  });

  it("reads a confirmed singleton checkout offer-set receipt for follow-up verification", async () => {
    const f = fixture({ ...recovered, status: "MESSAGE_SENT" });
    f.database.conversationMessage.findUnique.mockResolvedValueOnce({
      content: storedPromise({
        kind: "CHECKOUT_DISCOUNT",
        promotionTarget: "CHECKOUT",
        offerSet: {
          schemaVersion: "moda.outreach.checkout-offers.v1",
          offers: [
            {
              offerId: "offer-1",
              providerDiscountId: "provider-offer-1",
              method: "CODE",
              code: "SAVE10",
            },
          ],
        },
      }),
      status: "SENT",
      providerMessageId: "wamid-1",
      senderType: "AUTOMATION",
      direction: "OUTBOUND",
    });
    f.offers.resolve.mockResolvedValueOnce({
      kind: "CODE_OFFER",
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      providerDiscountId: "provider-offer-1",
      description: "Save £10",
      parameters: { code: "SAVE10" },
      evidence: {
        evaluatedAt: now,
        expiresAt: new Date(now.getTime() + 60_000),
      },
    } as never);
    f.preparer.prepare.mockResolvedValueOnce({
      ...basePrepared,
      purpose: "FOLLOW_UP_CODE_OFFER",
    });

    const result = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "FOLLOW_UP",
      policy: {
        ...policy,
        recoveryOfferMode: "FIXED",
        authorisedDiscountIds: ["fixed-discount-1"],
        fixedDiscountId: null,
      } as never,
      conversationLanguageTag: "fr-CA",
    });

    expect(result.kind).toBe("prepared");
    expect(f.offers.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        previouslyPromisedOffer: {
          kind: "CODE_OFFER",
          providerDiscountId: "provider-offer-1",
          code: "SAVE10",
          promotionTarget: "CHECKOUT",
        },
      }),
    );
  });

  it("reads the delivered retry's promise instead of the failed initial receipt", async () => {
    const failed: OutreachAttemptIdentity = {
      ...initialAttempt,
      status: "FAILED",
      outboundMessage: {
        ...initialAttempt.outboundMessage!,
        status: "FAILED",
        failedAt: now,
      },
      deliveryRetryIntent: {
        id: "intent-1",
        failedAttemptId: initialAttempt.id,
        failedMessageId: "message-1",
        cancelledAt: null,
      },
    };
    const retry: OutreachAttemptIdentity = {
      ...initialAttempt,
      id: retryOutreachAttemptId("intent-1"),
      sequence: 3,
      outboundMessageId: "message-retry",
      outboundMessage: {
        ...initialAttempt.outboundMessage!,
        id: "message-retry",
        providerMessageId: "wamid-retry",
        status: "DELIVERED",
        deliveredAt: now,
      },
    };
    const f = fixture({
      ...recovered,
      status: "MESSAGE_SENT",
      outreachAttempts: [retry, failed],
    });
    f.preparer.prepare.mockResolvedValueOnce({
      ...basePrepared,
      purpose: "FOLLOW_UP_NO_OFFER",
    });
    f.database.conversationMessage.findUnique.mockResolvedValueOnce({
      content: storedPromise({ kind: "NO_OFFER" }),
      status: "DELIVERED",
      providerMessageId: "wamid-retry",
      senderType: "AUTOMATION",
      direction: "OUTBOUND",
    });
    expect(
      (
        await f.service.prepare({
          shopId: "shop-1",
          recoveryId: "recovery-1",
          stage: "FOLLOW_UP",
          policy,
          conversationLanguageTag: "fr-CA",
        })
      ).kind,
    ).toBe("prepared");
    expect(f.database.conversationMessage.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "message-retry" },
      }),
    );
    expect(f.offers.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        previouslyPromisedOffer: { kind: "NO_OFFER" },
      }),
    );
  });

  it("does not use an accepted but unconfirmed retry as a prior promise", async () => {
    const failed: OutreachAttemptIdentity = {
      ...initialAttempt,
      status: "FAILED",
      outboundMessage: {
        ...initialAttempt.outboundMessage!,
        status: "FAILED",
        failedAt: now,
      },
      deliveryRetryIntent: {
        id: "intent-1",
        failedAttemptId: initialAttempt.id,
        failedMessageId: "message-1",
        cancelledAt: null,
      },
    };
    const retry: OutreachAttemptIdentity = {
      ...initialAttempt,
      id: retryOutreachAttemptId("intent-1"),
      sequence: 3,
      outboundMessageId: "message-retry",
      outboundMessage: {
        ...initialAttempt.outboundMessage!,
        id: "message-retry",
        providerMessageId: "wamid-retry",
      },
    };
    const f = fixture({
      ...recovered,
      status: "MESSAGE_SENT",
      outreachAttempts: [failed, retry],
    });
    expect(
      await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "FOLLOW_UP",
        policy,
        conversationLanguageTag: "fr-CA",
      }),
    ).toEqual({ kind: "unavailable", reason: "INITIAL_PROMISE_UNAVAILABLE" });
    expect(f.database.conversationMessage.findUnique).not.toHaveBeenCalled();
    expect(f.offers.resolve).not.toHaveBeenCalled();
  });

  it("retains trusted targets from confirmed receipts without guessing legacy targets", () => {
    expect(
      previousPromise(
        storedPromise({
          kind: "CODE_OFFER",
          promotionTarget: "CHECKOUT",
          providerDiscountId: "provider-1",
          code: "SAVE10",
        }),
      ),
    ).toEqual({
      kind: "CODE_OFFER",
      promotionTarget: "CHECKOUT",
      providerDiscountId: "provider-1",
      code: "SAVE10",
    });
    expect(
      previousPromise(
        storedPromise({
          kind: "ALTERNATIVE_PRODUCT_PROMOTION",
          promotionTarget: "ALTERNATIVE_PRODUCT",
          providerDiscountId: "provider-2",
          method: "AUTOMATIC",
          code: null,
        }),
      ),
    ).toEqual({
      kind: "AUTOMATIC_OFFER",
      promotionTarget: "ALTERNATIVE_PRODUCT",
      providerDiscountId: "provider-2",
    });
    expect(
      previousPromise(
        storedPromise({
          kind: "ALTERNATIVE_PRODUCT_PROMOTION",
          promotionTarget: "ALTERNATIVE_PRODUCT",
          providerDiscountId: "provider-3",
          method: "AUTOMATIC",
        }),
      ),
    ).toEqual({
      kind: "AUTOMATIC_OFFER",
      promotionTarget: "ALTERNATIVE_PRODUCT",
      providerDiscountId: "provider-3",
    });
    expect(
      previousPromise(
        storedPromise({
          kind: "ALTERNATIVE_PRODUCT_PROMOTION",
          promotionTarget: "ALTERNATIVE_PRODUCT",
          providerDiscountId: "provider-4",
          method: "AUTOMATIC",
          code: "CONTRADICTORY",
        }),
      ),
    ).toBeNull();
    expect(
      previousPromise(
        storedPromise({
          kind: "ALTERNATIVE_PRODUCT_PROMOTION",
          promotionTarget: "ALTERNATIVE_PRODUCT",
          providerDiscountId: "provider-5",
          method: "AUTOMATIC",
          code: { malformed: true },
        }),
      ),
    ).toBeNull();
    expect(
      previousPromise(
        storedPromise({
          kind: "ALTERNATIVE_PRODUCT_PROMOTION",
          providerDiscountId: "legacy-provider-2",
          method: "AUTOMATIC",
          code: null,
        }),
      ),
    ).toEqual({
      kind: "AUTOMATIC_OFFER",
      providerDiscountId: "legacy-provider-2",
    });
    expect(
      previousPromise(
        storedPromise({
          kind: "CODE_OFFER",
          providerDiscountId: "legacy-1",
          code: "OLD",
        }),
      ),
    ).toEqual({
      kind: "CODE_OFFER",
      providerDiscountId: "legacy-1",
      code: "OLD",
    });
    expect(
      previousPromise(
        storedPromise({
          kind: "CHECKOUT_DISCOUNT",
          promotionTarget: "ALTERNATIVE_PRODUCT",
          offerSet: {
            schemaVersion: "moda.outreach.checkout-offers.v1",
            offers: [],
          },
        }),
      ),
    ).toBeNull();
  });

  it("denies a follow-up when initial proof is missing or unsafe", async () => {
    const f = fixture({ ...recovered, status: "MESSAGE_SENT" });
    f.database.conversationMessage.findUnique.mockResolvedValueOnce({
      content: "{}",
      status: "SENT",
      providerMessageId: "wamid-1",
      senderType: "AUTOMATION",
      direction: "OUTBOUND",
    });
    expect(
      await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "FOLLOW_UP",
        policy: policy as never,
        conversationLanguageTag: "fr-CA",
      }),
    ).toEqual({ kind: "unavailable", reason: "INITIAL_PROMISE_UNAVAILABLE" });
    expect(f.offers.resolve).not.toHaveBeenCalled();
    expect(f.preparer.prepare).not.toHaveBeenCalled();
  });

  it("fails closed on downgrade from an earlier provider-verified offer", async () => {
    const f = fixture({ ...recovered, status: "MESSAGE_SENT" });
    f.database.conversationMessage.findUnique.mockResolvedValueOnce({
      content: storedPromise({
        kind: "CODE_OFFER",
        providerDiscountId: "promo-1",
        code: "PROMO",
      }),
      status: "SENT",
      providerMessageId: "wamid-1",
      senderType: "AUTOMATION",
      direction: "OUTBOUND",
    });
    expect(
      await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "FOLLOW_UP",
        policy: policy as never,
        conversationLanguageTag: "fr-CA",
      }),
    ).toEqual({ kind: "unavailable", reason: "PREVIOUS_OFFER_UNKNOWN" });
    expect(f.offers.resolve).not.toHaveBeenCalled();
    expect(f.preparer.prepare).not.toHaveBeenCalled();
  });

  it("accepts a validated BG010 no-offer decision without consulting the legacy resolver", async () => {
    const f = fixture();
    f.context.mode = "AI_BEST_APPLICABLE";
    expect(
      (
        await f.service.prepare({
          shopId: "shop-1",
          recoveryId: "recovery-1",
          stage: "INITIAL",
          policy: {
            ...policy,
            recoveryOfferMode: "AI_BEST_APPLICABLE",
          } as never,
          conversationLanguageTag: null,
        })
      ).kind,
    ).toBe("prepared");
    expect(f.offers.resolve).not.toHaveBeenCalled();
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ offerPresentation: "NO_OFFER" }),
    );
  });

  it("uses the approved no-offer TEXT fallback for a verified neutral evaluation", async () => {
    const f = fixture();
    f.context.mode = "AI_BEST_APPLICABLE";
    f.initialOffers.resolve.mockResolvedValueOnce({
      context: f.context,
      currentContext: f.context,
      signal: new AbortController().signal,
      result: {
        kind: "NO_VERIFIED_OFFER",
        reason: "OPTIONAL_ENRICHMENT_FALLBACK",
        discoveryIncomplete: false,
      },
    } as never);
    const selected = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
      conversationLanguageTag: null,
    });
    expect(selected.kind).toBe("prepared");
    expect(f.initialFallback.prepare).toHaveBeenCalledOnce();
    expect(f.initialFallback.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        outreachEvaluation: expect.objectContaining({
          kind: "ready",
          offerDecision: expect.objectContaining({ kind: "NO_VERIFIED_OFFER" }),
        }),
      }),
    );
  });

  it.each(["PLATFORM_DEFAULT_MISSING", "INVALID_BUDGET_VALUE"])(
    "prepares the neutral reminder when the LIVE budget reports %s",
    async (reasonCode) => {
      const f = fixture();
      f.initialOffers.resolve.mockRejectedValueOnce(
        new LiveBudgetPolicyError(reasonCode),
      );

      await expect(
        f.service.prepare({
          shopId: "shop-1",
          recoveryId: "recovery-1",
          stage: "INITIAL",
          policy: {
            ...policy,
            recoveryOfferMode: "AI_BEST_APPLICABLE",
          } as never,
          conversationLanguageTag: null,
        }),
      ).resolves.toMatchObject({
        kind: "prepared",
        prepared: { purpose: "INITIAL_NO_OFFER" },
        send: { recoveryPromise: { kind: "NO_OFFER" } },
      });
      expect(f.initialFallback.prepare).toHaveBeenCalledOnce();
      expect(f.initialFallback.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          shopId: "shop-1",
          recoveryId: "recovery-1",
          outreachAttemptId: "attempt-1",
          trigger: "OUTREACH_BUDGET_EXHAUSTED",
        }),
      );
    },
  );

  it.each([
    [
      {
        kind: "FAILURE",
        code: "DENIED",
        reasonCode: "OUTREACH_EVALUATION_DENIED",
        optionalEnrichmentFailure: "MCP_UNAVAILABLE",
        retryable: false,
      },
      "MCP_UNAVAILABLE",
    ],
    [
      {
        kind: "FAILURE",
        code: "INVALID_RESULT",
        reasonCode: "OUTREACH_EVALUATION_PRICE_UNAVAILABLE",
        optionalEnrichmentFailure: "PRICE_UNVERIFIABLE",
        retryable: false,
      },
      "PRICE_UNVERIFIABLE",
    ],
    [
      {
        kind: "FAILURE",
        code: "UNAVAILABLE",
        reasonCode: "MCP_UNAVAILABLE",
        retryable: true,
      },
      "MCP_UNAVAILABLE",
    ],
    [
      {
        kind: "FAILURE",
        code: "UNAVAILABLE",
        reasonCode: "AI_UNAVAILABLE",
        retryable: true,
      },
      "AI_UNAVAILABLE",
    ],
    [
      {
        kind: "FAILURE",
        code: "DEADLINE",
        reasonCode: "OUTREACH_DEADLINE",
        retryable: true,
      },
      "AI_UNAVAILABLE",
    ],
    [
      {
        kind: "FAILURE",
        code: "BUDGET_EXHAUSTED",
        reasonCode: "MODEL_STEP_BUDGET_EXHAUSTED",
        retryable: true,
      },
      "AI_UNAVAILABLE",
    ],
    [
      {
        kind: "FAILURE",
        code: "BUDGET_EXHAUSTED",
        reasonCode: "OUTREACH_EVALUATION_BUDGET_EXHAUSTED",
        retryable: true,
      },
      "OUTREACH_BUDGET_EXHAUSTED",
    ],
    [
      {
        kind: "FAILURE",
        code: "INVALID_RESULT",
        reasonCode: "OUTREACH_DISCOUNT_MODEL_INVALID",
        retryable: false,
      },
      "AI_UNAVAILABLE",
    ],
    [
      {
        kind: "FAILURE",
        code: "INVALID_RESULT",
        reasonCode: "OUTREACH_EVALUATION_RESULT_TOO_LARGE",
        retryable: false,
      },
      "ENRICHMENT_TOO_LARGE",
    ],
    ...[
      "OFFER_DISCOVERY_INCOMPLETE",
      "CURRENT_SOURCE_READ_DEADLINE",
      "SOURCE_FENCE_F1_CATALOGUE_UNAVAILABLE",
      "SOURCE_FENCE_F1_READ_DEADLINE_EXCEEDED",
      "SOURCE_FENCE_F1_READ_FAILED",
      "SOURCE_FENCE_F1_SOURCE_DATA_INVALID",
      "SOURCE_FENCE_F1_SOURCE_ROW_UNAVAILABLE",
      "SOURCE_FENCE_F1_SOURCE_TOO_LARGE",
      "SOURCE_FENCE_F2_CHANGED",
    ].map(
      (reasonCode) =>
        [
          { kind: "FAILURE", code: "UNAVAILABLE", reasonCode, retryable: true },
          "DISCOUNT_REVALIDATION_UNAVAILABLE",
        ] as const,
    ),
    [
      {
        kind: "NO_VERIFIED_OFFER",
        reason: "AI_UNAVAILABLE",
        discoveryIncomplete: true,
      },
      "AI_UNAVAILABLE",
    ],
  ] as const)(
    "routes optional enrichment result %j to one neutral fallback",
    async (result, trigger) => {
      const f = fixture();
      f.context.mode = "AI_BEST_APPLICABLE";
      f.initialOffers.resolve.mockResolvedValueOnce({
        context: f.context,
        currentContext: f.context,
        signal: new AbortController().signal,
        result,
      } as never);

      const selected = await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
      });

      expect(f.initialOffers.resolve).toHaveBeenCalledOnce();
      if (result.kind === "FAILURE") {
        expect(selected.kind).toBe("prepared");
        expect(f.initialFallback.prepare).toHaveBeenCalledOnce();
        const fallback = f.initialFallback.prepare.mock.calls[0]?.[0];
        expect(fallback).toMatchObject({
          trigger,
          expectedGeneration: f.context.basket.generation,
          expectedBasketFingerprint: f.context.basket.fingerprint,
        });
        expect(fallback).not.toHaveProperty("outreachEvaluation");
      } else {
        expect(selected.kind).toBe("prepared");
        expect(f.initialFallback.prepare).toHaveBeenCalledOnce();
        expect(f.initialFallback.prepare).toHaveBeenCalledWith(
          expect.objectContaining({
            trigger,
            outreachEvaluation: expect.objectContaining({ kind: "ready" }),
          }),
        );
        expect(f.preparer.prepare).toHaveBeenCalledWith(
          expect.objectContaining({ offerPresentation: "NO_OFFER" }),
        );
        expect(f.logger.warn).toHaveBeenCalledWith(
          "recovery_template.initial_fallback.degraded",
          expect.objectContaining({
            trigger,
            outcome: "prepared",
            shopId: "shop-1",
            recoveryId: "recovery-1",
          }),
        );
      }
    },
  );

  it.each([
    {
      kind: "FAILURE",
      code: "DENIED",
      reasonCode: "MCP_DENIED",
      retryable: false,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "MCP_CONFIGURATION",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "OUTREACH_OPERATION_FAILED",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "INVALID_RESULT",
      reasonCode: "PRICE_PREFLIGHT_MISSING",
      retryable: false,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "MCP_UNAVAILABLE",
      retryable: false,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "SOURCE_FENCE_F1_CONTEXT_UNAVAILABLE",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "SOURCE_FENCE_F1_CANCELLED",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "SOURCE_FENCE_F1_INVALID_INPUT",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "CURRENT_CONTEXT_CHANGED_DURING_SOURCE_READ",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "CURRENT_SOURCE_READ_CANCELLED",
      retryable: false,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "SOURCE_FENCE_F2_CONTEXT_UNAVAILABLE",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "SOURCE_FENCE_F2_CANCELLED",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "SOURCE_FENCE_F2_INVALID_INPUT",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "SOURCE_FENCE_F2_READ_FAILED",
      retryable: true,
    },
    {
      kind: "FAILURE",
      code: "UNAVAILABLE",
      reasonCode: "SOURCE_FENCE_F9_UNKNOWN",
      retryable: true,
    },
  ] as const)(
    "does not classify non-optional failure %j as fallback",
    async (result) => {
      const f = fixture();
      f.context.mode = "AI_BEST_APPLICABLE";
      f.initialOffers.resolve.mockResolvedValueOnce({
        context: f.context,
        currentContext: f.context,
        signal: new AbortController().signal,
        result,
      } as never);

      const selected = await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
      });

      expect(selected).toEqual({
        kind: "unavailable",
        reason: result.reasonCode,
      });
      expect(f.initialFallback.prepare).not.toHaveBeenCalled();
      expect(f.preparer.prepare).not.toHaveBeenCalled();
    },
  );

  it("rejects a basket fingerprint change observed after BG010 before template preparation", async () => {
    const f = fixture();
    f.initialOffers.resolve.mockResolvedValueOnce({
      context: f.context,
      currentContext: {
        ...f.context,
        basket: { ...f.context.basket, fingerprint: "b".repeat(64) },
      },
      result: {
        kind: "NO_VERIFIED_OFFER",
        reason: "POLICY_NONE",
        discoveryIncomplete: false,
      },
      signal: new AbortController().signal,
    } as never);
    const fallback = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
      conversationLanguageTag: null,
    });
    expect(fallback).toEqual({
      kind: "unavailable",
      reason: "CURRENT_FACTS_CHANGED",
    });
    expect(f.initialFallback.prepare).not.toHaveBeenCalled();
    expect(f.preparer.prepare).not.toHaveBeenCalled();
  });

  it("rejects changed BG016 price evidence observed after BG010 before template preparation", async () => {
    const f = fixture();
    f.context.mode = "AI_BEST_APPLICABLE";
    const originalReport = {
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      generation: 1,
      basketFingerprint: f.context.basket.fingerprint,
      evaluatedAt: now.toISOString(),
      lines: [
        {
          lineKey: "line-0001",
          productId: "product-1",
          variantId: "variant-1",
          quantity: 2,
          checkoutUnitPrice: "10.00",
          checkoutCurrency: "GBP",
          catalogueUnitPrice: "10.00",
          catalogueCurrency: "GBP",
          catalogueObservedAt: now.toISOString(),
          catalogueComparison: "EQUAL",
          checkoutPriceChange: "CONFIRMED_UNCHANGED",
          reasonCodes: [],
        },
      ],
      reasonCodes: [],
      currentMerchandiseSubtotal: { amountDecimal: "20.00", currency: "GBP" },
      completeness: "COMPLETE",
    };
    f.context.priceReconciliation = originalReport as never;
    const changedReport = {
      ...originalReport,
      lines: [
        {
          ...originalReport.lines[0]!,
          catalogueUnitPrice: "12.00",
          catalogueComparison: "DIFFERENT",
        },
      ],
    };
    f.initialOffers.resolve.mockResolvedValueOnce({
      context: f.context,
      currentContext: { ...f.context, priceReconciliation: changedReport },
      result: {
        kind: "NO_VERIFIED_OFFER",
        reason: "AI_INCONCLUSIVE",
        discoveryIncomplete: false,
      },
      signal: new AbortController().signal,
    } as never);
    const fallback = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL",
      policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
      conversationLanguageTag: null,
    });
    expect(fallback).toEqual({
      kind: "unavailable",
      reason: "CURRENT_FACTS_CHANGED",
    });
    expect(f.initialFallback.prepare).not.toHaveBeenCalled();
    expect(f.preparer.prepare).not.toHaveBeenCalled();
  });

  it.each(["NO_APPROVED_ASSIGNMENT", "MEDIA_NOT_READY", "MESSAGE_TOO_LARGE"])(
    "uses independently approved no-offer content for an unrenderable offer: %s",
    async (reason) => {
      const f = fixture();
      f.setCheckoutDecision("AI_BEST_APPLICABLE", "CODE", "SAVE10");
      f.preparer.prepare.mockResolvedValueOnce({
        outcome: "unavailable",
        reason,
        purpose: "INITIAL_CODE_OFFER",
      } as never);
      const result = await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
      });
      expect(result.kind).toBe("prepared");
      if (result.kind !== "prepared") throw new Error("missing fallback");
      expect(result.prepared.purpose).toBe("INITIAL_NO_OFFER");
      expect(result.send.recoveryPromise).toEqual({ kind: "NO_OFFER" });
      expect(result.admissionToken).toBeUndefined();
      expect(f.initialFallback.prepare).toHaveBeenCalledOnce();
      expect(f.initialFallback.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedGeneration: f.context.basket.generation,
          expectedBasketFingerprint: f.context.basket.fingerprint,
          outreachEvaluation: expect.objectContaining({
            kind: "ready",
            offerDecision: expect.objectContaining({
              kind: "NO_VERIFIED_OFFER",
            }),
          }),
        }),
      );
    },
  );

  it("does not use no-offer fallback to bypass a template identity failure", async () => {
    const f = fixture();
    f.setCheckoutDecision("AI_BEST_APPLICABLE", "CODE", "SAVE10");
    f.preparer.prepare.mockResolvedValueOnce({
      outcome: "unavailable",
      reason: "IDENTITY_MISMATCH",
      purpose: "INITIAL_CODE_OFFER",
    } as never);
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
      }),
    ).resolves.toEqual({ kind: "unavailable", reason: "IDENTITY_MISMATCH" });
    expect(f.initialFallback.prepare).not.toHaveBeenCalled();
  });

  it("treats incomplete media as typed unavailability, without reserving or sending", async () => {
    const f = fixture();
    f.context.mode = "AI_BEST_APPLICABLE";
    f.preparer.prepare.mockResolvedValueOnce({
      outcome: "unavailable",
      reason: "MEDIA_NOT_READY",
      purpose: "INITIAL_NO_OFFER",
    } as never);
    expect(
      await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
      }),
    ).toEqual({ kind: "unavailable", reason: "MEDIA_NOT_READY" });
  });

  it("uses real activity and the fresh persisted policy, never updatedAt, to prepare checkout URLs", async () => {
    for (const ageMs of [6 * 60_000, 8 * 86_400_000]) {
      const lastExternalActivityAt = new Date(now.getTime() - ageMs);
      const f = fixture({
        ...recovered,
        lastExternalActivityAt,
        updatedAt: now,
      });
      expect(
        (
          await f.service.prepare({
            shopId: "shop-1",
            recoveryId: "recovery-1",
            stage: "INITIAL",
            policy: policy as never,
            conversationLanguageTag: null,
          })
        ).kind,
      ).toBe("prepared");
      expect(f.preparer.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          checkout: expect.objectContaining({
            lastExternalActivityAt,
            checkoutRecoveryLifetimeDays: 21,
          }),
        }),
      );
    }

    const exactCutoff = fixture({
      ...recovered,
      lastExternalActivityAt: new Date(now.getTime() - 21 * 86_400_000),
      updatedAt: now,
    });
    expect(
      await exactCutoff.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: policy as never,
        conversationLanguageTag: null,
      }),
    ).toEqual({ kind: "unavailable", reason: "CHECKOUT_UNAVAILABLE" });
    expect(exactCutoff.preparer.prepare).not.toHaveBeenCalled();
  });

  it("fails closed for missing or invalid policy and propagates unexpected policy read failures", async () => {
    const missing = fixture();
    missing.database.backgroundRuntimeConfig.findUnique.mockResolvedValueOnce(
      null as never,
    );
    await expect(
      missing.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: policy as never,
        conversationLanguageTag: null,
      }),
    ).rejects.toBeInstanceOf(CheckoutRecoveryLifetimePolicyUnavailableError);
    expect(missing.preparer.prepare).not.toHaveBeenCalled();

    const invalid = fixture();
    invalid.database.backgroundRuntimeConfig.findUnique.mockResolvedValueOnce({
      checkoutRecoveryLifetimeDays: -1,
    } as never);
    await expect(
      invalid.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: policy as never,
        conversationLanguageTag: null,
      }),
    ).rejects.toBeInstanceOf(CheckoutRecoveryLifetimePolicyUnavailableError);

    const failure = new Error("database unavailable");
    const unavailable = fixture();
    unavailable.database.backgroundRuntimeConfig.findUnique.mockRejectedValueOnce(
      failure,
    );
    await expect(
      unavailable.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: policy as never,
        conversationLanguageTag: null,
      }),
    ).rejects.toBe(failure);
    expect(unavailable.logger.error).toHaveBeenCalledWith(
      "recovery_template.integration.failed",
      expect.objectContaining({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        sourceError: expect.objectContaining({ message: failure.message }),
      }),
    );
  });

  it("keeps a required fallback exception as the thrown cause instead of substituting an optional offer error", async () => {
    const f = fixture();
    const requiredFailure = new Error("required fallback database detail");
    f.context.mode = "AI_BEST_APPLICABLE";
    f.initialOffers.resolve.mockResolvedValueOnce({
      context: f.context,
      currentContext: f.context,
      signal: new AbortController().signal,
      result: {
        kind: "NO_VERIFIED_OFFER",
        reason: "MCP_UNAVAILABLE",
        discoveryIncomplete: true,
      },
    } as never);
    f.initialFallback.prepare.mockRejectedValueOnce(requiredFailure);

    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
      }),
    ).rejects.toBe(requiredFailure);
    expect(requiredFailure.cause).toBeUndefined();
    expect(f.logger.error).toHaveBeenCalledWith(
      "recovery_template.integration.failed",
      expect.objectContaining({
        sourceError: expect.objectContaining({
          message: requiredFailure.message,
        }),
      }),
    );
  });

  it("emits optional degradation safely through Shared while neutral preparation succeeds", async () => {
    const records: LogRecord[] = [];
    const logger = createLogger({
      serviceName: "moda-recovery-worker",
      environment: "test",
      sink: (record) =>
        records.push(JSON.parse(JSON.stringify(record)) as LogRecord),
    });
    const f = fixture(
      recovered,
      logger as Pick<StructuredLogger, "warn" | "error">,
    );
    f.context.mode = "AI_BEST_APPLICABLE";
    f.initialOffers.resolve.mockResolvedValueOnce({
      context: f.context,
      currentContext: f.context,
      signal: new AbortController().signal,
      result: {
        kind: "NO_VERIFIED_OFFER",
        reason: "MCP_UNAVAILABLE",
        discoveryIncomplete: true,
      },
    } as never);

    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
        conversationLanguageTag: null,
      }),
    ).resolves.toMatchObject({ kind: "prepared" });

    expect(records).toContainEqual(
      expect.objectContaining({
        event: "recovery_template.initial_fallback.degraded",
        level: "warn",
        data: expect.objectContaining({
          trigger: "DISCOUNT_REVALIDATION_UNAVAILABLE",
          outcome: "prepared",
        }),
      }),
    );
    expect(JSON.stringify(records)).not.toContain("+447000111222");
  });

  it("applies a shortened persisted lifetime on the next preparation", async () => {
    const f = fixture({
      ...recovered,
      lastExternalActivityAt: new Date(now.getTime() - 86_400_000),
    });
    f.context.mode = "AI_BEST_APPLICABLE";
    f.database.backgroundRuntimeConfig.findUnique
      .mockResolvedValueOnce({ checkoutRecoveryLifetimeDays: 21 })
      .mockResolvedValueOnce({ checkoutRecoveryLifetimeDays: 1 });
    const request = {
      shopId: "shop-1",
      recoveryId: "recovery-1",
      stage: "INITIAL" as const,
      policy: { ...policy, recoveryOfferMode: "AI_BEST_APPLICABLE" } as never,
      conversationLanguageTag: null,
    };
    expect((await f.service.prepare(request)).kind).toBe("prepared");
    expect(await f.service.prepare(request)).toEqual({
      kind: "unavailable",
      reason: "CHECKOUT_UNAVAILABLE",
    });
    expect(f.database.backgroundRuntimeConfig.findUnique).toHaveBeenCalledTimes(
      2,
    );
  });

  it("logs bounded exception details through the shared logger and rethrows", async () => {
    const f = fixture();
    const err = new Error(
      "sensitive recipient or token must not appear in logs",
    );
    f.database.checkoutRecovery.findUnique.mockRejectedValueOnce(err);
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        stage: "INITIAL",
        policy: policy as never,
        conversationLanguageTag: null,
      }),
    ).rejects.toBe(err);
    expect(f.logger.error).toHaveBeenCalledWith(
      "recovery_template.integration.failed",
      expect.objectContaining({ errorType: "Error", shopId: "shop-1" }),
    );
    expect(f.logger.error.mock.lastCall?.[1].sourceError).toMatchObject({
      name: "Error",
      message: err.message,
    });
    expect(f.logger.error.mock.lastCall?.[1]).not.toHaveProperty("error");
  });
});
