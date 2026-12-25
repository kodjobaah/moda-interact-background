import { createHash } from "node:crypto";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import { beforeEach, expect, it, vi } from "vitest";
import { observedContentHash } from "../../../src/services/meta-template-management/contracts.js";
import { readyEvaluation } from "../fixtures/initial-outreach-evaluation.js";

const database = vi.hoisted(() => ({
  checkoutRecovery: { findFirst: vi.fn(), findUnique: vi.fn() },
  shop: { findUnique: vi.fn() },
  shopBrand: { findUnique: vi.fn() },
  whatsAppTemplateVariant: { findMany: vi.fn() },
  whatsAppTemplateMetaRegistration: { findUnique: vi.fn() },
  whatsAppConversationWrapperActiveSlot: { findMany: vi.fn() },
  backgroundRuntimeConfig: { findUnique: vi.fn() },
}));
vi.mock("../../../src/lib/db.js", () => ({ default: database }));
vi.mock(
  "../../../src/services/platform-configuration/delivery-timeouts.js",
  async (load) => ({
    ...(await load<
      typeof import("../../../src/services/platform-configuration/delivery-timeouts.js")
    >()),
    readDeliveryTimeout: async () => 1000,
  }),
);
vi.mock(
  "../../../src/services/platform-configuration/consumers.js",
  async (load) => ({
    ...(await load<
      typeof import("../../../src/services/platform-configuration/consumers.js")
    >()),
    platformConsumerConfiguration: {
      read: async (key: string) => {
        if (key !== "messaging.sender")
          throw new Error("Unexpected configuration read");
        return {
          version: 1,
          value: {
            accessToken: "fixture-sender-token",
            phoneNumberId: "test-sender",
            businessAccountId: "waba-1",
          },
        };
      },
    },
  }),
);

import {
  previewInitialReminder,
  previewShopperReply,
} from "../../../src/commerce/studio-preview.js";

const shopId = "shop-1";
const recoveryId = "checkout-1";
const checkoutUrl = "https://shop.example/checkout/checkout-1";
const components = [
  { type: "HEADER" as const, format: "TEXT" as const, text: "Rowan Studio" },
  { type: "BODY" as const, text: "Your basket at {{1}} is ready: {{2}}" },
  {
    type: "BUTTONS" as const,
    buttons: [
      {
        type: "URL" as const,
        text: "Resume checkout",
        url: "https://relay.example/return?checkout={{1}}",
      },
    ],
  },
];
const bindings = {
  promotionTarget: "CHECKOUT",
  header: [],
  body: [
    { position: 1, variable: "shop.name" },
    { position: 2, variable: "checkout.itemsSummary" },
  ],
  buttons: [{ index: 0, subType: "url", variable: "checkout.url" }],
};
const contentHash = createHash("sha256")
  .update(
    canonicalJson({
      schemaVersion: 1,
      family: "META_RECOVERY",
      category: "MARKETING",
      components,
      parameterBindings: bindings,
    }),
  )
  .digest("hex");

beforeEach(() => vi.clearAllMocks());

