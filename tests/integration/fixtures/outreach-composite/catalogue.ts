import { randomUUID } from "node:crypto";
import type { PrismaClient, Prisma } from "@prisma/client";
import type {
  CommonRecoveryLayoutReference,
  PreparedWrapper,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import { observedContentHash } from "../../../../src/services/meta-template-management/contracts.js";
import {
  digest,
  stableJson,
} from "../../../../src/services/conversation-wrappers/projection.js";
import { templateProfile } from "../../../unit/services/recovery-multipart/composite-profile.fixture.js";
import type {
  RecoveryStage,
  VerifiedOfferPresentation,
} from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";
export const offers = ["NO_OFFER", "CODE_OFFER", "AUTOMATIC_OFFER"] as const;
export const stages = ["INITIAL", "FOLLOW_UP"] as const;
export const publicOrigin = "https://outreach-media.p6-fixture.net";
export const bucketName = "outreach-test";
const json = (v: unknown): Prisma.InputJsonValue =>
  JSON.parse(JSON.stringify(v));
/** Synthetic reviewed definitions, not evidence of actual Meta approval. */
export async function seedCatalogue(db: PrismaClient, wabaId: string) {
  const suffix = randomUUID().replaceAll("-", "");
  const admin = await db.platformAdmin.create({
    data: { email: `${suffix}@example.test`, role: "SUPER_ADMIN" },
  });
  const definitions: string[] = [];
  const registrations: string[] = [];
  const prepared: PreparedWrapper = {
    schemaVersion: 1,
    family: "MODA_CONVERSATION_WRAPPER",
    responseSlot: "response.body",
    ...templateProfile(),
    header: [
      { kind: "text", value: "Shop: " },
      { kind: "variable", name: "shop.name" },
    ],
    body: [{ kind: "responseSlot", name: "response.body" }],
    footer: [],
    conditionals: [
      {
        when: "checkout.available",
        tokens: [
          { kind: "text", value: "\nVisit our shop:\n" },
          { kind: "variable", name: "shop.websiteUrl" },
          { kind: "text", value: "\nReturn to your checkout:\n" },
          { kind: "variable", name: "checkout.url" },
        ],
      },
    ],
  };
  const oldSlot = await db.whatsAppConversationWrapperActiveSlot.findUnique({
    where: { audience: "SHARED" },
  });
  const common = await db.whatsAppTemplateDefinition.create({
    data: {
      kind: "MODA_CONVERSATION_WRAPPER",
      audience: "SHARED",
      sourceLanguageTag: "en",
      astSchemaVersion: 1,
      sourceHash: digest(suffix),
      status: "PUBLISHED",
      publishedAt: new Date(),
      createdByAdminId: admin.id,
    },
  });
  definitions.push(common.id);
  const locale = await db.whatsAppTemplateLocale.create({
    data: {
      definitionId: common.id,
      languageTag: "en",
      status: "SOURCE_SAVED",
      contentHash: digest(stableJson(prepared)),
      localeAst: json({ schemaVersion: 1, prepared }),
    },
  });
  const reference: CommonRecoveryLayoutReference = {
    schemaVersion: 1,
    definitionId: common.id,
    localeId: locale.id,
    languageTag: "en",
    sourceHash: common.sourceHash,
    contentHash: locale.contentHash!,
    prepared,
  };
  await db.whatsAppConversationWrapperActiveSlot.upsert({
    where: { audience: "SHARED" },
    create: {
      audience: "SHARED",
      definitionId: common.id,
      updatedByAdminId: admin.id,
      editVersion: 1,
    },
    update: {
      definitionId: common.id,
      updatedByAdminId: admin.id,
      editVersion: { increment: 1 },
    },
  });
  const key = { environment: "test", key: "shopBrand.publicMedia" };
  const previousPolicy = await db.platformConfiguration.findUnique({
    where: { environment_key: key },
  });
  const policy = await db.platformConfiguration.upsert({
    where: { environment_key: key },
    create: { ...key, value: { publicOrigin, bucketName } },
    update: { value: { publicOrigin, bucketName }, version: { increment: 1 } },
  });
  const runtime = await db.backgroundRuntimeConfig.upsert({
    where: { id: "default" },
    create: {},
    update: {},
  });
  async function register(
    stage: RecoveryStage,
    offer: VerifiedOfferPresentation,
    image: boolean,
  ) {
    const name = `p6_${stage.toLowerCase()}_${offer.toLowerCase()}_${image ? "image" : "text"}_${suffix.slice(0, 12)}`;
    const body = ["shop.name", "checkout.itemsSummary"];
    let copy = "Shop: {{1}}. Your basket contains {{2}}.";
    if (offer === "CODE_OFFER") {
      body.push("offer.code");
      copy += " Use code {{3}}.";
    }
    if (offer === "AUTOMATIC_OFFER") {
      body.push("offer.description");
      copy += " Offer: {{3}}.";
    }
    body.push("shop.websiteUrl", "checkout.url");
    copy += `\nVisit our shop:\n{{${body.length - 1}}}\nReturn to your checkout:\n{{${body.length}}}`;
    // End the Meta BODY with fixed text (provider syntax, not a synthetic URL suffix).
    copy += "\nReply to this message if you need help.";
    const components = [
      ...(image ? [{ type: "HEADER", format: "IMAGE" }] : []),
      { type: "BODY", text: copy },
      { type: "FOOTER", text: "Reply STOP to opt out." },
    ];
    const bindings = {
      promotionTarget: "CHECKOUT",
      ...(image
        ? { schemaVersion: 1, headerMediaRole: "OUTREACH_COMPOSITE" }
        : {}),
      header: [],
      body: body.map((variable, index) => ({ position: index + 1, variable })),
      buttons: [],
    };
    const contentHash = digest(
      stableJson({
        schemaVersion: 1,
        family: "META_RECOVERY",
        category: "MARKETING",
        components,
        parameterBindings: bindings,
      }),
    );
    const definition = await db.whatsAppTemplateDefinition.create({
      data: {
        kind: "META_RECOVERY",
        purpose: stage,
        offerType: offer,
        providerTemplateName: name,
        category: "MARKETING",
        sourceLanguageTag: "en",
        astSchemaVersion: 1,
        sourceHash: digest(name),
        status: "PUBLISHED",
        publishedAt: new Date(),
        createdByAdminId: admin.id,
      },
    });
    definitions.push(definition.id);
    const locale = await db.whatsAppTemplateLocale.create({
      data: {
        definitionId: definition.id,
        languageTag: "en",
        providerLanguageCode: "en_US",
        status: "REVIEWED",
        contentHash,
        reviewedAt: new Date(),
        reviewedByAdminId: admin.id,
        localeAst: json({ authoring: { commonLayout: reference } }),
      },
    });
    const registration = await db.whatsAppTemplateMetaRegistration.create({
      data: {
        localeId: locale.id,
        wabaId,
        providerTemplateName: name,
        providerLanguageCode: "en_US",
        category: "MARKETING",
        componentsSnapshot: json(components),
        parameterBindingsSnapshot: json(bindings),
        submittedContentHash: contentHash,
        providerTemplateId: String(
          BigInt(`0x${randomUUID().replaceAll("-", "").slice(0, 20)}`),
        ),
        submissionState: "SUBMITTED",
        providerStatus: "APPROVED",
        lastReconciledAt: new Date(),
        lastObservedCategory: "MARKETING",
        lastObservedContentHash: observedContentHash(
          components as Parameters<typeof observedContentHash>[0],
        ),
      },
    });
    registrations.push(registration.id);
    return { stage, offer, image, name, registration, components };
  }
  const templates = [];
  for (const stage of stages)
    for (const offer of offers)
      for (const image of [true, false])
        templates.push(await register(stage, offer, image));
  return {
    reference,
    policy,
    runtime,
    templates,
    async assign(shopId: string) {
      await db.whatsAppTemplateVariant.createMany({
        data: templates.map((t) => ({
          shopId,
          providerAccountId: wabaId,
          purpose: `${t.stage}_${t.offer}`,
          languageTag: "en",
          providerLanguageCode: "en_US",
          providerTemplateName: t.name,
          providerTemplateId: t.registration.providerTemplateId,
          metaRegistrationId: t.registration.id,
          enabled: true,
          status: "APPROVED" as const,
        })),
      });
    },
    async close() {
      await db.whatsAppTemplateVariant.deleteMany({
        where: { metaRegistrationId: { in: registrations } },
      });
      await db.whatsAppTemplateMetaRegistration.deleteMany({
        where: { id: { in: registrations } },
      });
      if (oldSlot)
        await db.whatsAppConversationWrapperActiveSlot.update({
          where: { audience: "SHARED" },
          data: {
            definitionId: oldSlot.definitionId,
            updatedByAdminId: oldSlot.updatedByAdminId,
            editVersion: { increment: 1 },
          },
        });
      else
        await db.whatsAppConversationWrapperActiveSlot.delete({
          where: { audience: "SHARED" },
        });
      await db.whatsAppTemplateLocale.deleteMany({
        where: { definitionId: { in: definitions } },
      });
      await db.whatsAppTemplateDefinition.deleteMany({
        where: { id: { in: definitions } },
      });
      await db.platformAdmin.delete({ where: { id: admin.id } });
      if (previousPolicy)
        await db.platformConfiguration.update({
          where: { id: policy.id },
          data: {
            value: json(previousPolicy.value),
            version: { increment: 1 },
          },
        });
      else await db.platformConfiguration.delete({ where: { id: policy.id } });
    },
  };
}
export type Catalogue = Awaited<ReturnType<typeof seedCatalogue>>;
