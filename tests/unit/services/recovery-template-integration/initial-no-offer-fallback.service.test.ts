import { readyEvaluation } from "../../fixtures/initial-outreach-evaluation.js";
import { fingerprintRecoveryPricingBasket } from "../../../../src/services/recovery-pricing/price-comparison.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLogger,
  type LogRecord,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
const outbound = vi.hoisted(() => ({
  inspectInitialOutreachAdmission: vi.fn(),
}));
vi.mock(
  "../../../../src/services/outbound-whatsapp-admission.service.js",
  () => ({
    outboundWhatsAppAdmissionService: outbound,
  }),
);
import {
  InitialNoOfferFallbackService,
  type InitialFallbackTrigger,
} from "../../../../src/services/recovery-template-integration/initial-no-offer-fallback.service.js";
import type { PreparedRecoveryTemplate } from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";
import { CheckoutRecoveryLifetimePolicyUnavailableError } from "../../../../src/services/recovery-lifetime/checkout-recovery-lifetime.js";

const now = new Date("2026-10-26T09:00:00.000Z");
const checkoutUrl = "https://shop.test/checkouts/original?token=exact%2Fvalue";
const preparedTemplate: PreparedRecoveryTemplate = {
  outcome: "prepared",
  shopId: "shop-1",
  senderWabaId: "waba-1",
  purpose: "INITIAL_NO_OFFER",
  canonicalLanguageTag: "en-GB",
  selectionSource: "merchant-fallback",
  variantId: "variant-1",
  registrationId: "registration-1",
  definitionId: "definition-1",
  providerTemplateId: "provider-template-1",
  providerTemplateName: "approved_initial_no_offer",
  providerLanguageCode: "en_GB",
  submittedContentHash: "a".repeat(64),
  bindingFingerprint: "b".repeat(64),
  initialCheckoutItemsBodyPosition: 2,
  template: {
    name: "approved_initial_no_offer",
    language: { code: "en_GB" },
    components: [
      {
        type: "body",
        parameters: [
          { type: "text", text: "Alice" },
          { type: "text", text: "2 x Shoes" },
        ],
      },
      {
        type: "button",
        sub_type: "url",
        index: "0",
        parameters: [{ type: "text", text: "token" }],
      },
    ],
  },
};

function fixture(log = { warn: vi.fn(), error: vi.fn() }) {
  const recovery = {
    id: "recovery-1",
    shopId: "shop-1",
    generation: 3,
    status: "DETECTED",
    currency: "GBP",
    checkoutUrl,
    lineItems: [{ title: "Shoes", variantTitle: "Default Title", quantity: 2 }],
    lastExternalActivityAt: new Date(now.getTime() - 60_000),
    expiredAt: null,
    customer: { firstName: "Alice" },
    conversation: { languageTag: "fr-BE", languageSource: "SHOPIFY" },
    shop: {
      id: "shop-1",
      domain: "shop.test",
      platform: "SHOPIFY",
      status: "ACTIVE",
      defaultLanguageTag: "en-GB",
    },
  };
  const attempt = {
    id: "attempt-1",
    checkoutRecoveryId: "recovery-1",
    sequence: 1,
    trigger: "INITIAL",
    recipient: "32470123456",
    status: "PENDING",
    sentAt: null,
    outboundMessageId: null,
    followUpDueAt: null,
  };
  const database = {
    checkoutRecovery: { findUnique: vi.fn(async () => recovery) },
    recoveryOutreachAttempt: { findFirst: vi.fn(async () => attempt) },
    conversationMessage: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
    },
    checkoutRecoveryStatusHistory: {
      create: vi.fn(async () => ({ id: "history-1" })),
    },
  };
  const preparer = { prepare: vi.fn(async () => preparedTemplate) };
  const lifetimeReader = { read: vi.fn(async () => 21) };
  const service = new InitialNoOfferFallbackService(
    database as never,
    preparer as never,
    async () => "waba-1",
    () => now,
    log as never,
    lifetimeReader,
  );
  const proof = {
    expectedGeneration: recovery.generation,
    expectedBasketFingerprint: fingerprintRecoveryPricingBasket({
      shopId: recovery.shopId,
      checkoutRecoveryId: recovery.id,
      generation: recovery.generation,
      currency: recovery.currency,
      lineItems: recovery.lineItems,
    }),
    outreachEvaluation: readyEvaluation(
      recovery.shopId,
      attempt.id,
      recovery.lineItems,
    ),
  };
  const verifiedService = {
    prepare: (input: Parameters<InitialNoOfferFallbackService["prepare"]>[0]) =>
      service.prepare({ ...proof, ...input }),
  };
  return {
    service: verifiedService,
    rawService: service,
    database,
    preparer,
    log,
    lifetimeReader,
    recovery,
    attempt,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  outbound.inspectInitialOutreachAdmission.mockResolvedValue({
    kind: "absent",
  });
});