it.each(["SHOPIFY", "WOOCOMMERCE"] as const)(
  "uses the recovery and messaging worker builders and captures both %s requests",
  async (platform) => {
    const product =
      platform === "SHOPIFY"
        ? {
            productId: "gid://shopify/Product/1",
            variantId: "gid://shopify/ProductVariant/2",
          }
        : { productId: "1", variantId: "2" };
    const brand = {
      brandName: "Rowan Studio",
      logoUrl: null,
      logoAltText: null,
      logoWidth: null,
      logoHeight: null,
      squareLogoUrl: null,
      squareLogoAltText: null,
      coverImageUrl: null,
    };
    const shop = {
      id: shopId,
      domain: "shop.example",
      platform,
      status: "ACTIVE",
      defaultLanguageTag: "en-GB",
      brand,
    };
    const customer = { id: "customer-1", shopId, firstName: "Maya" };
    const lineItems = [
      { ...product, title: "Cotton scarf", quantity: 2, price: "12.00" },
    ];
    const recovery = {
      id: recoveryId,
      shopId,
      shop,
      generation: 1,
      currency: "GBP",
      status: "DETECTED",
      checkoutUrl,
      lineItems,
      lastExternalActivityAt: new Date(Date.now() - 1000),
      expiredAt: null,
      customerId: customer.id,
      customer,
      checkoutContactSnapshot: null,
      conversation: null,
      outreachAttempts: [],
    };
    const registration = {
      id: "registration-1",
      wabaId: "waba-1",
      providerTemplateName: "approved_reminder",
      providerLanguageCode: "en_GB",
      providerTemplateId: "provider-1",
      category: "MARKETING",
      providerStatus: "APPROVED",
      submissionState: "SUBMITTED",
      failureCode: null,
      driftDetectedAt: null,
      lastObservedCategory: "MARKETING",
      lastObservedContentHash: observedContentHash(components),
      submittedContentHash: contentHash,
      componentsSnapshot: components,
      parameterBindingsSnapshot: bindings,
      locale: {
        id: "locale-1",
        languageTag: "en-GB",
        providerLanguageCode: "en_GB",
        status: "REVIEWED",
        contentHash,
        definition: {
          id: "definition-1",
          kind: "META_RECOVERY",
          purpose: "INITIAL",
          offerType: "NO_OFFER",
          status: "PUBLISHED",
          category: "MARKETING",
          providerTemplateName: "approved_reminder",
          publishedAt: new Date(Date.now() - 1000),
          retiredAt: null,
        },
      },
    };
    database.checkoutRecovery.findUnique.mockResolvedValue(recovery);
    database.checkoutRecovery.findFirst.mockResolvedValue(recovery);
    database.shop.findUnique.mockResolvedValue(shop);
    database.shopBrand.findUnique.mockResolvedValue(brand);
    database.backgroundRuntimeConfig.findUnique.mockResolvedValue({
      checkoutRecoveryLifetimeDays: 21,
    });
    database.whatsAppTemplateVariant.findMany.mockImplementation(
      async ({ where }) =>
        where.purpose === "INITIAL_NO_OFFER"
          ? [
              {
                id: "variant-1",
                shopId,
                providerAccountId: "waba-1",
                purpose: where.purpose,
                languageTag: "en-GB",
                providerLanguageCode: "en_GB",
                providerTemplateName: "approved_reminder",
                providerTemplateId: "provider-1",
                enabled: true,
                status: "APPROVED",
                metaRegistrationId: registration.id,
                metaRegistration: registration,
              },
            ]
          : [],
    );
    database.whatsAppTemplateMetaRegistration.findUnique.mockResolvedValue({
      localeId: registration.locale.id,
      componentsSnapshot: registration.componentsSnapshot,
      parameterBindingsSnapshot: registration.parameterBindingsSnapshot,
    });
    database.whatsAppConversationWrapperActiveSlot.findMany.mockResolvedValue(
      [],
    );

    const signal = new AbortController().signal;
    const evaluation = readyEvaluation(shopId, "preview-run", lineItems);
    evaluation.lines = evaluation.lines.map((line) => ({
      ...line,
      ...product,
      currentProduct: { ...line.currentProduct, ...product },
    }));
    const reminder = await previewInitialReminder({
      shopId,
      recoveryId,
      signal,
      evaluation,
    });
    if (reminder.kind === "refused") throw new Error(reminder.reason);
    expect(reminder).toMatchObject({
      kind: "ready",
      renderedText:
        "Rowan Studio\nYour basket at Rowan Studio is ready: 2 × Cotton scarf",
      buttonLabels: ["Resume checkout"],
      payload: {
        messaging_product: "whatsapp",
        type: "template",
        template: {
          name: "approved_reminder",
          language: { code: "en_GB" },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: "Rowan Studio" },
                { type: "text", text: "2 × Cotton scarf" },
              ],
            },
            {
              type: "button",
              sub_type: "url",
              index: "0",
              parameters: [
                { type: "text", text: encodeURIComponent(checkoutUrl) },
              ],
            },
          ],
        },
      },
    });
    expect(reminder).not.toHaveProperty("payload.to");
    expect(database.whatsAppTemplateVariant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ enabled: true, status: "APPROVED" }),
      }),
    );

    const replyText = "I can help with your basket.";
    const reply = await previewShopperReply({
      shopId,
      recoveryId,
      signal,
      conversationId: "preview-conversation",
      messageId: "preview-reply",
      languageTag: "en-GB",
      deadlineAt: Date.now() + 5000,
      commercePresentation: {
        envelope: {
          answerKind: "ANSWER",
          replyText,
          referralReason: null,
          evidenceIds: [],
          details: {},
          detectedLanguageTag: null,
          detectedLanguageConfidence: null,
        },
        verified: {
          schemaVersion: 1,
          locale: "en",
          disposition: "STANDARD",
          storeUrl: "https://shop.example",
          brandName: "Rowan Studio",
          products: [],
          optionFacts: [],
          productFacts: [],
          requiresShipping: null,
          policyUrl: null,
          includeNoVerifiedOffer: false,
        },
      },
    });
    expect(reply).toMatchObject({
      kind: "ready",
      body: expect.stringContaining(checkoutUrl),
      payloads: [
        {
          messaging_product: "whatsapp",
          type: "text",
          text: { body: expect.stringContaining(replyText) },
        },
      ],
    });
    expect(reply).not.toHaveProperty("payloads.0.to");
  },
);
