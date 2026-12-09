import { describe, expect, it, vi } from "vitest";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import {
  buildOutreachProductObjectKey,
  digestRecoveryOutreachCompositeIdentityV1,
  normalizeOutreachMerchantSite,
  outreachCompositeHash,
  outreachCompositeObjectKey,
  type RecoveryOutreachCompositeProvenanceV1,
} from "@modainteract/moda-interact-shared/commerce/presentation/node";
import type {
  FinalTemplateContext,
  FinalTemplateIdentity,
} from "../../../../src/services/recovery-template-integration/final-template-registration.service.js";
import { checkOutreachCompositeCurrent } from "../../../../src/services/recovery-product-media/outreach-composite-final-check.js";
import { prepareAutomatedTemplateInput } from "../../../../src/services/conversation-moderation/automated-template-input.js";
import { basketContainsOutreachProduct } from "../../../../src/services/recovery-product-media/outreach-composite-product.js";
import { resolveDeploymentEnvironmentName } from "../../../../src/runtime/deployment-environment.js";
import { templateProfile } from "../recovery-multipart/composite-profile.fixture.js";

const now = new Date("2026-12-04T08:00:00.000Z");
const hash = "a".repeat(64);
const publicOrigin = "https://media.example.com";
const bindings = {
  schemaVersion: 1,
  headerMediaRole: "OUTREACH_COMPOSITE",
  header: [],
  body: [
    "shop.name",
    "checkout.itemsSummary",
    "shop.websiteUrl",
    "checkout.url",
  ].map((variable, i) => ({ position: i + 1, variable })),
  buttons: [],
};

function fixture(
  platform: "SHOPIFY" | "WOOCOMMERCE",
  stage: "INITIAL" | "FOLLOW_UP",
  actor: "AUTOMATION" | "HUMAN" = "AUTOMATION",
) {
  const shopSite =
    platform === "SHOPIFY"
      ? "store.example.com"
      : "https://store.example.com/shop";
  const prepared = templateProfile();
  const common = {
    reference: {
      schemaVersion: 1,
      definitionId: "shared-1",
      localeId: "en-1",
      languageTag: "en",
      sourceHash: hash,
      contentHash: hash,
      prepared,
    },
    variables: {
      "shop.name": "Store",
      "shop.websiteUrl": `https://store.example.com`,
      "checkout.url": "https://store.example.com/checkout",
    },
    parameters: {
      header: [],
      body: [
        "Store",
        "1 × Coat",
        "https://store.example.com",
        "https://store.example.com/checkout",
      ],
    },
  };
  const product = {
    shopId: "shop-1",
    platform,
    checkoutRecoveryId: "recovery-1",
    outreachAttemptId: "attempt-1",
    generation: 4,
    productId: "30",
    variantId: "31",
    preparedAt: now.toISOString(),
    contentSha256: hash,
    byteLength: 1234,
    contentType: "image/jpeg" as const,
    width: 1125 as const,
    height: 600 as const,
    objectKey: buildOutreachProductObjectKey({
      platform,
      merchantSite: normalizeOutreachMerchantSite(shopSite)!,
      preparedAt: now,
      outreachAttemptId: "attempt-1",
      providerProductId: "30",
      providerVariantId: "31",
      contentSha256: hash,
    }),
  };
  const provenance: RecoveryOutreachCompositeProvenanceV1 = {
    schemaVersion: 1,
    rendererVersion: "RECOVERY_OUTREACH_COMPOSITE_V1",
    shopId: "shop-1",
    shopName: "Store",
    shopSite,
    platform,
    checkoutRecoveryId: "recovery-1",
    outreachAttemptId: "attempt-1",
    generation: 4,
    stage,
    offer: "NO_OFFER",
    registrationId: "registration-1",
    submittedContentHash: hash,
    commonReferenceHash: outreachCompositeHash(canonicalJson(common.reference)),
    product,
    logo: null,
    profile: prepared.compositeProfile,
    profileSha256: prepared.compositeProfileSha256,
    fontResourceSha256: hash,
    runtimeSha256: hash,
  };
  const objectKey = outreachCompositeObjectKey(provenance, hash);
  const image = {
    schemaVersion: 1 as const,
    kind: "RECOVERY_OUTREACH_COMPOSITE_IMAGE" as const,
    provenance,
    tenantSha256: outreachCompositeHash("shop-1"),
    renderIdentitySha256: digestRecoveryOutreachCompositeIdentityV1(provenance),
    publicOrigin,
    publicUrl: `${publicOrigin}/${objectKey}`,
    objectKey,
    contentSha256: hash,
    contentType: "image/jpeg" as const,
    byteLength: 3456,
    width: provenance.profile.canvasWidth,
    height: provenance.profile.withProductHeight,
  };
  const policy = {
    environment: resolveDeploymentEnvironmentName(),
    id: "config-1",
    version: 1,
  };
  const template: FinalTemplateIdentity = {
    shopId: "shop-1",
    senderWabaId: "waba-1",
    purpose: stage === "INITIAL" ? "INITIAL_NO_OFFER" : "FOLLOW_UP_NO_OFFER",
    variantId: "variant-1",
    registrationId: "registration-1",
    definitionId: "definition-1",
    providerTemplateId: "meta-1",
    providerTemplateName: "outreach",
    providerLanguageCode: "en_US",
    submittedContentHash: hash,
    bindingFingerprint: hash,
    commonLayout:
      common as unknown as FinalTemplateIdentity["commonLayout"] & {},
    outreachComposite: { image, policy },
  };
  const context: FinalTemplateContext = {
    conversationId: "conversation-1",
    recoveryId: "recovery-1",
    recipient: "15551234567",
    actor,
    ...(stage === "INITIAL" || actor === "HUMAN"
      ? { attemptId: "attempt-1" }
      : {}),
    parameters: { ...common.parameters, imageHeaderUrl: image.publicUrl },
  };
  const owner = {
    generation: 4,
    domain: shopSite,
    platform,
    lineItems: [
      { productId: "30", variantId: "31", quantity: 1, title: "Coat" },
    ],
  };
  const attempt = {
    id: "attempt-1",
    sequence: stage === "INITIAL" ? 1 : 2,
    trigger:
      stage === "INITIAL"
        ? "INITIAL"
        : actor === "HUMAN"
          ? "POST_WINDOW_FOLLOW_UP"
          : "NO_RESPONSE_FOLLOW_UP",
    initiatedBy: actor,
    initiationKey:
      actor === "HUMAN" ? "command-1" : "scheduled-no-response:recovery-1",
    recipient: "15551234567",
    status: "PENDING",
    outboundMessageId: null,
    sentAt: null,
  };
  const installation = { canonicalSiteUrl: shopSite, status: "ACTIVE" };
  const config = { id: policy.id, version: 1, value: { publicOrigin } };
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('"CheckoutRecovery"')) return [owner];
    if (sql.includes('woocommerce."WooCommerceInstallation"'))
      return [installation];
    if (sql.includes('"RecoveryOutreachAttempt"')) return [attempt];
    if (sql.includes('"PlatformConfiguration"')) return [config];
    throw new Error("Unexpected SQL");
  });
  const tx = { $queryRawUnsafe: query, $executeRawUnsafe: vi.fn() } as never;
  return { template, context, owner, attempt, config, installation, tx, query };
}