describe("InitialNoOfferFallbackService", () => {
  it.each(["Henry", null])(
    "uses the Woo checkout's captured first name %s in the initial fallback",
    async (firstName) => {
      const f = fixture();
      const recovery = {
        ...f.recovery,
        checkoutContactSnapshot: { firstName },
        customer: { firstName: "Dario" },
      };
      f.database.checkoutRecovery.findUnique.mockResolvedValueOnce(recovery);
      const result = await f.service.prepare({
        shopId: recovery.shopId,
        recoveryId: recovery.id,
        outreachAttemptId: f.attempt.id,
        trigger: "MERCHANT_MODE_NONE",
      });
      expect(result.kind).toBe("PREPARED");
      expect(f.preparer.prepare).toHaveBeenCalledWith(
        expect.objectContaining({ customerFirstName: firstName }),
      );
    },
  );

  it.each<InitialFallbackTrigger>([
    "MERCHANT_MODE_NONE",
    "NO_VERIFIED_PROMOTION",
    "AI_UNAVAILABLE",
    "MCP_UNAVAILABLE",
    "DISCOUNT_REVALIDATION_UNAVAILABLE",
    "DISCOUNT_INVALID_OR_INCOMPATIBLE",
    "PRICE_UNVERIFIABLE",
    "ALTERNATIVE_PRODUCT_UNVERIFIABLE",
    "IMAGE_UNAVAILABLE",
  ])(
    "prepares the same approved neutral TEXT path for trigger %s",
    async (trigger) => {
      const f = fixture();
      const result = await f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger,
      });

      expect(result).toMatchObject({
        kind: "PREPARED",
        trigger,
        prepared: preparedTemplate,
        send: {
          recoveryPromise: { kind: "NO_OFFER" },
          dynamicUrlButton: { index: 0, text: "token" },
        },
      });
      expect(f.preparer.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          shopId: "shop-1",
          senderWabaId: "waba-1",
          stage: "INITIAL",
          initialImageFirst: true,
          promotionTarget: "CHECKOUT",
          offerPresentation: "NO_OFFER",
          conversationLanguageTag: "fr-BE",
          merchantLanguageTag: "en-GB",
          customerFirstName: "Alice",
          shopName: { shopId: "shop-1", value: "shop.test" },
          checkout: expect.objectContaining({
            shopId: "shop-1",
            url: checkoutUrl,
          }),
          checkoutItems: { shopId: "shop-1", lineItems: f.recovery.lineItems },
        }),
      );
      expect(f.preparer.prepare.mock.calls[0]?.[0]).not.toHaveProperty(
        "verifiedOffer",
      );
      expect(f.preparer.prepare.mock.calls[0]?.[0]).not.toHaveProperty(
        "promotionalProduct",
      );
      expect(f.preparer.prepare.mock.calls[0]?.[0]).not.toHaveProperty(
        "productImage",
      );
    },
  );

  it("accepts the prepared IMAGE template for the no-offer reminder", async () => {
    const f = fixture();
    f.preparer.prepare.mockResolvedValueOnce({
      ...preparedTemplate,
      template: {
        ...preparedTemplate.template,
        components: [
          {
            type: "header",
            parameters: [
              {
                type: "image",
                image: { link: "https://cdn.example.com/image.jpg" },
              },
            ],
          },
          ...preparedTemplate.template.components,
        ],
      },
    });
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "MCP_UNAVAILABLE",
      }),
    ).resolves.toEqual({
      kind: "PREPARED",
      trigger: "MCP_UNAVAILABLE",
      prepared: expect.objectContaining({
        template: expect.objectContaining({
          components: expect.arrayContaining([
            expect.objectContaining({ type: "header" }),
          ]),
        }),
      }),
      send: expect.objectContaining({ recoveryPromise: { kind: "NO_OFFER" } }),
    });
  });

  it("uses the current checkout snapshot when catalogue evaluation is unavailable", async () => {
    const f = fixture();
    const recovery = {
      ...f.recovery,
      lineItems: f.recovery.lineItems.map((line) => ({
        ...line,
        productId: "gid://shopify/Product/1",
      })),
    };
    f.database.checkoutRecovery.findUnique.mockResolvedValueOnce(recovery);
    await expect(
      f.rawService.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "MCP_UNAVAILABLE",
        expectedGeneration: recovery.generation,
        expectedBasketFingerprint: fingerprintRecoveryPricingBasket({
          shopId: recovery.shopId,
          checkoutRecoveryId: recovery.id,
          generation: recovery.generation,
          currency: recovery.currency,
          lineItems: recovery.lineItems,
        }),
      }),
    ).resolves.toMatchObject({
      kind: "PREPARED",
      send: { recoveryPromise: { kind: "NO_OFFER" } },
    });
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { kind: "CHECKOUT_SNAPSHOT" },
        checkoutItems: { shopId: "shop-1", lineItems: recovery.lineItems },
      }),
    );
    expect(f.preparer.prepare.mock.calls[0]?.[0]).not.toHaveProperty(
      "outreachEvaluation",
    );
    expect(f.preparer.prepare.mock.calls[0]?.[0]?.initialProductImages).toEqual(
      [expect.objectContaining({ productId: "gid://shopify/Product/1" })],
    );
  });

  it("allows the saved basket's image when offer enrichment runs out of reads", async () => {
    const f = fixture();
    Object.assign(f.recovery.lineItems[0]!, { productId: "product-1" });
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "OUTREACH_BUDGET_EXHAUSTED",
        outreachEvaluation: undefined,
        expectedBasketFingerprint: fingerprintRecoveryPricingBasket({
          shopId: f.recovery.shopId,
          checkoutRecoveryId: f.recovery.id,
          generation: f.recovery.generation,
          currency: f.recovery.currency,
          lineItems: f.recovery.lineItems,
        }),
      }),
    ).resolves.toMatchObject({
      kind: "PREPARED",
      send: { recoveryPromise: { kind: "NO_OFFER" } },
    });
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: { kind: "CHECKOUT_SNAPSHOT" },
        checkoutItems: { shopId: "shop-1", lineItems: f.recovery.lineItems },
        initialProductImages: [
          expect.objectContaining({ productId: "product-1" }),
        ],
      }),
    );
  });

  it("blocks an empty or malformed saved basket before template preparation", async () => {
    const f = fixture();
    f.recovery.lineItems = [];
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "AI_UNAVAILABLE",
      }),
    ).resolves.toEqual({
      kind: "BLOCKED",
      reason: "CHECKOUT_ITEMS_UNAVAILABLE",
    });
    expect(f.preparer.prepare).not.toHaveBeenCalled();
  });

  it("keeps an ambiguous Belgian number on the English merchant fallback", async () => {
    const f = fixture();
    f.recovery.conversation.languageTag = "en-GB";
    f.recovery.conversation.languageSource = "MERCHANT_DEFAULT";
    const result = await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      trigger: "MERCHANT_MODE_NONE",
    });
    expect(result.kind).toBe("PREPARED");
    expect(f.preparer.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationLanguageTag: null,
        merchantLanguageTag: "en-GB",
        proactiveLanguageFallback: true,
      }),
    );
  });

  it.each([
    ["wrong shop", { shopId: "other-shop" }, "INELIGIBLE_RECOVERY"],
    ["terminal recovery", { status: "COMPLETED" }, "INELIGIBLE_RECOVERY"],
  ] as const)(
    "blocks %s without preparing a template",
    async (_label, recoveryPatch, reason) => {
      const f = fixture();
      Object.assign(f.recovery, recoveryPatch);
      await expect(
        f.service.prepare({
          shopId: "shop-1",
          recoveryId: "recovery-1",
          outreachAttemptId: "attempt-1",
          trigger: "MCP_UNAVAILABLE",
        }),
      ).resolves.toEqual({ kind: "BLOCKED", reason });
      expect(f.preparer.prepare).not.toHaveBeenCalled();
    },
  );

  it("blocks a cross-recovery or non-sequence-one attempt", async () => {
    const f = fixture();
    f.database.recoveryOutreachAttempt.findFirst.mockResolvedValueOnce({
      ...f.attempt,
      checkoutRecoveryId: "other-recovery",
      sequence: 2,
    } as never);
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "PRICE_UNVERIFIABLE",
      }),
    ).resolves.toEqual({ kind: "BLOCKED", reason: "INVALID_ATTEMPT" });
    expect(f.preparer.prepare).not.toHaveBeenCalled();
  });

  it("prepares neutral fallback for a canonically prepared unpermitted message", async () => {
    const f = fixture();
    outbound.inspectInitialOutreachAdmission.mockResolvedValueOnce({
      kind: "prepared",
      message: { id: "pending-message" },
    });
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "AI_UNAVAILABLE",
      }),
    ).resolves.toMatchObject({
      kind: "PREPARED",
      trigger: "AI_UNAVAILABLE",
      send: { recoveryPromise: { kind: "NO_OFFER" } },
    });
    expect(outbound.inspectInitialOutreachAdmission).toHaveBeenCalledWith({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
    });
    expect(f.preparer.prepare).toHaveBeenCalledOnce();
  });

  it("blocks when the independently approved no-offer template is unavailable", async () => {
    const f = fixture();
    f.preparer.prepare.mockResolvedValueOnce({
      outcome: "unavailable",
      reason: "NO_APPROVED_ASSIGNMENT",
      purpose: "INITIAL_NO_OFFER",
    } as never);
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "AI_UNAVAILABLE",
      }),
    ).resolves.toEqual({ kind: "BLOCKED", reason: "TEMPLATE_UNAPPROVED" });
    expect(
      f.database.checkoutRecoveryStatusHistory.create,
    ).toHaveBeenCalledWith({
      data: expect.objectContaining({
        checkoutRecoveryId: "recovery-1",
        fromStatus: "DETECTED",
        toStatus: "DETECTED",
        reason: "CONFIGURATION_BLOCKED",
        source: "INITIAL_NO_OFFER_FALLBACK",
        metadata: {
          outreachAttemptId: "attempt-1",
          fallbackReason: "NO_APPROVED_ASSIGNMENT",
        },
      }),
    });
  });

  it("logs and rethrows the original required-state error", async () => {
    const f = fixture();
    const failure = new Error("database failure");
    f.database.checkoutRecovery.findUnique.mockRejectedValueOnce(failure);
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "MCP_UNAVAILABLE",
      }),
    ).rejects.toBe(failure);
    expect(f.log.error).toHaveBeenCalledWith(
      "recovery_template.initial_fallback.failed",
      expect.objectContaining({
        sourceError: expect.objectContaining({ message: failure.message }),
        reason: "REQUIRED_STATE_UNAVAILABLE",
      }),
    );
  });

  it("emits the safe required-state source through Shared and rethrows the same error", async () => {
    const records: LogRecord[] = [];
    const logger = createLogger({
      serviceName: "moda-recovery-worker",
      environment: "test",
      sink: (record) =>
        records.push(JSON.parse(JSON.stringify(record)) as LogRecord),
    });
    const f = fixture(logger as Pick<StructuredLogger, "warn" | "error">);
    const cause = Object.assign(
      new Error("database unavailable for +447000111222"),
      { code: "P1001" },
    );
    const failure = Object.assign(
      new Error("fallback read failed for +447000111222"),
      {
        code: "P2034",
        clientVersion: "6.19.3",
        cause,
      },
    );
    f.database.checkoutRecovery.findUnique.mockRejectedValueOnce(failure);

    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "MCP_UNAVAILABLE",
      }),
    ).rejects.toBe(failure);

    expect(records).toContainEqual(
      expect.objectContaining({
        event: "recovery_template.initial_fallback.failed",
        level: "error",
        data: expect.objectContaining({
          reason: "REQUIRED_STATE_UNAVAILABLE",
          sourceError: expect.objectContaining({
            message: "fallback read failed for [REDACTED_PHONE]",
            code: "P2034",
            clientVersion: "6.19.3",
            cause: expect.objectContaining({
              message: "database unavailable for [REDACTED_PHONE]",
              code: "P1001",
            }),
          }),
        }),
      }),
    );
    expect(JSON.stringify(records)).not.toContain("+447000111222");
  });

  it("propagates actual missing lifetime configuration rather than converting it to a business refusal", async () => {
    const f = fixture();
    const failure = new CheckoutRecoveryLifetimePolicyUnavailableError(
      "missing",
    );
    f.lifetimeReader.read.mockRejectedValueOnce(failure);
    await expect(
      f.service.prepare({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        trigger: "AI_UNAVAILABLE",
      }),
    ).rejects.toBe(failure);
    expect(f.log.error).toHaveBeenCalledWith(
      "recovery_template.initial_fallback.failed",
      expect.objectContaining({
        sourceError: expect.objectContaining({ message: failure.message }),
        reason: "REQUIRED_STATE_UNAVAILABLE",
      }),
    );
  });
});

