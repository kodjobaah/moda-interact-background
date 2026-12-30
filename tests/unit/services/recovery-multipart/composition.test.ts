import { profiles, templateProfile } from "./composite-profile.fixture.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  CommerceProductSchema,
  exampleFinal,
} from "@modainteract/moda-interact-shared/commerce";
import {
  findRecoveryReplyBasketPhoto,
  recoveryReplyBodyParts,
  verifyCommerceProductFacts,
  type PreparedWrapper,
  type WrapperSlot,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import { ConversationWrapperService } from "../../../../src/services/conversation-wrappers/service.js";
import { composeAiOutbound } from "../../../../src/services/conversation-wrappers/compose-ai-outbound.js";
import { HumanWrapperPreparationService } from "../../../../src/services/recovery-conversation/human-wrapper-preparation.service.js";
import {
  digest,
  stableJson,
} from "../../../../src/services/conversation-wrappers/projection.js";
import {
  requireFrozenMultipart,
  humanMultipartMessageId,
} from "../../../../src/services/recovery-multipart/frozen.js";
import { prepareFrozenCommonReply } from "../../../../src/services/recovery-multipart/preparation.js";
import { prepareCompositeReply } from "../../../../src/services/recovery-multipart/composite.js";
import { humanCommonLayoutApplicationKey } from "../../../../src/services/recovery-multipart/common-layout.js";
import { verifiedReadyConversationBrandImage } from "../../../../src/services/shop-brand-media-runtime/resolver.js";
type CompositeProductPreparer = NonNullable<
  NonNullable<NonNullable<ConstructorParameters<typeof ConversationWrapperService>[0]>["compositeDependencies"]>["product"]
>;
const checkout = "https://shop.example/checkouts/current";
const prepared: PreparedWrapper = {
  schemaVersion: 1,
  family: "MODA_CONVERSATION_WRAPPER",
  responseSlot: "response.body",
  header: [
    { kind: "text", value: "Custom hello " },
    { kind: "variable", name: "shop.name" },
    { kind: "text", value: "\nCustom site " },
    { kind: "variable", name: "shop.websiteUrl" },
  ],
  body: [{ kind: "responseSlot", name: "response.body" }],
  footer: [],
  conditionals: [
    {
      when: "checkout.available",
      tokens: [
        { kind: "text", value: "\nCustom basket footer\n" },
        { kind: "variable", name: "checkout.url" },
      ],
    },
  ],
};
function harness(
  profile?: (typeof profiles)[number],
  maxDeliveryParts?: number,
) {
  const sourcePrepared = profile
    ? { ...prepared, ...templateProfile(profile) }
    : prepared;
  const slot: WrapperSlot = {
    audience: "SHARED",
    definitionId: "definition",
    editVersion: 7,
    definition: {
      id: "definition",
      kind: "MODA_CONVERSATION_WRAPPER",
      audience: "SHARED",
      status: "PUBLISHED",
      sourceLanguageTag: "en",
      astSchemaVersion: 1,
      sourceHash: digest("source"),
      publishedAt: new Date(),
      retiredAt: null,
      createdByAdminId: "admin",
      locales: [
        {
          id: "locale",
          languageTag: "en",
          providerLanguageCode: null,
          status: "SOURCE_SAVED",
          localeAst: { schemaVersion: 1, prepared: sourcePrepared },
          contentHash: digest(stableJson(sourcePrepared)),
          reviewedAt: null,
          reviewedByAdminId: null,
        },
      ],
    },
  };
  const context = {
    conversationId: "conversation",
    shopId: "shop",
    conversationLanguageTag: "en",
    merchantLanguageTag: "en",
    checkoutAvailable: true,
    variables: {
      "shop.name": "Saved Shop",
      "shop.websiteUrl": "https://shop.example",
      "checkout.url": checkout,
    },
    recoveryShopHeader: {
      schemaVersion: 1 as const,
      shopId: "shop",
      name: "Saved Shop",
      websiteUrl: "https://shop.example",
    },
  };
  const logoResolver = vi.fn(async () => null);
  const repository = {
    loadContext: vi.fn(async () => context),
    loadSlots: vi.fn(async () => [slot]),
  };
  const image = {
    schemaVersion: 1 as const,
    shopId: "shop",
    productId: "selected",
    variantId: null,
    publicUrl: "https://media.example/product.jpg",
    objectKey: `conversation-products/v1/${"a".repeat(64)}/${"b".repeat(64)}/${"c".repeat(64)}.jpg`,
    contentSha256: "c".repeat(64),
    contentType: "image/jpeg" as const,
    byteLength: 100,
    width: 1125 as const,
    height: 600 as const,
  };
  const mediaDependencies = {
    readShopBrandPublicMediaConfiguration: vi.fn(async () => ({
      publicOrigin: "https://media.example",
      bucketName: "media-bucket",
    })),
    readR2Configuration: vi.fn(async () => ({
      endpoint: "https://fixture.r2.cloudflarestorage.com",
      accessKeyId: "fixture",
      secretAccessKey: "fixture",
    })),
    prepareConversationProductImage: vi.fn(async () => ({
      kind: "READY" as const,
      image,
      stage: "READY" as const,
      durationMs: 1,
    })),
  };
  const service = new ConversationWrapperService({
    repository,
    logoResolver,
    mediaDependencies: mediaDependencies as never,
    readReplyExecutionLimits: async () => ({
      modelSteps: 12,
      remoteCalls: 10,
      ...(maxDeliveryParts !== undefined ? { maxDeliveryParts } : {}),
    }),
  });
  return {
    slot,
    context,
    service,
    repository,
    logoResolver,
    mediaDependencies,
    image,
  };
}
function presentation(
  replyText: string,
  imageUrl: string | null = "https://merchant.example/image.jpg",
) {
  const pair = { productId: "selected", variantId: null };
  const product = CommerceProductSchema.parse({
    ...pair,
    title: "Verified Product",
    observedAt: new Date().toISOString(),
    imageUrl,
    url: null,
    available: true,
    unitPrice: null,
    currency: null,
    productType: null,
    vendor: null,
  });
  const facts = verifyCommerceProductFacts([pair], [product]);
  if (facts.kind !== "verified") throw Error("fixture");
  return {
    envelope: {
      ...exampleFinal,
      answerKind: "ANSWER" as const,
      referralReason: null,
      replyText,
      details: { productDetailSelections: [pair] },
    },
    verified: {
      schemaVersion: 1 as const,
      brandName: "Saved Shop",
      locale: "en" as const,
      disposition: "PRODUCT_DETAILS" as const,
      storeUrl: "https://shop.example",
      products: [],
      productFacts: facts.productFacts,
      optionFacts: [],
      requiresShipping: null,
      policyUrl: null,
      includeNoVerifiedOffer: false,
    },
    verifiedProducts: {
      shopId: "shop",
      platform: "SHOPIFY" as const,
      products: [product],
    },
    deadlineAt: Date.now() + 15000,
  };
}
describe("one saved common recovery source production composition", () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each([1, 2])(
    "keeps the basket photo when it fits the saved limit of %i parts",
    async (limit) => {
      const { service, mediaDependencies } = harness(undefined, limit);
      const answer = "Verified Product is available.";
      const result = await service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "message",
        source: "AI",
        responseBody: answer,
        basketProduct: presentation(answer).verifiedProducts,
        mediaDeadlineAt: Date.now() + 15_000,
      });
      expect(result.kind).toBe("rendered");
      if (result.kind !== "rendered") throw new Error("reply not rendered");
      expect(result.multipartPlan?.parts).toEqual([
        {
          role: "ANSWER",
          plan: {
            schemaVersion: 1,
            kind: "CTA_URL",
            image: expect.objectContaining({ shopId: "shop" }),
            body: answer,
            footer: "https://shop.example",
            checkoutUrl: checkout,
            buttonLabel: "Return to checkout",
          },
        },
      ]);
      expect(mediaDependencies.prepareConversationProductImage).toHaveBeenCalledOnce();
    },
  );
  it("keeps the photo and answer when the ordered reply has no branding profile", async () => {
    const { service } = harness();
    const answer = "Verified Product is available.";
    const result = await service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: answer,
      commercePresentation: presentation(answer),
    });
    if (result.kind !== "rendered") throw new Error("reply not rendered");
    expect(result.multipartPlan?.parts).toMatchObject([
      {
        role: "ANSWER",
        plan: { kind: "CTA_URL", body: result.commonLayout!.boundaries.body, footer: "https://shop.example", checkoutUrl: checkout },
      },
    ]);
  });
  it("keeps the complete fallback basket with a basket photo", async () => {
    const { service, mediaDependencies } = harness(profiles[0]);
    const basket =
      "Saved basket snapshot\n1 × Verified Product\n1 × Beanie\n1 × Album";
    const result = await service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: basket,
      basketProduct: presentation("Verified Product").verifiedProducts,
      mediaDeadlineAt: Date.now() + 15000,
    });
    expect(result.kind).toBe("rendered");
    if (result.kind !== "rendered") return;
    expect(result.body).toContain(basket);
    expect(
      result.multipartPlan?.parts.filter(
        (part) => part.plan.kind === "CTA_URL",
      ),
    ).toHaveLength(1);
    expect(
      mediaDependencies.prepareConversationProductImage,
    ).toHaveBeenCalledOnce();
  });
  it("sends AI text with the current approved layout only once", async () => {
    const { service } = harness();
    const input = {
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI" as const,
      responseBody: "I couldn't verify the minimum spend.",
    };
    const prepared = await service.renderConversationResponse(input);
    if (prepared.kind !== "rendered" || !prepared.commonLayout)
      throw Error("fixture");

    const reply = presentation(prepared.body, null);
    const rendered = await service.renderConversationResponse({
      ...input,
      responseBody: prepared.body,
      commercePresentation: {
        ...reply,
        envelope: { ...reply.envelope, details: {} },
        verified: {
          ...reply.verified,
          disposition: "STANDARD",
          productFacts: [],
        },
      },
    });
    expect(rendered).toMatchObject({
      kind: "rendered",
      body: prepared.body,
      commonLayout: prepared.commonLayout,
      multipartPlan: prepared.multipartPlan,
    });

    const { header, footer } = prepared.commonLayout.boundaries;
    await expect(
      service.renderConversationResponse({
        ...input,
        responseBody: header + prepared.body + footer,
      }),
    ).resolves.toMatchObject({
      kind: "rendered",
      body: prepared.body,
      commonLayout: prepared.commonLayout,
      multipartPlan: prepared.multipartPlan,
    });
    await expect(
      service.renderConversationResponse({
        ...input,
        source: "HUMAN",
        responseBody: prepared.body,
      }),
    ).resolves.toMatchObject({ kind: "rejected", reason: "PREPARED_INVALID" });
  });

  it.each(["AI", "HUMAN"] as const)(
    "uses the custom source for %s and appends the footer only to the answer",
    async (source) => {
      const f = harness(),
        answer = "  Keep my URL https://other.example/x\nAnd trailing bytes.  ";
      const result = await f.service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "message",
        source,
        responseBody: answer,
      });
      expect(result.kind).toBe("rendered");
      if (result.kind !== "rendered") throw Error("fixture");
      expect(result.commonLayout?.boundaries.body).toBe(answer);
      expect(result.body).toBe(
        result.commonLayout!.boundaries.header +
          answer +
          result.commonLayout!.boundaries.footer,
      );
      expect(result.body).toContain("Custom hello Saved Shop");
      expect(result.body).not.toContain("──────────");
      expect(result.multipartPlan?.parts).toMatchObject([
        { role: "ANSWER", plan: { kind: "TEXT", body: `Saved Shop\n\n${answer}\n\nhttps://shop.example\n${checkout}` } },
      ]);
      if (source === "HUMAN") {
        const service = new HumanWrapperPreparationService(f.service);
        expect(
          await service.prepare({
            id: "message",
            conversationId: "conversation",
            kind: "HUMAN_TEXT",
            textBody: answer,
            mediaReceipt: {
              sourceKind: "HUMAN_COMMAND",
              sourceId: "message",
              shopId: "shop",
              conversationId: "conversation",
              inboundVersion: 1,
              controlRevision: 1,
              firstPair: null,
            },
          }),
        ).toMatchObject({
          kind: "prepared",
          application: { commonLayout: result.commonLayout },
        });
      }
    },
  );
  it.each([false, true])(
    "keeps the photo and complete answer within the message limits (long: %s)",
    async (long) => {
      const f = harness(),
        answer = long
          ? "A complete answer. ".repeat(80).trimEnd()
          : "Grounded product answer.";
      const result = await f.service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "message",
        source: "AI",
        responseBody: long
          ? `${answer}\n\n**Shop:** https://shop.example  \n**Return to your checkout:** ${checkout}`
          : answer,
        basketProduct: presentation(answer).verifiedProducts,
        mediaDeadlineAt: Date.now() + 15_000,
      });
      expect(result.kind).toBe("rendered");
      if (result.kind !== "rendered") throw Error("fixture");
      expect(result.multipartPlan!.parts).toMatchObject(
        long
          ? [
              { role: "PRODUCT", plan: { kind: "IMAGE", image: f.image, body: "" } },
              { role: "ANSWER", plan: { kind: "TEXT", body: `${answer}\n\nShop: https://shop.example\nReturn to your checkout:\n${checkout}` } },
            ]
          : [
              { role: "ANSWER", plan: { kind: "CTA_URL", image: f.image, body: answer, footer: "https://shop.example", checkoutUrl: checkout } },
            ],
      );
      if (long) {
        const { exactCommonDecomposition } = await import(
          "../../../../src/services/recovery-multipart/common-decomposition.js"
        );
        const [photo, reply] = result.multipartPlan!.parts;
        if (!photo || !reply || reply.plan.kind !== "TEXT" || !result.commonLayout)
          throw Error("expected photo and text");
        const savedAnswer = `${answer}\n\nhttps://shop.example\n${checkout}`;
        const savedPlan: typeof result.multipartPlan = {
          ...result.multipartPlan!,
          parts: [photo, { role: "ANSWER", plan: { ...reply.plan, body: savedAnswer } }],
        };
        expect(exactCommonDecomposition(savedPlan, result.commonLayout)).toBe(true);
        expect(exactCommonDecomposition({
          ...savedPlan,
          parts: [photo, { role: "ANSWER", plan: { ...reply.plan, body: savedAnswer.replace(checkout, "https://other.example/checkout") } }],
        }, result.commonLayout)).toBe(false);
      }
      expect(
        f.mediaDependencies.prepareConversationProductImage,
      ).toHaveBeenCalledOnce();
    },
  );
  it("missing first product image keeps complete answer and does not substitute another product", async () => {
    const f = harness();
    const result = await f.service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: "No photo answer",
      commercePresentation: presentation("No photo answer", null),
    });
    expect(result).toMatchObject({
      kind: "rendered",
      multipartPlan: {
        parts: [
          { role: "ANSWER", plan: { kind: "TEXT" } },
        ],
      },
    });
    expect(
      f.mediaDependencies.prepareConversationProductImage,
    ).not.toHaveBeenCalled();
  });
  it.each([true, false])("tries another basket image after media fails (usable: %s)", async (ready) => {
    const f = harness(undefined, 2);
    const answer = "Keep every part of the model answer. ".repeat(34).trim();
    const base = presentation(answer, null);
    const unavailable = {
      kind: "OMITTED" as const,
      reason: "SOURCE_UNAVAILABLE" as const,
      stage: "SOURCE" as const,
      durationMs: 1,
    };
    // Exercise real media validation by simulating failures at the image loader.
    const prepareImage = vi.fn(async (input: { source: { productId: string } }) =>
      ready && input.source.productId === "selected"
        ? f.mediaDependencies.prepareConversationProductImage()
        : unavailable);
    const service = new ConversationWrapperService({
      repository: f.repository,
      logoResolver: f.logoResolver,
      readReplyExecutionLimits: async () => ({ modelSteps: 12, remoteCalls: 10, maxDeliveryParts: 2 }),
      mediaDependencies: { ...f.mediaDependencies, prepareConversationProductImage: prepareImage } as never,
    });
    const result = await service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: answer,
      commercePresentation: {
        ...base,
        envelope: { ...base.envelope, details: {} },
        verified: { ...base.verified, disposition: "STANDARD", productFacts: [] },
        productPairs: [],
        findBasketPhoto: (attempt, options) => findRecoveryReplyBasketPhoto({
          shopId: "shop", shopDomain: "shop.example", platform: "WOOCOMMERCE",
          savedAt: "2026-12-27T00:00:00Z",
          basket: ["broken", "selected"].map((productId) => ({
            productId, imageUrl: `https://shop.example/${productId}.jpg`,
          })),
        }, attempt, { ...options, random: () => 0.99 }),
      },
    });
    expect(result.kind).toBe("rendered");
    if (result.kind !== "rendered") return;
    expect(prepareImage.mock.calls.map(([input]) => input.source.productId)).toEqual(["broken", "selected"]);
    expect(result.multipartPlan?.parts.map(({ plan }) => plan.kind)).toEqual(ready ? ["IMAGE", "TEXT"] : ["TEXT"]);
    expect(result.body).toContain(answer);
    expect(result.body).toContain(checkout);
    expect(result.basketPhoto?.products[0]?.productId).toBe(ready ? "selected" : undefined);
  });
  it("actual AI adapter validates common provenance and replay never re-resolves source/media", async () => {
    const f = harness(),
      input = {
        conversationId: "conversation",
        messageId: "message",
        generatedResponse: "Original",
      };
    const first = await composeAiOutbound(f.service, input);
    expect(first).toMatchObject({
      kind: "ready",
      commonLayout: { schemaVersion: 2 },
    });
    const result = await f.service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: "Original",
    });
    if (result.kind !== "rendered") throw Error("fixture");
    f.repository.loadContext.mockRejectedValue(Error("no new reads"));
    expect(
      await f.service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "message",
        source: "AI",
        responseBody: "Original",
        previousApplication: result,
      }),
    ).toMatchObject({ ...result, replayed: true });
  });
  it("a corrupted shared layout sends verified text without applying a legacy override", async () => {
    const f = harness();
    f.slot.definition.locales[0]!.contentHash = "0".repeat(64);
    const override = {
      ...f.slot,
      audience: "AI",
      definition: { ...f.slot.definition, audience: "AI" },
    } as WrapperSlot;
    f.repository.loadSlots.mockResolvedValue([f.slot, override]);
    expect(
      await f.service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "message",
        source: "AI",
        responseBody: "Answer",
      }),
    ).toMatchObject({
      kind: "no-wrapper",
      body: expect.stringContaining("Answer"),
      recoveryCheckoutUrl: checkout,
    });
    expect(f.logoResolver).not.toHaveBeenCalled();
  });
  it("records the specific wrapper-body refusal without logging the reply", async () => {
    const f = harness();
    const warn = vi.fn();
    const service = new ConversationWrapperService({
      repository: f.repository,
      logger: { warn } as never,
    });
    const responseBody = "Confidential reply\u0000invalid";
    expect(
      await service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "message",
        source: "AI",
        responseBody,
      }),
    ).toEqual({ kind: "rejected", reason: "PREPARED_INVALID" });
    expect(warn).toHaveBeenCalledWith(
      "conversation_wrapper.common_preparation_refused",
      {
        conversationId: "conversation",
        messageIdentity: "message",
        source: "AI",
        definitionId: "definition",
        localeId: "locale",
        stage: "WRAPPER_BODY",
        reason: "INVALID_INPUT",
      },
    );
  });
  it("freezes only exact full-body/current receipt and rejects tampered authored component", async () => {
    const f = harness();
    const r = await f.service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: "Exact answer",
    });
    if (r.kind !== "rendered" || !r.commonLayout || !r.multipartPlan)
      throw Error("fixture");
    const source = prepareFrozenCommonReply({
      common: r.commonLayout,
      preparation: {
        plan: r.multipartPlan,
        policyRef: null,
        receipt: {
          sourceKind: "MESSAGE",
          sourceId: "message",
          shopId: "shop",
          conversationId: "conversation",
          inboundVersion: 1,
          controlRevision: 2,
          firstPair: null,
        },
      },
      messageId: "message",
      recoveryId: "recovery",
      recipient: "447400123456",
      sender: { providerAccountId: "account", providerPhoneNumberId: "phone" },
      command: null,
      now: new Date(),
    });
    expect(requireFrozenMultipart(source)).toEqual(source);
    expect(() =>
      prepareFrozenCommonReply({
        ...source,
        common: r.commonLayout,
        preparation: {
          plan: {
            ...r.multipartPlan,
            parts: [
              r.multipartPlan.parts[0]!,
              {
                role: "ANSWER",
                plan: {
                  schemaVersion: 1,
                  kind: "TEXT",
                  body: r.commonLayout.boundaries.footer,
                },
              },
            ],
          },
          policyRef: null,
          receipt: source.receipt,
        },
        recipient: source.recipient,
        now: new Date(),
      }),
    ).toThrow();
  });
});

