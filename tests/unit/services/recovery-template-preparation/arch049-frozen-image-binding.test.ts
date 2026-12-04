import { readyEvaluation } from "../../fixtures/initial-outreach-evaluation.js";
import { observedContentHash } from "../../../../src/services/meta-template-management/contracts.js";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { RecoveryTemplatePreparer } from "../../../../src/services/recovery-template-preparation/recovery-template-preparer.service.js";
import type {
  AssignedVariantRow,
  RecoveryTemplatePreparationInput,
  RecoveryTemplateRepository,
  RegistrationRow,
} from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";
import { templateSendFields } from "../../../../src/services/recovery-template-integration/prepared-template-send.js";
import { prepareAutomatedTemplateInput } from "../../../../src/services/conversation-moderation/automated-template-input.js";

// Copy of the ADMIN-002 checked-in prepared projection. This fixture must remain
// identical across repositories: an independent runtime hash, not a new compiler.
const adminVector = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/arch049-admin-media-header-projection.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  componentsSnapshot: unknown[];
  parameterBindingsSnapshot: Record<string, unknown>;
  submittedContentHash: string;
};
// The historical cross-repository vector is immutable. Runtime follow-up
// preparation uses a separate fixed projection with the mandatory basket slot.
const followUpVector = JSON.parse(
  readFileSync(
    new URL(
      "../../../fixtures/follow-up-media-header-projection.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as typeof adminVector;

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
    .join(",")}}`;
}
const hash = (components: unknown, bindings: unknown): string =>
  createHash("sha256")
    .update(
      stableJson({
        schemaVersion: 1,
        family: "META_RECOVERY",
        category: "MARKETING",
        components,
        parameterBindings: bindings,
      }),
      "utf8",
    )
    .digest("hex");
const now = new Date("2026-10-27T12:00:00Z");

function fixture(
  role: string = "LOGO",
  overrides: {
    bindings?: unknown;
    components?: unknown;
    digest?: string;
    stage?: "INITIAL" | "FOLLOW_UP";
    offer?: "NO_OFFER" | "CODE_OFFER";
  } = {},
) {
  const components = overrides.components ?? followUpVector.componentsSnapshot;
  const bindings = overrides.bindings ?? {
    ...followUpVector.parameterBindingsSnapshot,
    headerMediaRole: role,
  };
  const digest = overrides.digest ?? hash(components, bindings);
  const stage = overrides.stage ?? "FOLLOW_UP";
  const offer = overrides.offer ?? "NO_OFFER";
  const registration = {
    id: "reg-1",
    wabaId: "waba-1",
    providerTemplateName: "moda_arch049_media",
    providerLanguageCode: "en_US",
    providerTemplateId: "meta-1",
    category: "MARKETING",
    providerStatus: "APPROVED",
    submissionState: "SUBMITTED",
    failureCode: null,
    driftDetectedAt: null,
    lastObservedContentHash: observedContentHash(
      components as Parameters<typeof observedContentHash>[0],
    ),
    lastObservedCategory: "MARKETING",
    submittedContentHash: digest,
    componentsSnapshot: components,
    parameterBindingsSnapshot: bindings,
    locale: {
      id: "loc-1",
      languageTag: "en",
      providerLanguageCode: "en_US",
      status: "REVIEWED",
      contentHash: digest,
      definition: {
        id: "def-1",
        kind: "META_RECOVERY",
        purpose: stage,
        offerType: offer,
        status: "PUBLISHED",
        category: "MARKETING",
        providerTemplateName: "moda_arch049_media",
        publishedAt: now,
        retiredAt: null,
      },
    },
  } as RegistrationRow;
  const variant = {
    id: "variant-1",
    shopId: "shop-1",
    providerAccountId: "waba-1",
    purpose: `${stage}_${offer}`,
    languageTag: "en",
    providerLanguageCode: "en_US",
    providerTemplateName: "moda_arch049_media",
    providerTemplateId: "meta-1",
    status: "APPROVED",
    enabled: true,
    metaRegistrationId: "reg-1",
    metaRegistration: registration,
  } as AssignedVariantRow;
  return { variant, registration };
}

function setup(role: string, options: Parameters<typeof fixture>[1] = {}) {
  const { variant } = fixture(role, options);
  const readShopBrand = vi.fn(async () => null);
  const repository = {
    readCatalogue: vi.fn(async () => ({
      shop: { id: "shop-1", status: "ACTIVE", defaultLanguageTag: "en" },
      variants: [variant],
    })),
    readShopBrand,
  } satisfies RecoveryTemplateRepository;
  const resolveMedia = vi.fn(async (shopId: string, mediaRole: string) => ({
    shopId,
    role: mediaRole as "LOGO",
    kind: "R2_DERIVATIVE" as const,
    status: "READY" as const,
    httpsUrl: `https://media.modainteract.com/shop-brands/${shopId}/${mediaRole.toLowerCase()}/image.jpg`,
  }));
  const logger = { warn: vi.fn(), error: vi.fn() };
  const preparer = new RecoveryTemplatePreparer(
    repository,
    async () => "waba-1",
    resolveMedia,
    ["media.modainteract.com"],
    () => now,
    logger,
  );
  const stage = options?.stage ?? "FOLLOW_UP";
  const input: RecoveryTemplatePreparationInput = {
    shopId: "shop-1",
    senderWabaId: "waba-1",
    stage,
    offerPresentation: options.offer ?? "NO_OFFER",
    conversationLanguageTag: null,
    merchantLanguageTag: "en",
    ...(stage === "INITIAL" ? { promotionTarget: "CHECKOUT" as const } : {}),
    customerFirstName: "Alex",
    shopName: { shopId: "shop-1", value: "Example Shop" },
    checkoutItems: {
      shopId: "shop-1",
      lineItems: [{ title: "Saved item", quantity: 1 }],
    },
  };
  return { preparer, input, resolveMedia, readShopBrand, logger };
}