it("rejects a changed checkout generation before rendering a verified fallback", async () => {
  const f = fixture();
  const expectedGeneration = f.recovery.generation;
  const expectedBasketFingerprint = fingerprintRecoveryPricingBasket({
    shopId: f.recovery.shopId,
    checkoutRecoveryId: f.recovery.id,
    generation: expectedGeneration,
    currency: f.recovery.currency,
    lineItems: f.recovery.lineItems,
  });
  f.recovery.generation++;
  expect(
    await f.service.prepare({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      trigger: "NO_VERIFIED_PROMOTION",
      expectedGeneration,
      expectedBasketFingerprint,
      outreachEvaluation: readyEvaluation(),
    }),
  ).toEqual({ kind: "BLOCKED", reason: "INVALID_ATTEMPT" });
  expect(f.preparer.prepare).not.toHaveBeenCalled();
});

it("only retries remaining basket products after a late image refusal", async () => {
  const f = fixture();
  const product = { productId: "product-1", variantId: null };
  Object.assign(f.recovery.lineItems[0]!, product);
  f.recovery.lineItems.push({ ...f.recovery.lineItems[0]! });
  Object.assign(f.recovery.lineItems[1]!, { productId: "product-2" });
  const result = await f.service.prepare({
    shopId: "shop-1",
    recoveryId: "recovery-1",
    outreachAttemptId: "attempt-1",
    trigger: "IMAGE_UNAVAILABLE",
    expectedGeneration: f.recovery.generation,
    lateImageProduct: product,
    excludedImageProducts: [product],
    omitOutreachLogo: true,
  });
  expect(result.kind).toBe("PREPARED");
  expect(f.preparer.prepare).toHaveBeenCalledWith(
    expect.objectContaining({
      selection: { kind: "CHECKOUT_SNAPSHOT" },
      initialProductImages: [
        expect.objectContaining({ productId: "product-2" }),
      ],
      omitOutreachLogo: true,
    }),
  );
  expect(f.preparer.prepare.mock.calls[0]?.[0]).not.toHaveProperty(
    "productImage",
  );
});