describe("published recovery reply with branded header", () => {
  afterEach(() => vi.unstubAllEnvs());
  function fixture() {
    const f = harness(profiles[0]);
    const logo = verifiedReadyConversationBrandImage({
      shopId: "shop",
      domain: "shop.example",
      role: "LOGO",
      publicOrigin: new URL("https://media.example/"),
      whatsAppMedia: {
        schemaVersion: 1,
        roles: {
          LOGO: {
            source: {
              url: "https://source.example/logo.png",
              generation: 3,
              fingerprint: `sha256:${"b".repeat(64)}`,
            },
            work: { status: "READY" },
            ready: {
              sourceGeneration: 3,
              sourceFingerprint: `sha256:${"b".repeat(64)}`,
              objectKey: `shop-brands/shop.example/logo/sha256-${"a".repeat(64)}.jpg`,
              contentType: "image/jpeg",
              width: 1125,
              height: 600,
              sizeBytes: 42000,
              contentSha256: "a".repeat(64),
              verifiedAt: "2026-11-12T09:02:00Z",
            },
          },
        },
      },
    })!;
    f.logoResolver.mockResolvedValue({
      image: logo,
      policyRef: {
        environment: "test",
        key: "shopBrand.publicMedia",
        id: "policy",
        version: 1,
        publicOrigin: "https://media.example",
      },
    } as never);
    const prepare = vi.fn(
      async (
        input: import("@modainteract/moda-interact-shared/commerce/presentation/node").RecoveryCompositePreparationInputV2,
      ) => {
        const tenantSha256 = digest(input.provenance.shopId),
          renderIdentitySha256 = (
            await import("@modainteract/moda-interact-shared/commerce/presentation")
          ).digestRecoveryCompositeRenderIdentityV2(input.provenance, digest),
          contentSha256 = "d".repeat(64),
          objectKey = `conversation-composites/v2/${tenantSha256}/${renderIdentitySha256}/${contentSha256}.jpg`;
        return {
          kind: "READY" as const,
          image: {
            schemaVersion: 2 as const,
            provenance: input.provenance,
            tenantSha256,
            renderIdentitySha256,
            publicOrigin: input.publicOrigin,
            publicUrl: `${input.publicOrigin}/${objectKey}`,
            objectKey,
            contentSha256,
            contentType: "image/jpeg" as const,
            byteLength: 200,
            width: 1125 as const,
            height: input.product ? (900 as const) : (300 as const),
          },
          stage: "READY" as const,
          durationMs: 1,
          textBounds: { width: 100, height: 50 },
        };
      },
    );
    const prepareProduct = vi.fn<CompositeProductPreparer>(async (input) => {
          const image = {
            ...f.image,
            ...input.displayedPairs[0],
            publicUrl: `https://media.example/${f.image.objectKey}`,
          };
          return {
            plan: {
              schemaVersion: 1 as const,
              kind: "IMAGE" as const,
              body: input.body,
              image,
            },
            mediaStage: "READY",
            durationMs: 1,
          };
    });
    const service = new ConversationWrapperService({
      repository: f.repository,
      logoResolver: f.logoResolver,
      readReplyExecutionLimits: async () => ({
        modelSteps: 12,
        remoteCalls: 10,
      }),
      compositeDependencies: {
        prepare,
        settings: f.mediaDependencies.readShopBrandPublicMediaConfiguration,
        credentials: f.mediaDependencies.readR2Configuration,
        product: prepareProduct,
      },
    });
    return { ...f, service, prepare, prepareProduct };
  }
  async function render(
    f: ReturnType<typeof fixture>,
    source: "AI" | "HUMAN",
    product = false,
    answer = "Exact authored answer",
  ) {
    const result = await f.service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: source === "HUMAN" ? "command" : "message",
      source,
      responseBody: answer,
      mediaDeadlineAt: Date.now() + 15000,
      ...(product ? { commercePresentation: presentation(answer) } : {}),
    });
    if (result.kind !== "rendered") throw Error("fixture");
    return result;
  }
  async function renderLegacyHuman(f: ReturnType<typeof fixture>) {
    const reply = await render(f, "HUMAN");
    const common = reply.commonLayout!;
    const legacy = await prepareCompositeReply({
      common,
      conversationId: "conversation",
      messageIdentity: "command",
      bodyParts: recoveryReplyBodyParts(common.boundaries, undefined, 3),
      deadlineAt: Date.now() + 15_000,
    }, {
      prepare: f.prepare,
      logoResolver: f.logoResolver,
      settings: f.mediaDependencies.readShopBrandPublicMediaConfiguration,
      credentials: f.mediaDependencies.readR2Configuration,
    });
    if (!legacy) throw new Error("Expected a saved legacy reply fixture");
    return {
      ...reply,
      applicationKey: humanCommonLayoutApplicationKey({
        commandId: "command",
        conversationId: "conversation",
        shopId: "shop",
        slotEditVersion: reply.slotEditVersion,
        textBody: common.boundaries.body,
        body: reply.body,
        receipt: common,
        composite: { plan: legacy.plan, receipt: legacy.receipt, policyRef: legacy.policy },
      }),
      multipartPlan: legacy.plan,
      compositeReceipt: legacy.receipt,
      brandMediaPolicy: legacy.policy,
    };
  }
  it("freezes the branded product photo, complete answer and checkout button together", async () => {
    const f = fixture();
    const result = await render(f, "AI", true);
    expect(result.multipartPlan!.parts).toMatchObject([
      {
        role: "ANSWER",
        plan: {
          kind: "CTA_URL",
          image: { productId: "selected" },
          body: result.commonLayout!.boundaries.body,
          footer: "https://shop.example",
          checkoutUrl: checkout,
        },
      },
    ]);
    expect(f.prepareProduct).toHaveBeenCalledWith(expect.objectContaining({
      branding: { shopName: "Saved Shop", logo: expect.any(Object) },
    }));
    const frozen = prepareFrozenCommonReply({
      common: result.commonLayout!,
      preparation: {
        plan: result.multipartPlan!,
        policyRef: null,
        receipt: {
          sourceKind: "MESSAGE",
          sourceId: "message",
          shopId: "shop",
          conversationId: "conversation",
          inboundVersion: 1,
          controlRevision: 2,
          firstPair: { productId: "selected", variantId: null },
        },
      },
      messageId: "message",
      recoveryId: "recovery",
      recipient: "447400123456",
      sender: { providerAccountId: "account", providerPhoneNumberId: "phone" },
      command: null,
      now: new Date(),
    });
    expect(requireFrozenMultipart(frozen)).toEqual(frozen);
  });
  it.each(["AI", "HUMAN"] as const)(
    "keeps the links after the answer for a branded %s reply",
    async (source) => {
      const f = fixture();
      const locale = f.slot.definition.locales[0]!,
        saved = { ...prepared, ...templateProfile(profiles[0]) };
      saved.header = [
        { kind: "text", value: "Shop: " },
        { kind: "variable", name: "shop.name" },
        { kind: "text", value: "\n──────────" },
      ];
      saved.conditionals = [
        {
          when: "checkout.available",
          tokens: [
            { kind: "text", value: "Website: " },
            { kind: "variable", name: "shop.websiteUrl" },
            { kind: "text", value: "\nCheckout:\n" },
            { kind: "variable", name: "checkout.url" },
          ],
        },
      ];
      locale.localeAst = { schemaVersion: 1, prepared: saved };
      locale.contentHash = digest(stableJson(saved));
      const basketProduct = { productId: "basket-item", variantId: null, title: "Basket item", imageUrl: "https://shop.example/photo.jpg" };
      f.repository.loadContext.mockResolvedValue({
        ...f.context,
        recoveryBasket: { basket: [basketProduct], savedAt: new Date().toISOString(), shopId: "shop", shopDomain: "shop.example", platform: "WOOCOMMERCE" },
      });
      const result = await render(f, source, source === "AI");
      const productId = source === "HUMAN" ? basketProduct.productId : "selected";
      expect(result.multipartPlan!.parts).toMatchObject([{
        role: "ANSWER",
        plan: { kind: "CTA_URL", image: { productId }, body: result.commonLayout!.boundaries.body, footer: "https://shop.example", checkoutUrl: checkout },
      }]);
      expect(f.prepareProduct).toHaveBeenCalledWith(expect.objectContaining({
        branding: { shopName: "Saved Shop", logo: expect.any(Object) },
      }));
      const sourceId = source === "HUMAN" ? "command" : "message";
      const frozen = prepareFrozenCommonReply({
        common: result.commonLayout!,
        preparation: {
          plan: result.multipartPlan!,
          ...(result.compositeReceipt ? { compositeReceipt: result.compositeReceipt } : {}),
          policyRef: result.brandMediaPolicy ?? null,
          receipt: {
            sourceKind: source === "HUMAN" ? "HUMAN_COMMAND" : "MESSAGE",
            sourceId,
            shopId: "shop",
            conversationId: "conversation",
            inboundVersion: 1,
            controlRevision: 2,
            firstPair: { productId, variantId: null },
          },
        },
        messageId:
          source === "HUMAN" ? humanMultipartMessageId(sourceId) : sourceId,
        recoveryId: "recovery",
        recipient: "447400123456",
        sender: {
          providerAccountId: "account",
          providerPhoneNumberId: "phone",
        },
        command:
          source === "HUMAN" ? { id: sourceId, leaseToken: "lease" } : null,
        now: new Date(),
      });
      expect(requireFrozenMultipart(frozen)).toEqual(frozen);
      if (source === "HUMAN") {
        expect(result.basketPhoto?.products.map(({ productId }) => productId)).toEqual([productId]);
        const answer = "Preserve the complete merchant reply. ".repeat(40).trimEnd();
        const longReply = await render(f, "HUMAN", false, answer);
        expect(longReply.multipartPlan?.parts).toMatchObject([
          { role: "PRODUCT", plan: { kind: "IMAGE", image: { productId } } },
          { role: "ANSWER", plan: { kind: "TEXT", body: expect.stringContaining(answer) } },
        ]);
        expect(longReply.multipartPlan?.parts.at(-1)?.plan.body).toContain(checkout);
      }
    },
  );
  it.each(["SHOPIFY", "WOOCOMMERCE"] as const)(
    "retains a verified %s product under the shop name when the logo is unavailable",
    async (platform) => {
      const f = harness(profiles[0]);
      const p = presentation("Verified recommendation");
      const r = await f.service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "message",
        source: "AI",
        responseBody: "Verified recommendation",
        mediaDeadlineAt: Date.now() + 15000,
        commercePresentation: {
          ...p,
          verifiedProducts: { ...p.verifiedProducts, platform },
        },
      });
      if (r.kind !== "rendered" || !r.commonLayout || !r.multipartPlan)
        throw Error("fixture");
      expect(r.compositeReceipt).toBeUndefined();
      expect(r.brandMediaPolicy).toBeUndefined();
      expect(r.multipartPlan.parts).toMatchObject([
        {
          role: "ANSWER",
          plan: { kind: "CTA_URL", image: f.image, body: r.commonLayout.boundaries.body, footer: "https://shop.example", checkoutUrl: checkout },
        },
      ]);
      expect(f.mediaDependencies.prepareConversationProductImage).toHaveBeenCalledWith(
        expect.objectContaining({ branding: { shopName: "Saved Shop", logo: null } }),
      );
      expect(
        f.mediaDependencies.prepareConversationProductImage,
      ).toHaveBeenCalledOnce();
      const source = prepareFrozenCommonReply({
        common: r.commonLayout,
        preparation: {
          plan: r.multipartPlan,
          policyRef: null,
          receipt: {
            sourceKind: "MESSAGE",
            sourceId: "message",
            shopId: "shop",
            conversationId: "conversation",
            inboundVersion: 1,
            controlRevision: 2,
            firstPair: { productId: "selected", variantId: null },
          },
        },
        messageId: "message",
        recoveryId: "recovery",
        recipient: "447400123456",
        sender: {
          providerAccountId: "account",
          providerPhoneNumberId: "phone",
        },
        command: null,
        now: new Date(),
      });
      expect(requireFrozenMultipart(source)).toEqual(source);
    },
  );
  it("uses a name-only branded photo when the logo cannot be resolved", async () => {
    const f = fixture();
    f.logoResolver.mockRejectedValueOnce(new Error("Logo unavailable"));
    const result = await render(f, "AI", true);
    expect(result.multipartPlan!.parts[0]!.plan.kind).toBe("CTA_URL");
    expect(f.prepareProduct).toHaveBeenCalledWith(expect.objectContaining({
      branding: { shopName: "Saved Shop", logo: null },
    }));
  });
  it("never uses a prepared image for a different or unverified product", async () => {
    const f = harness(profiles[0]);
    f.mediaDependencies.prepareConversationProductImage.mockResolvedValueOnce({
      kind: "READY",
      image: { ...f.image, productId: "different" },
      stage: "READY",
      durationMs: 1,
    });
    const r = await f.service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: "Verified recommendation",
      commercePresentation: presentation("Verified recommendation"),
      mediaDeadlineAt: Date.now() + 15000,
    });
    if (r.kind !== "rendered") throw Error("fixture");
    expect(r.multipartPlan!.parts).toMatchObject([
      {
        role: "ANSWER",
        plan: { kind: "TEXT", body: `Saved Shop\n\n${r.commonLayout!.boundaries.body}\n\nhttps://shop.example\n${checkout}` },
      },
    ]);
  });
  it.each([null, false])(
    "preserves the complete rich DETAIL shipping answer rather than briefly rewriting it (%s)",
    async (requiresShipping) => {
      const f = fixture(),
        reply =
          "Shipping costs could not be verified. Preserve this required qualification. " +
          "Complete grounded answer. ".repeat(14),
        p = presentation(reply);
      const rich = {
        ...p,
        envelope: {
          ...p.envelope,
          details: {
            ...p.envelope.details,
            responseDisposition: "SHIPPING_INFORMATION_UNVERIFIED",
            shippingInformationSelection: { productId: null, variantId: null },
          },
        },
        verified: { ...p.verified, requiresShipping },
      };
      const r = await f.service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "message",
        source: "AI",
        responseBody: reply,
        mediaDeadlineAt: Date.now() + 15000,
        commercePresentation: rich,
      });
      if (r.kind !== "rendered") throw Error("fixture");
      expect(r.commonLayout!.boundaries.body).toBe(reply);
      expect(r.commonLayout!.boundaries.footer.endsWith(checkout)).toBe(true);
      expect(r.body).toContain("Preserve this required qualification.");
      expect(r.presentedPairs).toEqual([
        { productId: "selected", variantId: null },
      ]);
    },
  );
  it.each(["AI", "HUMAN"] as const)(
    "preserves the full %s answer beyond the image-caption limit",
    async (source) => {
      const f = fixture();
      const answer = "😀".repeat(1100);
      const result = await render(f, source, false, answer);
      expect(result.commonLayout!.boundaries.body).toBe(answer);
      expect(result.multipartPlan!.parts.map(({ role }) => role)).toEqual(["ANSWER"]);
      expect(result.multipartPlan!.parts.at(-1)!.plan.body).toBe(
        `Saved Shop\n\n${answer}\n\nhttps://shop.example\n${checkout}`,
      );
    },
  );
  it.each(["overflow", "logo", "expired"])(
    "keeps the text header and full answer when branding is omitted (%s)",
    async (reason) => {
      const f = fixture();
      if (reason === "logo") f.logoResolver.mockResolvedValue(null);
      if (reason === "overflow")
        f.prepare.mockResolvedValueOnce({
          kind: "OMITTED",
          reason: "HEADER_OVERFLOW",
          stage: "TRANSFORM",
          durationMs: 1,
        } as never);
      const r = await f.service.renderConversationResponse({
        conversationId: "conversation",
        messageIdentity: "command",
        source: "HUMAN",
        responseBody: "Full answer",
        mediaDeadlineAt: reason === "expired" ? Date.now() - 1 : Date.now() + 15_000,
      });
      if (r.kind !== "rendered") throw Error("fixture");
      expect(r.multipartPlan!.parts).toEqual([
        { role: "ANSWER", plan: { schemaVersion: 1, kind: "TEXT", body: `Saved Shop\n\nFull answer\n\nhttps://shop.example\n${checkout}` } },
      ]);
      expect(f.prepare).not.toHaveBeenCalled();
    },
  );
  it("reuses the ordered reply without repeating media preparation", async () => {
    const f = fixture(),
      p = presentation("Exact authored answer");
    const first = await f.service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: "Exact authored answer",
      mediaDeadlineAt: Date.now() + 15000,
      commercePresentation: p,
    });
    if (first.kind !== "rendered") throw Error("fixture");
    const r = await f.service.renderConversationResponse({
      conversationId: "conversation",
      messageIdentity: "message",
      source: "AI",
      responseBody: "Exact authored answer",
      commercePresentation: p,
      previousApplication: first,
    });
    expect(r).toEqual({ ...first, replayed: true });
    expect(f.prepareProduct).toHaveBeenCalledOnce();
  });
  it("keeps checkout-footer application policy in Background while Shared binds alternate supplied parts safely", async () => {
    const f = fixture(),
      r = await renderLegacyHuman(f),
      part = r.multipartPlan!.parts[0]!.plan;
    if (part.kind !== "COMPOSITE_IMAGE" || part.image.schemaVersion !== 2)
      throw Error("V2 fixture");
    const { compositeTrustedContextV2 } =
      await import("../../../../src/services/recovery-multipart/composite.js");
    const trusted = compositeTrustedContextV2(
      r.compositeReceipt,
      r.commonLayout!,
      r.brandMediaPolicy!,
      null,
    )!;
    const alternateFooter = "\nMachine-safe alternate footer",
      alternate = {
        ...trusted,
        body: trusted.answerText + alternateFooter,
        footerText: alternateFooter,
        logicalBody:
          trusted.provenance.headerText + trusted.answerText + alternateFooter,
      };
    const shared =
      await import("@modainteract/moda-interact-shared/commerce/presentation");
    const plan = shared.buildRecoveryCompositeMultipartDeliveryPlanV2(
      {
        plan: shared.buildRecoveryCompositeImagePlanV2(
          { image: part.image, trusted: alternate },
          digest,
        ),
        trusted: alternate,
      },
      digest,
    );
    expect(plan.parts[0]!.plan.body).toBe(trusted.answerText + alternateFooter);
    const { exactCommonDecomposition } =
      await import("../../../../src/services/recovery-multipart/common-decomposition.js");
    expect(
      exactCommonDecomposition(plan, {
        ...r.commonLayout!,
        boundaries: { ...r.commonLayout!.boundaries, footer: alternateFooter },
      }),
    ).toBe(false);
  });
  it("refuses obsolete fixed-composite receipt instead of decoding a second composite format", async () => {
    const f = fixture(),
      r = await renderLegacyHuman(f);
    const { readCompositeReceipt } =
      await import("../../../../src/services/recovery-multipart/composite.js");
    expect(
      readCompositeReceipt({
        schemaVersion: 1,
        logo: r.compositeReceipt!.logo,
        product: null,
        verifiedProducts: null,
        factsSha256: digest("null"),
        fontAssetSha256: "9".repeat(64),
        output: { contentSha256: "d".repeat(64), byteLength: 200 },
      }),
    ).toBeNull();
  });
  it("rejects self-consistent HUMAN output+receipt replacement retaining the original immutable application key", async () => {
    const f = fixture(),
      r = await renderLegacyHuman(f);
    const { readFrozenHumanBody, currentHumanWrapperMatches } =
      await import("../../../../src/services/recovery-conversation/human-prepared-command.service.js");
    const { compositeTrustedContextV2 } =
      await import("../../../../src/services/recovery-multipart/composite.js");
    const {
      buildRecoveryCompositeImagePlanV2,
      buildRecoveryCompositeMultipartDeliveryPlanV2,
    } =
      await import("@modainteract/moda-interact-shared/commerce/presentation");
    const receipt = {
      sourceKind: "HUMAN_COMMAND" as const,
      sourceId: "command",
      shopId: "shop",
      conversationId: "conversation",
      inboundVersion: 1,
      controlRevision: 2,
      firstPair: null,
    };
    const evidence = {
      schemaVersion: 1,
      outcome: "RENDERED",
      audience: "SHARED",
      wrapperDefinitionId: r.wrapperDefinitionId,
      localeId: r.localeId,
      slotEditVersion: r.slotEditVersion,
      applicationKey: r.applicationKey,
      contentHash: r.contentHash,
      bodySha256: digest(r.body),
      recoveryCheckoutUrl: checkout,
      recoveryShopHeader: r.commonLayout,
      multipartPreparation: {
        plan: r.multipartPlan!,
        policyRef: r.brandMediaPolicy!,
        receipt,
        compositeReceipt: r.compositeReceipt!,
      },
    };
    const row = {
      kind: "HUMAN_TEXT",
      conversationId: "conversation",
      textBody: "Exact authored answer",
      preparedTextBody: r.body,
      preparedWrapperEvidence: evidence,
      preparedAt: new Date(),
    };
    expect(readFrozenHumanBody(row, row.textBody, "command", "shop").kind).toBe(
      "frozen",
    );
    const changedSelection = structuredClone(evidence);
    if (
      changedSelection.multipartPreparation.compositeReceipt.schemaVersion !== 2
    )
      throw Error("V2 fixture");
    changedSelection.multipartPreparation.compositeReceipt.templateReferenceHash =
      "f".repeat(64);
    expect(
      readFrozenHumanBody(
        { ...row, preparedWrapperEvidence: changedSelection },
        row.textBody,
        "command",
        "shop",
      ),
    ).toEqual({ kind: "refused", reason: "prepared_invalid" });
    const changed = structuredClone(evidence),
      image = structuredClone(r.multipartPlan!.parts[0]!.plan);
    if (image.kind !== "COMPOSITE_IMAGE") throw Error("fixture");
    image.image.contentSha256 = "f".repeat(64);
    image.image.objectKey = image.image.objectKey.replace(
      /[^/]+\.jpg$/,
      "f".repeat(64) + ".jpg",
    );
    image.image.publicUrl =
      image.image.publicOrigin + "/" + image.image.objectKey;
    changed.multipartPreparation.compositeReceipt.output.contentSha256 =
      image.image.contentSha256;
    const trusted = compositeTrustedContextV2(
      changed.multipartPreparation.compositeReceipt,
      r.commonLayout!,
      r.brandMediaPolicy!,
      null,
    )!;
    changed.multipartPreparation.plan =
      buildRecoveryCompositeMultipartDeliveryPlanV2(
        {
          plan: buildRecoveryCompositeImagePlanV2(
            { image: image.image, trusted },
            digest,
          ),
          trusted,
        },
        digest,
      );
    // Structurally/provenance-consistent, but never the original HUMAN application.
    expect(
      readFrozenHumanBody(
        { ...row, preparedWrapperEvidence: changed },
        row.textBody,
        "command",
        "shop",
      ),
    ).toEqual({ kind: "refused", reason: "prepared_invalid" });
    const tx = { $queryRawUnsafe: vi.fn() };
    expect(
      await currentHumanWrapperMatches(
        tx as never,
        r.body,
        changed,
        new Date(),
        {
          commandId: "command",
          conversationId: "conversation",
          textBody: row.textBody,
          shopId: "shop",
        },
      ),
    ).toBe(false);
    expect(tx.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});