describe("proactive composite final permit", () => {
  it("preserves the verified image and template revision in the matching send receipt", () => {
    const { template, context } = fixture("SHOPIFY", "INITIAL");
    const image = template.outreachComposite!.image;
    const { effectiveText, providerInput } = prepareAutomatedTemplateInput({
      to: context.recipient,
      templateName: template.providerTemplateName,
      languageCode: template.providerLanguageCode,
      templateRegistration: template,
      imageHeader: { link: image.publicUrl },
    });
    expect(providerInput.imageHeader?.link).toBe(image.publicUrl);
    expect(JSON.parse(effectiveText)).toMatchObject({
      templateContentHash: template.submittedContentHash,
      outreachCompositeIdentity: image.renderIdentitySha256,
      outreachCompositeContent: image.contentSha256,
      outreachCompositeMedia: {
        origin: image.publicOrigin,
        objectKey: image.objectKey,
      },
    });
  });

  it.each(["SHOPIFY", "WOOCOMMERCE"] as const)(
    "accepts a product without a logo on %s at both proactive stages",
    async (platform) => {
      for (const stage of ["INITIAL", "FOLLOW_UP"] as const) {
        const f = fixture(platform, stage);
        expect(
          await checkOutreachCompositeCurrent(
            f.tx,
            f.template,
            bindings,
            f.context,
            now,
          ),
        ).toBe(true);
      }
    },
  );
  it("allows a claimed merchant follow-up only for its exact attempt", async () => {
    const f = fixture("SHOPIFY", "FOLLOW_UP", "HUMAN");
    const failures: string[] = [];
    expect(
      await checkOutreachCompositeCurrent(
        f.tx,
        f.template,
        bindings,
        f.context,
        now,
      ),
    ).toBe(true);
    expect(
      await checkOutreachCompositeCurrent(
        f.tx,
        f.template,
        bindings,
        { ...f.context, attemptId: "another-attempt" },
        now,
        (...checks) => failures.push(...checks),
      ),
    ).toBe(false);
    expect(failures).toEqual(["compositeAttemptMismatch"]);
  });
  it("rejects wrong image link before database reads", async () => {
    const f = fixture("SHOPIFY", "INITIAL");
    f.context.parameters!.imageHeaderUrl =
      "https://media.example.com/different.jpg";
    expect(
      await checkOutreachCompositeCurrent(
        f.tx,
        f.template,
        bindings,
        f.context,
        now,
      ),
    ).toBe(false);
    expect(f.query).not.toHaveBeenCalled();
  });
  it("rejects a changed generation, basket pair, installation, claim or media policy", async () => {
    for (const mutate of [
      (f: ReturnType<typeof fixture>) => {
        f.owner.generation++;
      },
      (f: ReturnType<typeof fixture>) => {
        f.owner.lineItems[0]!.variantId = "different";
      },
      (f: ReturnType<typeof fixture>) => {
        f.installation.status = "REVOKED";
      },
      (f: ReturnType<typeof fixture>) => {
        f.attempt.initiationKey = "different";
      },
      (f: ReturnType<typeof fixture>) => {
        f.config.version++;
      },
    ]) {
      const f = fixture("WOOCOMMERCE", "FOLLOW_UP");
      mutate(f);
      expect(
        await checkOutreachCompositeCurrent(
          f.tx,
          f.template,
          bindings,
          f.context,
          now,
        ),
      ).toBe(false);
    }
  });
  it("requires a positive quantity and an exact product and variant", () => {
    const pair = { productId: "30", variantId: "31" };
    expect(
      basketContainsOutreachProduct([{ ...pair, quantity: 1 }], pair),
    ).toBe(true);
    for (const line of [
      { ...pair, quantity: 0 },
      { ...pair, quantity: 1.1 },
      { ...pair, quantity: 1, variantId: null },
      { ...pair, quantity: 1, productId: "other" },
    ]) {
      expect(basketContainsOutreachProduct([line], pair)).toBe(false);
    }
  });
});