describe("ARCH-049 Admin frozen-image projection and BG006 pass-through", () => {
  it("matches the literal Admin SHA256 vector, including headerMediaRole", () => {
    expect(
      hash(
        adminVector.componentsSnapshot,
        adminVector.parameterBindingsSnapshot,
      ),
    ).toBe(adminVector.submittedContentHash);
  });

  it.each(["LOGO", "SQUARE_LOGO", "COVER_IMAGE"])(
    "prepares %s and leaves image unchanged at final-send input",
    async (role) => {
      const { preparer, input, resolveMedia, readShopBrand } = setup(role);
      const prepared = await preparer.prepare(input);
      expect(prepared.outcome).toBe("prepared");
      if (prepared.outcome !== "prepared") return;
      const link = `https://media.modainteract.com/shop-brands/shop-1/${role.toLowerCase()}/image.jpg`;
      expect(prepared.bindingFingerprint).toBe(prepared.submittedContentHash);
      expect(prepared.template.components).toEqual([
        { type: "header", parameters: [{ type: "image", image: { link } }] },
        {
          type: "body",
          parameters: [
            { type: "text", text: "Alex" },
            { type: "text", text: "Example Shop" },
            { type: "text", text: "1 × Saved item" },
          ],
        },
      ]);
      expect(resolveMedia).toHaveBeenCalledWith("shop-1", role);
      expect(readShopBrand).toHaveBeenCalledWith("shop-1");
      const sent = templateSendFields(prepared, { kind: "NO_OFFER" });
      const boundary = prepareAutomatedTemplateInput({
        ...sent,
        to: "+447400123456",
      });
      expect(boundary.providerInput.imageHeader).toEqual({ link });
      expect(boundary.providerInput.bodyParameters).toEqual([
        "Alex",
        "Example Shop",
        "1 × Saved item",
      ]);
      expect(boundary.providerInput.templateRegistration).toBeUndefined();
      expect(boundary.effectiveText).not.toContain(link);
    },
  );

  it("preserves the fixed follow-up LOGO fingerprint including the basket binding", async () => {
    expect(
      hash(
        followUpVector.componentsSnapshot,
        followUpVector.parameterBindingsSnapshot,
      ),
    ).toBe(followUpVector.submittedContentHash);
    const { preparer, input } = setup("LOGO", {
      digest: followUpVector.submittedContentHash,
    });
    const prepared = await preparer.prepare(input);
    expect(prepared.outcome).toBe("prepared");
    if (prepared.outcome === "prepared") {
      expect(prepared.bindingFingerprint).toBe(
        followUpVector.submittedContentHash,
      );
    }
  });

  it("rejects the unchanged historical projection without a checkout summary", async () => {
    const { preparer, input, resolveMedia } = setup("LOGO", {
      components: adminVector.componentsSnapshot,
      bindings: adminVector.parameterBindingsSnapshot,
      digest: adminVector.submittedContentHash,
    });
    expect(await preparer.prepare(input)).toMatchObject({
      outcome: "unavailable",
      reason: "DEFINITION_UNAVAILABLE",
    });
    expect(resolveMedia).not.toHaveBeenCalled();
  });

  function initialRequest(
    input: RecoveryTemplatePreparationInput,
  ): RecoveryTemplatePreparationInput {
    const offer =
      input.offerPresentation === "CODE_OFFER"
        ? {
            kind: "CODE_OFFER" as const,
            shopId: input.shopId,
            verified: true as const,
            verifiedAt: now,
            expiresAt: null,
            code: "SAVE10",
            description: "Verified discount",
          }
        : null;
    return {
      ...input,
      checkout: {
        shopId: input.shopId,
        url: "https://shop.example/checkout/checkout-1",
        lastExternalActivityAt: now,
        checkoutRecoveryLifetimeDays: 21,
        expiresAt: null,
        approvedHosts: ["shop.example"],
      },
      outreachEvaluation: readyEvaluation(
        input.shopId,
        "attempt-1",
        input.checkoutItems?.lineItems,
        offer,
      ),
      ...(offer ? { verifiedOffer: offer } : {}),
    };
  }

  it("accepts a no-offer IMAGE registration without an explicit promotion target", async () => {
    const { preparer, input, resolveMedia } = setup("COVER_IMAGE", {
      stage: "INITIAL",
    });
    expect(await preparer.prepare(initialRequest(input))).toMatchObject({
      outcome: "prepared",
      purpose: "INITIAL_NO_OFFER",
    });
    expect(resolveMedia).toHaveBeenCalledWith("shop-1", "COVER_IMAGE");
  });

  it.each([
    { target: undefined, approved: false },
    { target: "ALTERNATIVE_PRODUCT", approved: false },
    { target: "CHECKOUT", approved: true },
  ] as const)(
    "requires a matching frozen target for initial CODE_OFFER IMAGE ($target)",
    async ({ target, approved }) => {
      const { preparer, input, resolveMedia } = setup("COVER_IMAGE", {
        stage: "INITIAL",
        offer: "CODE_OFFER",
        components: [
          { type: "HEADER", format: "IMAGE" },
          {
            type: "BODY",
            text: "Hello {{1}} from {{2}}. Your basket: {{3}}. Use {{4}} to save.",
            example: {
              body_text: [["Alex", "Example Shop", "1 × Saved item", "SAVE10"]],
            },
          },
        ],
        bindings: {
          schemaVersion: 1,
          headerMediaRole: "COVER_IMAGE",
          ...(target === undefined ? {} : { promotionTarget: target }),
          header: [],
          body: [
            { position: 1, variable: "customer.firstName" },
            { position: 2, variable: "shop.name" },
            { position: 3, variable: "checkout.itemsSummary" },
            { position: 4, variable: "offer.code" },
          ],
          buttons: [],
        },
      });
      const result = await preparer.prepare(initialRequest(input));
      if (approved) {
        expect(result).toMatchObject({
          outcome: "prepared",
          purpose: "INITIAL_CODE_OFFER",
        });
        expect(resolveMedia).toHaveBeenCalledWith("shop-1", "COVER_IMAGE");
      } else {
        expect(result).toMatchObject({
          outcome: "unavailable",
          reason: "NO_APPROVED_ASSIGNMENT",
          purpose: "INITIAL_CODE_OFFER",
        });
        expect(resolveMedia).not.toHaveBeenCalled();
      }
    },
  );

  it("supports FOLLOW_UP without changing BG006 send semantics", async () => {
    const { preparer, input } = setup("COVER_IMAGE", { stage: "FOLLOW_UP" });
    const prepared = await preparer.prepare(input);
    expect(prepared).toMatchObject({
      outcome: "prepared",
      purpose: "FOLLOW_UP_NO_OFFER",
    });
    if (prepared.outcome === "prepared") {
      expect(
        templateSendFields(prepared, { kind: "NO_OFFER" }).imageHeader,
      ).toEqual({
        link: "https://media.modainteract.com/shop-brands/shop-1/cover_image/image.jpg",
      });
    }
  });

  it("fails closed for missing/unknown/mismatched/duplicate or tampered media role bindings", async () => {
    const {
      componentsSnapshot: components,
      parameterBindingsSnapshot: original,
    } = followUpVector;
    for (const bindings of [
      { header: [], body: original.body, buttons: [] },
      { ...original, headerMediaRole: "headerImage" },
      { ...original, headerMediaRole: "UNKNOWN" },
      {
        ...original,
        headerMediaRole: "LOGO",
        header: [{ position: 1, variable: "shop.name" }],
      },
      { ...original, headerMediaRole: "LOGO", schemaVersion: 2 },
      { ...original, headerMediaRole: "LOGO", extraMediaRole: "COVER_IMAGE" },
    ]) {
      const { preparer, input, resolveMedia } = setup("LOGO", {
        components,
        bindings,
      });
      expect(await preparer.prepare(input)).toMatchObject({
        outcome: "unavailable",
        reason: "BINDINGS_INVALID",
      });
      expect(resolveMedia).not.toHaveBeenCalled();
    }
    const mismatched = setup("LOGO", { digest: "f".repeat(64) });
    expect(await mismatched.preparer.prepare(mismatched.input)).toMatchObject({
      outcome: "unavailable",
      reason: "BINDING_FINGERPRINT_MISMATCH",
    });
    const text = setup("LOGO", {
      components: [
        { type: "HEADER", format: "TEXT", text: "Hello" },
        { type: "BODY", text: "Hi {{1}} {{2}} {{3}}" },
      ],
    });
    expect(await text.preparer.prepare(text.input)).toMatchObject({
      outcome: "unavailable",
      reason: "BINDINGS_INVALID",
    });
  });

  it("preserves a correctly frozen TEXT header and does not resolve image media", async () => {
    const components = [
      { type: "HEADER", format: "TEXT", text: "Hello {{1}}" },
      { type: "BODY", text: "Welcome {{1}}. Basket: {{2}}" },
    ];
    const bindings = {
      schemaVersion: 1,
      header: [{ position: 1, variable: "shop.name" }],
      body: [
        { position: 1, variable: "customer.firstName" },
        { position: 2, variable: "checkout.itemsSummary" },
      ],
      buttons: [],
    };
    const { preparer, input, resolveMedia } = setup("LOGO", {
      components,
      bindings,
    });
    expect(await preparer.prepare(input)).toMatchObject({
      outcome: "prepared",
      template: {
        components: [
          {
            type: "header",
            parameters: [{ type: "text", text: "Example Shop" }],
          },
          {
            type: "body",
            parameters: [
              { type: "text", text: "Alex" },
              { type: "text", text: "1 × Saved item" },
            ],
          },
        ],
      },
    });
    expect(resolveMedia).not.toHaveBeenCalled();
  });
});
