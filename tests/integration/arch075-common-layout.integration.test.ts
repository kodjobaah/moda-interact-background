import { FreeRecoveryReservationService } from "../../src/services/free-recovery-reservation.service.js";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { AiFailureFallbackService } from "../../src/services/ai-failure-fallback.js";
import { CommerceHostError } from "../../src/commerce/mcp-client.js";
import { hostDiagnostic } from "../../src/commerce/host-diagnostics.js";
import { presentedProductContext } from "../../src/commerce/product-context-write.js";
import {
  profiles,
  templateProfile,
} from "../unit/services/recovery-multipart/composite-profile.fixture.js";
import { ModerationTurnGate } from "../../src/services/conversation-moderation/moderation-turn-gate.js";
import { loadCommerceHistory } from "../../src/commerce/history.js";
import {
  historyDelivery,
  UNCONFIRMED_DELIVERY,
} from "../../src/commerce/history-delivery.js";
import { allowedHistoryCandidates } from "../../src/services/conversation-moderation/moderation-history.js";
import {
  CommerceProductSchema,
  exampleFinal,
} from "@modainteract/moda-interact-shared/commerce";
import { verifyCommerceProductFacts } from "@modainteract/moda-interact-shared/commerce/presentation";
import { composeAiOutbound } from "../../src/services/conversation-wrappers/compose-ai-outbound.js";
import { verifiedReadyConversationBrandImage } from "../../src/services/shop-brand-media-runtime/resolver.js";
import { type FinalTemplateIdentity } from "../../src/services/recovery-template-integration/final-template-registration.service.js";
import { observedContentHash } from "../../src/services/meta-template-management/contracts.js";
import { readFrozenCommonText } from "../../src/services/conversation-delivery-plan.js";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { ConversationWrapperService } from "../../src/services/conversation-wrappers/service.js";
import { PrismaConversationWrapperReadRepository } from "../../src/services/conversation-wrappers/repository.js";
import { HumanWrapperPreparationService } from "../../src/services/recovery-conversation/human-wrapper-preparation.service.js";
import {
  HumanPreparedCommandService,
  readFrozenHumanBody,
} from "../../src/services/recovery-conversation/human-prepared-command.service.js";
import { OutboundMessageDeliveryService } from "../../src/services/outbound-whatsapp-admission/outbound-message-delivery.service.js";
import { AiTurnOwnershipService } from "../../src/services/recovery-conversation/ai-turn-ownership.service.js";
import { ConversationTurnProcessor } from "../../src/services/conversation-turn-processor.service.js";
import { ConversationService } from "../../src/services/conversation.service.js";
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  buildRecoveryMultipartDeliveryPlan,
  digestRecoveryMultipartDeliveryPlan,
  type ConversationProductPair,
  type PreparedWrapper,
  type CommonRecoveryLayoutReference,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import { humanDispatchFixture } from "./fixtures/recovery-human-dispatch.fixture.js";
import { RecoveryMultipartDeliveryEngine } from "../../src/services/recovery-multipart/engine.js";
import {
  deliveryDeadline,
  sha256,
  humanMultipartMessageId,
  type FrozenMultipart,
} from "../../src/services/recovery-multipart/frozen.js";
import {
  commonLayoutVariables,
  renderCommonLayoutBoundaries,
  commonLayoutBody,
  humanCommonLayoutApplicationKey,
  type CommonLayoutReceipt,
} from "../../src/services/recovery-multipart/common-layout.js";
import {
  digest,
  stableJson,
} from "../../src/services/conversation-wrappers/projection.js";
import { OutboundSendFenceService } from "../../src/services/recovery-conversation/outbound-send-fence.service.js";
import { recoveryRuntimeEligibility } from "../../src/services/recovery-conversation/recovery-runtime-eligibility.service.js";
import { OutboundAdmissionReservationService } from "../../src/services/outbound-whatsapp-admission/outbound-admission-reservation.service.js";
import { moderationConfig } from "../../src/services/conversation-moderation/moderation-policy.js";
import { moderationAssessmentService } from "../../src/services/conversation-moderation/moderation-assessment.service.js";
import { createHumanDispatcherDependencies } from "../../src/services/recovery-conversation/human-command-dispatcher.service.js";
import { MerchantSendCommandService } from "../../src/services/recovery-conversation/merchant-send-command.service.js";
const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.REDIS_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;
const answer =
  "  Original authored body\nhttps://other.example/product\nUnchanged trailing spaces.  ";
const prepared: PreparedWrapper = {
  schemaVersion: 1,
  family: "MODA_CONVERSATION_WRAPPER",
  responseSlot: "response.body",
  header: [
    { kind: "text", value: "Our custom welcome: " },
    { kind: "variable", name: "shop.name" },
    { kind: "text", value: "\nVisit the store: " },
    { kind: "variable", name: "shop.websiteUrl" },
  ],
  body: [{ kind: "responseSlot", name: "response.body" }],
  footer: [],
  conditionals: [
    {
      when: "checkout.available",
      tokens: [
        { kind: "text", value: "\nCustom checkout footer\n" },
        { kind: "variable", name: "checkout.url" },
      ],
    },
  ],
};
async function fixture(
  label: string,
  actor: "AGENT" | "HUMAN" = "AGENT",
  freezeGroup = true,
  assess = true,
  producer = false,
  leaseMs = 180000,
  profile?: (typeof profiles)[number],
  options: { websiteFooter?: boolean; authoredReply?: string } = {},
) {
  const authoredReply = options.authoredReply ?? answer;
  const f = await humanDispatchFixture(`arch075v2-${label}`, {
    checkoutLifetimeDays: 7,
    recipient: "447400123456",
    pooledSender: true,
  });
  let billingPlanId: string | undefined;
  let adminId: string | undefined;
  const definitionIds: string[] = [];
  const cleanup = async () => {
    try {
      await f.db.whatsAppConversationWrapperActiveSlot.deleteMany({
        where: { definitionId: { in: definitionIds } },
      });
      await f.db.whatsAppTemplateLocale.deleteMany({
        where: { definitionId: { in: definitionIds } },
      });
      await f.db.whatsAppTemplateDefinition.deleteMany({
        where: { id: { in: definitionIds } },
      });
      if (adminId) await f.db.platformAdmin.delete({ where: { id: adminId } });
      await f.db.subscription.deleteMany({ where: { shopId: f.shopId } });
      if (billingPlanId)
        await f.db.billingPlan.delete({ where: { id: billingPlanId } });
    } finally {
      await f.close({ preserveConsentEvidence: true });
    }
  };
  try {
    await f.db.conversation.update({
      where: { id: f.conversationId },
      data: { languageTag: "en" },
    });
    const domain = `${f.shopId}.example.test`.toLowerCase(),
      url = `https://${domain}/checkouts/trusted`;
    await f.db.shop.update({
      where: { id: f.shopId },
      data: { onboardingCompleted: true, defaultLanguageTag: "en" },
    });
    await f.db.shopBrand.create({
      data: { shopId: f.shopId, brandName: "  Common Shop Name  " },
    });
    const customer = await f.db.customer.create({
      data: {
        shopId: f.shopId,
        shopifyCustomerId: "gid://shopify/Customer/123456789",
        phone: `+${f.recipient}`,
      },
    });
    const observed = new Date();
    // A Shopify-native decision and its matching receipt evidence must commit together.
    const phone = await f.db.$transaction(async (tx) => {
      const record = await tx.customerPhone.create({
        data: {
          customerId: customer.id,
          phone: `+${f.recipient}`,
          whatsappCanonicalPhone: f.recipient,
          whatsappPhoneVerifiedAt: observed,
          whatsappConsentDecision: "GRANTED",
          whatsappConsentSource: "SHOPIFY_NATIVE",
          whatsappConsentVerifiedAt: observed,
          whatsappConsentProviderObservedAt: observed,
          whatsappConsentRevision: 1n,
          whatsappConsentDecisionSequence: 1n,
        },
      });
      const eventId = `common-layout-consent-${randomUUID()}`;
      await tx.whatsAppConsentEvidence.create({
        data: {
          shopId: f.shopId,
          installationId: null,
          eventId,
          customerId: customer.id,
          customerPhoneId: record.id,
          canonicalPhone: f.recipient,
          purpose: "WHATSAPP_CHECKOUT_RECOVERY",
          decision: "GRANT",
          decisionAt: observed,
          decisionSequence: 1n,
          phoneConsentRevision: 1n,
          payloadDigest: Buffer.from(
            digest(
              stableJson({
                eventId,
                phoneId: record.id,
                recipient: f.recipient,
                decision: "GRANT",
                observedAt: observed.toISOString(),
              }),
            ),
            "hex",
          ),
          disclosureText: "Receive WhatsApp checkout recovery messages.",
          disclosureVersion: "1",
          disclosureLocale: "en",
        },
      });
      return record;
    });
    await f.db.checkoutRecovery.update({
      where: { id: f.recoveryId },
      data: { checkoutUrl: url, customerId: customer.id },
    });
    const billingPlan = await f.db.billingPlan.create({
      data: {
        shopifyPlanHandle: `free-${randomUUID()}`,
        name: "Free common plan",
        kind: "FREE",
      },
    });
    billingPlanId = billingPlan.id;
    await f.db.subscription.create({
      data: {
        shopId: f.shopId,
        planId: billingPlan.id,
        status: "ACTIVE",
        observedShopifyPlanHandle: billingPlan.shopifyPlanHandle,
      },
    });
    await f.db.shopEntitlementCounter.create({
      data: {
        shopId: f.shopId,
        counter: "LIFETIME_FREE_RECOVERY_CREDITS",
        grantedQuantity: 5,
        committedQuantity: 0,
        reservedQuantity: 0,
      },
    });
    await f.db.backgroundRuntimeConfig.upsert({
      where: { id: "default" },
      create: { id: "default", checkoutRecoveryLifetimeDays: 7 },
      update: { checkoutRecoveryLifetimeDays: 7 },
    });
    await f.db.platformBillingPolicy.upsert({
      where: { id: "default" },
      create: {
        absoluteOutboundHardLimit: 20,
        defaultWarningPercent: 80,
        defaultOutboundSoftLimit: 10,
        defaultOutboundHardLimit: 20,
        terminalMessageReservedSlots: 1,
      },
      update: {
        absoluteOutboundHardLimit: 20,
        defaultWarningPercent: 80,
        defaultOutboundSoftLimit: 10,
        defaultOutboundHardLimit: 20,
        terminalMessageReservedSlots: 1,
        globalPauseAutomatedWhatsapp: false,
      },
    });
    adminId = randomUUID();
    await f.db.platformAdmin.create({
      data: {
        id: adminId,
        email: `common-${adminId}@example.test`,
        role: "SUPER_ADMIN",
      },
    });
    const savedPrepared: PreparedWrapper = options.websiteFooter
      ? {
          ...prepared,
          header: [
            { kind: "text", value: "Shop: " },
            { kind: "variable", name: "shop.name" },
            { kind: "text", value: "\n──────────" },
          ],
          conditionals: [
            {
              when: "checkout.available",
              tokens: [
                { kind: "text", value: "Reply STOP to opt out.\nWebsite: " },
                { kind: "variable", name: "shop.websiteUrl" },
                { kind: "text", value: "\nCheckout:\n" },
                { kind: "variable", name: "checkout.url" },
              ],
            },
          ],
        }
      : prepared;
    const publish = async (
      chosen: (typeof profiles)[number] | null = profile ?? null,
    ) => {
      const sourcePrepared = chosen
        ? { ...savedPrepared, ...templateProfile(chosen) }
        : savedPrepared;
      const definition = await f.db.whatsAppTemplateDefinition.create({
        data: {
          kind: "MODA_CONVERSATION_WRAPPER",
          audience: "SHARED",
          sourceLanguageTag: "en",
          astSchemaVersion: 1,
          sourceHash: digest(`source-${randomUUID()}`),
          status: "PUBLISHED",
          publishedAt: new Date(),
          createdByAdminId: adminId!,
        },
      });
      definitionIds.push(definition.id);
      const contentHash = digest(stableJson(sourcePrepared));
      const locale = await f.db.whatsAppTemplateLocale.create({
        data: {
          definitionId: definition.id,
          languageTag: "en",
          status: "SOURCE_SAVED",
          contentHash,
          localeAst: { schemaVersion: 1, prepared: sourcePrepared },
        },
      });
      return { definition, locale };
    };
    const published = await publish();
    await f.db.whatsAppConversationWrapperActiveSlot.create({
      data: {
        audience: "SHARED",
        definitionId: published.definition.id,
        editVersion: 1,
        updatedByAdminId: adminId,
      },
    });
    const commonRef: CommonRecoveryLayoutReference = {
      schemaVersion: 1,
      definitionId: published.definition.id,
      sourceHash: published.definition.sourceHash,
      localeId: published.locale.id,
      languageTag: "en",
      contentHash: published.locale.contentHash!,
      prepared: profile
        ? { ...savedPrepared, ...templateProfile(profile) }
        : savedPrepared,
    };
    const variables = commonLayoutVariables(
      f.shopId,
      domain,
      "  Common Shop Name  ",
      url,
    )!;
    const boundaries = renderCommonLayoutBoundaries(
      commonRef,
      variables,
      authoredReply,
      f.shopId,
      f.conversationId,
    )!;
    const common: CommonLayoutReceipt = {
      schemaVersion: 2,
      kind: "RECOVERY_COMMON_LAYOUT",
      shopId: f.shopId,
      commonRef,
      variables,
      boundaries,
    };
    const body = commonLayoutBody(common);
    const commandId = await f.addCommand({ textBody: authoredReply });
    const initial = await f.db.recoveryOutreachAttempt.findFirstOrThrow({
      where: { checkoutRecoveryId: f.recoveryId, sequence: 1 },
    });
    // The ongoing recovery is funded by its exact, confirmed initial outreach.
    // Exercise the real Free ledger lifecycle rather than fabricate an allowance.
    const initialCredit = new FreeRecoveryReservationService(f.db);
    const initialSourceKey = createRecoveryIdempotencyKey(
      f.shopId,
      `recovery-outreach:${initial.id}`,
    );
    expect(
      (
        await initialCredit.reserve({
          shopId: f.shopId,
          sourceKey: initialSourceKey,
          quantity: 1,
        })
      ).kind,
    ).toBe("reserved");
    expect(
      (
        await initialCredit.commit({
          shopId: f.shopId,
          sourceKey: initialSourceKey,
          quantity: 1,
        })
      ).kind,
    ).toBe("committed");
    let command: FrozenMultipart["command"] = null,
      messageId: string,
      revision: number;
    if (actor === "HUMAN") {
      const claim = (
        await f.commands.claimDueHumanCommands({
          limit: 100,
          now: new Date(),
          leaseMs,
        })
      ).find((x) => x.id === commandId)!;
      command = { id: commandId, leaseToken: claim.leaseToken };
      messageId = humanMultipartMessageId(commandId);
      revision = 1;
      const evidence = {
        schemaVersion: 1,
        outcome: "RENDERED",
        audience: "SHARED",
        wrapperDefinitionId: commonRef.definitionId,
        localeId: commonRef.localeId,
        contentHash: commonRef.contentHash,
        slotEditVersion: 1,
        applicationKey: humanCommonLayoutApplicationKey({
          commandId,
          conversationId: f.conversationId,
          shopId: f.shopId,
          slotEditVersion: 1,
          textBody: authoredReply,
          body,
          receipt: common,
        }),
        bodySha256: digest(body),
        recoveryCheckoutUrl: url,
        recoveryShopHeader: common,
      };
      if (!producer)
        await f.db.merchantConversationSendCommand.update({
          where: { id: commandId },
          data: {
            preparedTextBody: body,
            preparedWrapperEvidence: evidence,
            preparedAt: new Date(),
          },
        });
    } else {
      await f.db.merchantConversationSendCommand.delete({
        where: { id: commandId },
      });
      await f.changeOwner("HUMAN", "AI", 1);
      revision = 2;
      await f.db.conversation.update({
        where: { id: f.conversationId },
        data: { inboundVersion: 1 },
      });
      const reserved = await new OutboundAdmissionReservationService(
        f.db,
      ).reserve({
        shopId: f.shopId,
        conversationId: f.conversationId,
        idempotencyKey: `v2-${randomUUID()}`,
        senderType: "AGENT",
      });
      if (reserved.kind !== "admitted")
        throw new Error("normal admission refused");
      expect(reserved.executionScope).toBe("general");
      messageId = reserved.messageId;
      if (!producer)
        await f.db.conversationMessage.update({
          where: { id: messageId },
          data: { content: body },
        });
    }
    const plan = buildRecoveryMultipartDeliveryPlan({
      checkoutUrl: url,
      checkoutFooter: "FINAL_PART",
      parts: [
        {
          role: "HEADER",
          plan: {
            schemaVersion: 1,
            kind: "TEXT",
            body: boundaries.header,
          },
        },
        {
          role: "ANSWER",
          plan: {
            schemaVersion: 1,
            kind: "TEXT",
            body: boundaries.body + boundaries.footer,
          },
        },
      ],
    });
    const now = new Date();
    const assignment = await f.db.recoverySenderAssignment.findUniqueOrThrow({
      where: { conversationId: f.conversationId },
      include: {
        route: { include: { thread: { include: { sender: true } } } },
      },
    });
    const sender = {
      providerAccountId: assignment.route.thread.sender.providerAccountId,
      providerPhoneNumberId: assignment.route.providerPhoneNumberId,
    };
    const source: FrozenMultipart = {
      schemaVersion: 1,
      kind: "RECOVERY_MULTIPART_PREPARATION",
      messageId,
      body,
      checkoutUrl: url,
      recipient: f.recipient,
      recoveryId: f.recoveryId,
      actor,
      receipt: {
        sourceKind: actor === "HUMAN" ? "HUMAN_COMMAND" : "MESSAGE",
        sourceId: command?.id ?? messageId,
        shopId: f.shopId,
        conversationId: f.conversationId,
        controlRevision: revision,
        inboundVersion: actor === "HUMAN" ? 0 : 1,
        firstPair: null,
      },
      recoveryShopHeader: common,
      policyRef: null,
      command,
      sender,
      plan,
      planDigest: digestRecoveryMultipartDeliveryPlan(plan, sha256),
      frozenAt: now.toISOString(),
      deadlineAt: deliveryDeadline(now).toISOString(),
    };
    const provider = {
      sendWhatsAppText: vi.fn(async () => ({
        providerMessageId: `v2-${randomUUID()}`,
      })),
      sendWhatsAppImage: vi.fn(async () => ({
        providerMessageId: `image-${randomUUID()}`,
      })),
      sendWhatsAppCheckoutButton: vi.fn(async () => ({
        providerMessageId: `button-${randomUUID()}`,
      })),
    };
    const engine = new RecoveryMultipartDeliveryEngine(
      f.db,
      provider,
      new OutboundSendFenceService(f.db, recoveryRuntimeEligibility),
      async () => {},
      undefined,
      {
        preflight: async () => ({
          kind: "allowed",
          snapshot: {
            customerPhoneId: phone.id,
            canonicalRecipient: f.recipient,
            consentRevision: 1n,
            noContactRevision: 0n,
          },
        }),
      },
    );
    if (freezeGroup) await engine.freeze(source);
    const approve = () =>
      f.persistedAllowModeration().assessText({
        subject:
          actor === "HUMAN"
            ? { kind: "HUMAN_COMMAND", commandId }
            : { kind: "AGENT_MESSAGE", messageId },
        shopId: f.shopId,
        conversationId: f.conversationId,
        effectiveText: body,
        inputKind: "TEXT",
        policyVersion: moderationConfig().policyVersion,
        now,
      });
    if (assess) await approve();
    const list = () =>
      f.db.conversationDeliveryPart.findMany({
        where: { messageId },
        orderBy: { ordinal: "asc" },
      });
    const delivered = async (i: number) => {
      const part = (await list())[i]!;
      await engine.observe({
        schemaVersion: 2,
        ...source.sender,
        providerMessageId: part.providerMessageId!,
        status: "DELIVERED",
        occurredAt: new Date().toISOString(),
      });
    };
    return {
      ...f,
      engine,
      source,
      common,
      provider,
      list,
      delivered,
      publish,
      approve,
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function basketMediaFixture(shopId: string, pair: ConversationProductPair) {
  const publicOrigin = "https://media.example";
  const contentSha256 = "c".repeat(64);
  const objectKey = `conversation-products/v1/${"a".repeat(64)}/${"b".repeat(64)}/${contentSha256}.jpg`;
  const image = {
    schemaVersion: 1 as const,
    shopId,
    ...pair,
    publicUrl: `${publicOrigin}/${objectKey}`,
    objectKey,
    contentSha256,
    contentType: "image/jpeg" as const,
    byteLength: 100,
    width: 1125 as const,
    height: 600 as const,
  };
  const dependencies = {
    readShopBrandPublicMediaConfiguration: async () => ({ publicOrigin, bucketName: "media-bucket" }),
    readR2Configuration: async () => ({
      endpoint: "https://fixture.r2.cloudflarestorage.com",
      accessKeyId: "fixture",
      secretAccessKey: "fixture",
    }),
    prepareConversationProductImage: vi.fn(async () => ({
      kind: "READY" as const,
      image,
      stage: "READY" as const,
      durationMs: 1,
    })),
  };
  return { image, dependencies };
}

async function readyLogo(f: Awaited<ReturnType<typeof fixture>>) {
  const domain = new URL(f.common.variables["shop.websiteUrl"]).hostname,
    hash = "d".repeat(64),
    fingerprint = `sha256:${"e".repeat(64)}`;
  const whatsAppMedia = {
    schemaVersion: 1,
    roles: {
      LOGO: {
        source: {
          url: "https://source.example/logo.png",
          reference: null,
          generation: 3,
          fingerprint,
          observedAt: "2026-11-12T09:00:00Z",
        },
        work: {
          status: "READY",
          attempts: 1,
          retryAfter: null,
          leaseOwner: null,
          leaseUntil: null,
          failureCode: null,
          lastCheckedAt: "2026-11-12T09:02:00Z",
        },
        ready: {
          sourceGeneration: 3,
          sourceFingerprint: fingerprint,
          objectKey: `shop-brands/${domain}/logo/sha256-${hash}.jpg`,
          contentType: "image/jpeg",
          width: 1125,
          height: 600,
          sizeBytes: 42000,
          contentSha256: hash,
          verifiedAt: "2026-11-12T09:02:00Z",
        },
      },
    },
  };
  await f.db.shopBrand.update({
    where: { shopId: f.shopId },
    data: { whatsAppMedia },
  });
  const config = await f.db.platformConfiguration.create({
    data: {
      environment: "test",
      key: "shopBrand.publicMedia",
      version: 1,
      value: {
        publicOrigin: "https://brands.example",
        bucketName: "brand-images",
      },
    },
  });
  const policyRef = {
    environment: "test",
    key: "shopBrand.publicMedia" as const,
    id: config.id,
    version: 1,
    publicOrigin: "https://brands.example",
  };
  const image = verifiedReadyConversationBrandImage({
    shopId: f.shopId,
    domain,
    role: "LOGO",
    whatsAppMedia,
    publicOrigin: new URL(policyRef.publicOrigin),
  });
  if (!image) throw Error("READY logo fixture");
  return {
    resolve: async () => ({ image, policyRef }),
    close: () =>
      f.db.platformConfiguration.delete({ where: { id: config.id } }),
  };
}
async function registeredCommon(f: Awaited<ReturnType<typeof fixture>>) {
  const owner = await f.db.whatsAppTemplateDefinition.findUniqueOrThrow({
    where: { id: f.common.commonRef.definitionId },
  });
  const name = `common_${randomUUID().replaceAll("-", "")}`;
  const hash = digest(name);
  const definition = await f.db.whatsAppTemplateDefinition.create({
    data: {
      kind: "META_RECOVERY",
      purpose: "INITIAL",
      offerType: "NO_OFFER",
      providerTemplateName: name,
      category: "MARKETING",
      sourceLanguageTag: "en",
      astSchemaVersion: 1,
      sourceHash: digest("meta-" + name),
      status: "PUBLISHED",
      publishedAt: new Date(),
      createdByAdminId: owner.createdByAdminId,
    },
  });
  const locale = await f.db.whatsAppTemplateLocale.create({
    data: {
      definitionId: definition.id,
      languageTag: "en",
      providerLanguageCode: "en_GB",
      status: "REVIEWED",
      contentHash: hash,
      reviewedAt: new Date(),
      reviewedByAdminId: owner.createdByAdminId,
      localeAst: { authoring: { commonLayout: f.common.commonRef } },
    },
  });
  const components = [
      {
        type: "BODY" as const,
        text: "Custom shop {{1}}\nWebsite {{2}}\nYour basket {{3}}",
      },
    ],
    bindings = {
      header: [],
      body: [
        { position: 1, variable: "shop.name" },
        { position: 2, variable: "shop.websiteUrl" },
        { position: 3, variable: "checkout.url" },
      ],
      buttons: [],
    };
  const providerId = String(
    BigInt("0x" + randomUUID().replaceAll("-", "").slice(0, 20)),
  );
  const registration = await f.db.whatsAppTemplateMetaRegistration.create({
    data: {
      localeId: locale.id,
      wabaId: f.source.sender.providerAccountId,
      providerTemplateName: name,
      providerLanguageCode: "en_GB",
      category: "MARKETING",
      componentsSnapshot: components,
      parameterBindingsSnapshot: bindings,
      submittedContentHash: hash,
      providerTemplateId: providerId,
      submissionState: "SUBMITTED",
      providerStatus: "APPROVED",
      lastObservedContentHash: observedContentHash(components),
      lastObservedCategory: "MARKETING",
      lastReconciledAt: new Date(Date.now() - 1000),
    },
  });
  const variant = await f.db.whatsAppTemplateVariant.create({
    data: {
      shopId: f.shopId,
      providerAccountId: f.source.sender.providerAccountId,
      purpose: "INITIAL_NO_OFFER",
      languageTag: "en",
      providerLanguageCode: "en_GB",
      providerTemplateName: name,
      providerTemplateId: providerId,
      metaRegistrationId: registration.id,
      status: "APPROVED",
      enabled: true,
    },
  });
  const parameters = {
    header: [],
    body: [
      f.common.variables["shop.name"],
      f.common.variables["shop.websiteUrl"],
      f.common.variables["checkout.url"],
    ],
  };
  const identity: FinalTemplateIdentity = {
    shopId: f.shopId,
    senderWabaId: f.source.sender.providerAccountId,
    purpose: "INITIAL_NO_OFFER",
    variantId: variant.id,
    registrationId: registration.id,
    definitionId: definition.id,
    providerTemplateId: providerId,
    providerTemplateName: name,
    providerLanguageCode: "en_GB",
    submittedContentHash: hash,
    bindingFingerprint: hash,
    commonLayout: {
      reference: f.common.commonRef,
      variables: f.common.variables,
      parameters,
    },
  };
  return {
    identity,
    parameters,
    close: async () => {
      await f.db.whatsAppTemplateVariant.delete({ where: { id: variant.id } });
      await f.db.whatsAppTemplateMetaRegistration.delete({
        where: { id: registration.id },
      });
      await f.db.whatsAppTemplateLocale.delete({ where: { id: locale.id } });
      await f.db.whatsAppTemplateDefinition.delete({
        where: { id: definition.id },
      });
    },
  };
}

async function defaultHumanRuntime(f: Awaited<ReturnType<typeof fixture>>) {
  // Keep the actual production dependency factory and canonical singleton engine.
  // The disposable runner supplies its real PostgreSQL/Redis; the existing fixture
  // supplies only a loopback Meta sender configuration and local moderation model.
  const runtime =
    await import("../../src/services/recovery-multipart/runtime.js");
  const { recoveryStoredConsentService } =
    await import("../../src/services/recovery-conversation/recovery-stored-consent.service.js");
  expect(
    (
      await recoveryStoredConsentService.preflight({
        shopId: f.shopId,
        recoveryId: f.recoveryId,
        recipient: f.recipient,
      })
    ).kind,
  ).toBe("allowed");
  const queued = vi.fn(async () => {});
  runtime.bindMultipartQueue({ add: queued });
  const preparer = new HumanPreparedCommandService(
    f.db,
    new HumanWrapperPreparationService(
      new ConversationWrapperService({
        repository: new PrismaConversationWrapperReadRepository(
          f.db,
          undefined,
          { read: async () => 7 },
        ),
        logoResolver: async () => null,
      }),
    ),
  );
  const defaults = createHumanDispatcherDependencies();
  const moderation = f.persistedAllowModeration();
  const dispatcher = f.dispatcher(undefined, moderation, undefined, undefined, {
    preparation: preparer,
    multipart: defaults.multipart,
  });
  const deliver = async (messageId = f.source.messageId) => {
    const part = await f.db.conversationDeliveryPart.findFirstOrThrow({
      where: { messageId, ordinal: 0 },
    });
    await runtime.recoveryMultipartEngine.observe({
      schemaVersion: 2,
      providerAccountId: part.providerAccountId,
      providerPhoneNumberId: part.providerPhoneNumberId,
      providerMessageId: part.providerMessageId!,
      status: "DELIVERED",
      occurredAt: new Date().toISOString(),
    });
  };
  return { runtime, queued, preparer, moderation, dispatcher, deliver };
}
/** Exercise real ingress persistence/control, with routing/abuse boundaries fixed to
 * this disposable verified tenant; no sender/model permission is manufactured. */
async function ingressCustomer(
  f: Awaited<ReturnType<typeof fixture>>,
  text: string,
  enqueue: ReturnType<typeof vi.fn>,
) {
  const { processRoutedInboundMessage } =
    await import("../../src/services/whatsapp-inbound-processing.service.js");
  const { recoveryRoutingService } =
    await import("../../src/services/recovery-routing.service.js");
  const { whatsAppContactOptOutService } =
    await import("../../src/services/whatsapp-contact-opt-out.service.js");
  const { inboundWhatsAppAbuseAdmissionService } =
    await import("../../src/services/inbound-whatsapp-abuse-admission.service.js");
  vi.spyOn(whatsAppContactOptOutService, "handleInbound").mockResolvedValue(
    false,
  );
  vi.spyOn(inboundWhatsAppAbuseAdmissionService, "admitRaw").mockResolvedValue({
    kind: "allowed",
  } as never);
  vi.spyOn(recoveryRoutingService, "resolveInboundMessage").mockResolvedValue({
    kind: "resolved",
    mode: "active",
    shopId: f.shopId,
    conversationId: f.conversationId,
    checkoutRecoveryId: f.recoveryId,
  } as never);
  vi.spyOn(recoveryRoutingService, "isCurrentActiveRoute").mockResolvedValue(
    true,
  );
  const providerMessageId = `test-inbound-${randomUUID()}`;
  await processRoutedInboundMessage(
    {
      schemaVersion: 1,
      provider: "whatsapp",
      ...f.source.sender,
      providerMessageId,
      customerPhone: f.recipient,
      contextMessageId: null,
      occurredAt: new Date().toISOString(),
      content: { type: "text", text },
    },
    {},
    createLogger({
      serviceName: "disposable-handback",
      environment: "test",
      sink: () => {},
    }),
    enqueue,
  );
  return f.db.conversationMessage.findUniqueOrThrow({
    where: { providerMessageId },
  });
}
suite(
  "ARCH075 current recovery layout and HUMAN dispatch",
  () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });
    it("DEFAULT HUMAN runtime freezes one compact text reply across duplicate claims and replay", async () => {
      const f = await fixture(
        "default-human-runtime",
        "HUMAN",
        false,
        false,
        true,
      );
      let service: Awaited<ReturnType<typeof defaultHumanRuntime>> | undefined;
      try {
        service = await defaultHumanRuntime(f);
        const id = await f.addCommand({ textBody: answer });
        const replicas = [f.commands, new MerchantSendCommandService(f.db)];
        const claims = (
          await Promise.all(
            replicas.map((commands) =>
              commands.claimDueHumanCommands({
                limit: 100,
                now: new Date(),
                leaseMs: 180000,
              }),
            ),
          )
        )
          .flat()
          .filter((claim) => claim.id === id);
        expect(claims).toHaveLength(1);
        const lease = claims[0]!.leaseToken,
          messageId = humanMultipartMessageId(id);
        const list = () =>
          f.db.conversationDeliveryPart.findMany({
            where: { messageId },
            orderBy: { ordinal: "asc" },
          });
        await service.dispatcher.processClaim(id, lease);
        const original = await list();
        expect(original.map((p) => [p.role, p.state])).toEqual([["ANSWER", "ACKNOWLEDGED"]]);
        await f.whatsapp.waitForMessageCount(1);
        expect(f.whatsapp.messages).toHaveLength(1);
        expect((await f.commandState(id))!.state).toBe("SENT");
        expect(
          await f.db.conversationMessage.count({ where: { id: messageId } }),
        ).toBe(1);
        const manifest = original.map((p) => ({
          id: p.id,
          ordinal: p.ordinal,
          payload: p.payload,
          payloadDigest: p.payloadDigest,
          sourceIdentity: p.sourceIdentity,
        }));
        await Promise.all([
          service.dispatcher.processClaim(id, lease),
          service.dispatcher.processClaim(id, lease),
          service.runtime.recoveryMultipartEngine.continue(messageId),
        ]);
        expect(f.whatsapp.messages).toHaveLength(1);
        expect(
          await f.commands.claimDueHumanCommands({
            limit: 100,
            now: new Date(Date.now() + 6000),
          }),
        ).toEqual([]);
        await service.deliver(messageId);
        await service.runtime.recoveryMultipartEngine.continue(messageId);
        expect(
          (
            await f.db.conversationMessage.findUniqueOrThrow({
              where: { id: messageId },
            })
          ).content,
        ).toBe(f.source.body);
        const after = await list();
        expect(
          after.map((p) => ({
            id: p.id,
            ordinal: p.ordinal,
            payload: p.payload,
            payloadDigest: p.payloadDigest,
            sourceIdentity: p.sourceIdentity,
          })),
        ).toEqual(manifest);
        const bodies = f.whatsapp.messages.map(
          (message) => (message.body as { text: { body: string } }).text.body,
        );
        expect(bodies).toEqual([
          `${f.common.variables["shop.name"]}\n\n${answer}\n\n${f.common.variables["shop.websiteUrl"]}\n${f.common.variables["checkout.url"]}`,
        ]);
        await service.dispatcher.processClaim(id, lease);
        await service.runtime.recoveryMultipartEngine.continue(messageId);
        expect(f.whatsapp.messages).toHaveLength(1);
        expect(
          await f.db.usageEvent.count({
            where: { shopId: f.shopId, metric: "OUTBOUND_AUTOMATED_MESSAGE" },
          }),
        ).toBe(0);
      } finally {
        await service?.dispatcher.close();
        await f.close();
      }
    }, 120000);

    it.each([
      "human-inactive",
      "stale-revision",
      "expired-lease",
      "moderation-blocked",
      "tampered-preparation",
      "stale-common",
    ] as const)(
      "DEFAULT HUMAN runtime keeps %s fail closed before any provider call",
      async (guard) => {
        const f = await fixture(
          `default-human-${guard}`,
          "HUMAN",
          false,
          false,
          true,
          guard === "expired-lease" ? 5000 : 180000,
        );
        let service:
          Awaited<ReturnType<typeof defaultHumanRuntime>> | undefined;
        try {
          service = await defaultHumanRuntime(f);
          const id = f.source.command!.id,
            lease = f.source.command!.leaseToken;
          if (guard === "human-inactive") await f.changeOwner("HUMAN", "AI", 1);
          if (guard === "stale-revision") {
            await f.changeOwner("HUMAN", "AI", 1);
            await f.changeOwner("AI", "HUMAN", 2);
          }
          if (guard === "expired-lease")
            await new Promise((resolve) => setTimeout(resolve, 5100));
          if (guard === "moderation-blocked")
            vi.spyOn(service.moderation, "assessText").mockResolvedValue({
              kind: "block",
              assessmentId: "fixture-block",
              reasonCode: "policy_block",
            });
          if (guard === "tampered-preparation" || guard === "stale-common") {
            const claimed = await f.commands.loadClaimedCommand(id, lease);
            if (claimed.kind !== "claimed") throw Error("fixture claim");
            const frozen = await service.preparer.freeze(
              claimed.command,
              lease,
            );
            if (frozen.kind !== "frozen") throw Error("fixture preparation");
            if (guard === "tampered-preparation") {
              const tampered = structuredClone(frozen);
              tampered.evidence.multipartPreparation!.plan.parts[0]!.plan.body =
                "Unattested replacement";
              vi.spyOn(service.preparer, "freeze").mockResolvedValue(tampered);
            } else {
              const next = await f.publish();
              await f.db.whatsAppConversationWrapperActiveSlot.update({
                where: { audience: "SHARED" },
                data: {
                  definitionId: next.definition.id,
                  editVersion: { increment: 1 },
                },
              });
            }
          }
          const outcome = await Promise.allSettled([
            service.dispatcher.processClaim(id, lease),
          ]);
          if (guard === "tampered-preparation")
            expect(outcome[0]).toMatchObject({
              status: "rejected",
              reason: expect.objectContaining({
                message: "INVALID_COMMON_MULTIPART_PREPARATION",
              }),
            });
          else expect(outcome[0]!.status).toBe("fulfilled");
          expect(f.whatsapp.messages).toHaveLength(0);
          expect((await f.commandState(id))!.providerDispatchKey).toBeNull();
          if (guard !== "stale-common")
            expect(
              await f.db.conversationMessage.count({
                where: { id: f.source.messageId },
              }),
            ).toBe(0);
          else {
            const parts = await f.list();
            expect(parts.map((p) => [p.role, p.state])).toEqual([["ANSWER", "CANCELLED"]]);
            expect(parts.every((p) => p.providerMessageId === null)).toBe(true);
          }
        } finally {
          await service?.dispatcher.close();
          await f.close();
        }
      },
      120000,
    );

    it.each([
      "short",
      "long",
      "takeover",
    ] as const)(
      "ordered reply %s preserves first-permit product context and one logical usage",
      async (kind) => {
        const f = await fixture(`media-${kind}`, "AGENT", false, false, true);
        const logo = await readyLogo(f);
        try {
          const long = kind === "long";
          const reply = "Complete grounded answer.";
          const longDescription =
            "The canvas bag has reinforced seams and an adjustable strap. "
              .repeat(24)
              .trimEnd();
          const pair = {
            productId: "gid://shopify/Product/1",
            variantId: null,
          };
          const now = new Date().toISOString();
          const product = CommerceProductSchema.parse({
            ...pair,
            title: "Verified Product",
            observedAt: now,
            imageUrl: "https://merchant.example/product.jpg",
            url: null,
            available: true,
            unitPrice: null,
            currency: null,
            productType: null,
            vendor: null,
            ...(long
              ? { description: { status: "AVAILABLE", text: longDescription } }
              : {}),
          });
          const facts = verifyCommerceProductFacts([pair], [product]);
          if (facts.kind !== "verified") throw Error("facts");
          const media = basketMediaFixture(f.shopId, pair);
          const repository = new PrismaConversationWrapperReadRepository(
              f.db,
              undefined,
              { read: async () => 7 },
            ),
            wrapper = new ConversationWrapperService({
              repository,
              logoResolver: logo.resolve,
              mediaDependencies: media.dependencies as never,
              readReplyExecutionLimits: async () => ({
                modelSteps: 12,
                remoteCalls: 10,
                maxDeliveryParts: 2,
              }),
            });
          const composed = await composeAiOutbound(wrapper, {
            conversationId: f.conversationId,
            messageId: f.source.messageId,
            generatedResponse: reply,
            commercePresentation: {
              envelope: {
                ...exampleFinal,
                answerKind: "ANSWER",
                referralReason: null,
                replyText: reply,
                details: { productDetailSelections: [pair] },
              },
              verified: {
                schemaVersion: 1,
                brandName: "  Common Shop Name  ",
                locale: "en",
                disposition: "PRODUCT_DETAILS",
                storeUrl: f.common.variables["shop.websiteUrl"],
                products: [],
                productFacts: facts.productFacts,
                optionFacts: [],
                requiresShipping: null,
                policyUrl: null,
                includeNoVerifiedOffer: false,
              },
              verifiedProducts: {
                shopId: f.shopId,
                platform: "SHOPIFY",
                products: [product],
              },
              productPairs: [pair],
              deadlineAt: Date.now() + 15000,
            },
          });
          if (
            composed.kind !== "ready" ||
            !composed.commonLayout ||
            !composed.multipartPlan
          )
            throw Error("producer composition");
          const { boundaries } = composed.commonLayout;
          expect(
            media.dependencies.prepareConversationProductImage,
          ).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              source: expect.objectContaining(pair),
              branding: {
                shopName: "Common Shop Name",
                logo: (await logo.resolve()).image,
              },
            }),
          );
          const { parts } = composed.multipartPlan;
          if (long) {
            expect(boundaries.body).toContain(longDescription);
            expect(parts).toMatchObject([
              {
                role: "PRODUCT",
                plan: { kind: "IMAGE", body: "", image: media.image },
              },
              {
                role: "ANSWER",
                plan: { kind: "TEXT", body: expect.stringContaining(boundaries.body) },
              },
            ]);
            expect(parts[1]!.plan.body).toContain(f.common.variables["shop.websiteUrl"]);
            expect(parts[1]!.plan.body).toContain(f.source.checkoutUrl);
          } else {
            expect(parts).toMatchObject([
              {
                role: "ANSWER",
                plan: {
                  kind: "CTA_URL",
                  image: media.image,
                  checkoutUrl: f.source.checkoutUrl,
                  buttonLabel: "Return to checkout",
                  body: expect.stringContaining(boundaries.body),
                },
              },
            ]);
            const plan = parts[0]!.plan;
            if (plan.kind !== "CTA_URL") throw new Error("Expected the branded checkout button");
            expect(plan.footer ?? plan.body).toContain(f.common.variables["shop.websiteUrl"]);
          }
          const provider = {
            ...f.provider,
            resolveSender: async () => f.source.sender,
          };
          const delivery = new OutboundMessageDeliveryService(
            f.db,
            provider as never,
            f.execution,
            new AiTurnOwnershipService(f.db),
            new OutboundSendFenceService(f.db, recoveryRuntimeEligibility),
            f.persistedAllowModeration(),
            undefined,
            undefined,
            undefined,
            undefined,
            repository,
            logo.resolve,
            f.engine,
          );
          const context = {
            schemaVersion: 1 as const,
            shopId: f.shopId,
            conversationId: f.conversationId,
            platform: "SHOPIFY" as const,
            updatedAt: now,
            references: [
              { ...pair, title: "Verified Product", observedAt: now },
            ],
          };
          if (kind === "takeover") await f.changeOwner("AI", "HUMAN", 2);
          const result = await delivery.sendPreparedConversation({
            kind: "admitted",
            shopId: f.shopId,
            conversationId: f.conversationId,
            messageId: f.source.messageId,
            terminal: false,
            executionScope: "general",
            to: f.recipient,
            text: composed.text,
            commonLayout: composed.commonLayout,
            multipartPlan: composed.multipartPlan,
            ...(composed.brandMediaPolicy
              ? { brandMediaPolicy: composed.brandMediaPolicy }
              : {}),
            expectedControlRevision: 2,
            expectedInboundVersion: 1,
            presentationReceipt: {
              shopId: f.shopId,
              conversationId: f.conversationId,
              messageId: f.source.messageId,
              controlRevision: 2,
              inboundVersion: 1,
              firstPair: pair,
              productPairs: [pair],
            },
            productContextUpdate: context,
          });
          if (kind === "takeover") {
            expect(result.kind).toBe("suppressed");
            expect(
              await f.db.commerceConversationProductContext.count({
                where: { conversationId: f.conversationId },
              }),
            ).toBe(0);
            expect(f.provider.sendWhatsAppImage).not.toHaveBeenCalled();
            expect(f.provider.sendWhatsAppCheckoutButton).not.toHaveBeenCalled();
            expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
            return;
          }
          expect(result).toMatchObject({
            kind: "admitted",
            executionScope: "general",
            deliveryState: "pending",
          });
          expect(f.provider.sendWhatsAppImage).toHaveBeenCalledTimes(long ? 1 : 0);
          expect(f.provider.sendWhatsAppCheckoutButton).toHaveBeenCalledTimes(long ? 0 : 1);
          expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
          const first =
            await f.db.commerceConversationProductContext.findUniqueOrThrow({
              where: { conversationId: f.conversationId },
            });
          expect(first.revision).toBe(1);
          expect(first.references).toMatchObject({ references: [pair] });
          await f.engine.continue(f.source.messageId);
          expect(
            (
              await f.db.commerceConversationProductContext.findUniqueOrThrow({
                where: { conversationId: f.conversationId },
              })
            ).revision,
          ).toBe(1);
          if (long) {
            expect((await f.list()).map((part) => part.state)).toEqual(["ACKNOWLEDGED", "PREPARED"]);
            await f.delivered(0);
            await f.engine.continue(f.source.messageId);
            expect(f.provider.sendWhatsAppText).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ text: parts[1]!.plan.body }),
            );
          } else {
            expect(f.provider.sendWhatsAppCheckoutButton).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ plan: parts[0]!.plan }),
            );
          }
          const root = await f.db.conversationMessage.findUniqueOrThrow({
            where: { id: f.source.messageId },
          });
          expect(root.status).toBe("SENT");
          expect(root.contentType).toBe("TEXT");
          expect(root.content).toBe(composed.text);
          expect(await f.list()).toHaveLength(parts.length);
          expect(
            await f.db.usageEvent.count({
              where: { sourceId: f.source.messageId },
            }),
          ).toBe(1);
          expect(
            (
              await f.db.commerceConversationProductContext.findUniqueOrThrow({
                where: { conversationId: f.conversationId },
              })
            ).revision,
          ).toBe(1);
        } finally {
          await logo.close();
          await f.close();
        }
      },
      120000,
    );
    it("a revoked common layout sends the new AI notice as verified text", async () => {
      const f = await fixture("notice-revoked", "AGENT", false, false);
      try {
        await f.db.whatsAppTemplateDefinition.update({
          where: { id: f.common.commonRef.definitionId },
          data: { status: "RETIRED", retiredAt: new Date() },
        });
        const repository = new PrismaConversationWrapperReadRepository(
          f.db,
          undefined,
          { read: async () => 7 },
        );
        const delivery = new OutboundMessageDeliveryService(
          f.db,
          {
            ...f.provider,
            resolveSender: async () => f.source.sender,
          } as never,
          f.execution,
          new AiTurnOwnershipService(f.db),
          new OutboundSendFenceService(f.db, recoveryRuntimeEligibility),
          f.persistedAllowModeration(),
          undefined,
          undefined,
          undefined,
          undefined,
          repository,
          async () => null,
          f.engine,
        );
        const result = await delivery.sendPreparedText({
          kind: "admitted",
          shopId: f.shopId,
          conversationId: f.conversationId,
          messageId: f.source.messageId,
          terminal: false,
          executionScope: "general",
          to: f.recipient,
          text: "New notice",
          prepareRecoveryFooter: true,
          expectedControlRevision: 2,
          expectedInboundVersion: 1,
        });
        expect(result.kind).toBe("admitted");
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledOnce();
        expect(f.provider.sendWhatsAppImage).not.toHaveBeenCalled();
        const message = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: f.source.messageId },
        });
        expect(message.providerDispatchKey).not.toBeNull();
        expect(message.content).toContain("New notice");
        expect(message.content.endsWith(f.source.checkoutUrl)).toBe(true);
      } finally {
        await f.close();
      }
    }, 120000);
    it("actual AUTOMATION notice retains common source but existing Marketing-only final policy prevents freeform transport", async () => {
      const f = await fixture("automation-policy", "AGENT", false, false);
      try {
        const admission = await new OutboundAdmissionReservationService(
          f.db,
        ).reserve({
          shopId: f.shopId,
          conversationId: f.conversationId,
          idempotencyKey: `notice-${randomUUID()}`,
          senderType: "AUTOMATION",
        });
        if (admission.kind !== "admitted") throw Error("notice reservation");
        const repository = new PrismaConversationWrapperReadRepository(
          f.db,
          undefined,
          { read: async () => 7 },
        );
        const provider = {
          ...f.provider,
          resolveSender: async () => f.source.sender,
        };
        const delivery = new OutboundMessageDeliveryService(
          f.db,
          provider as never,
          f.execution,
          new AiTurnOwnershipService(f.db),
          new OutboundSendFenceService(f.db, recoveryRuntimeEligibility),
          f.persistedAllowModeration(),
          undefined,
          undefined,
          undefined,
          undefined,
          repository,
          async () => null,
          f.engine,
        );
        const outcome = await delivery.sendPreparedText({
          ...admission,
          to: f.recipient,
          text: "Recovery status notice.",
          prepareRecoveryFooter: true,
          expectedControlRevision: 2,
          expectedInboundVersion: 1,
        });
        const row = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: admission.messageId },
        });
        expect(row.senderType).toBe("AUTOMATION");
        expect(
          readFrozenCommonText(row.outboundPresentation)?.recoveryShopHeader
            .commonRef,
        ).toEqual(f.common.commonRef);
        expect(outcome.kind).toBe("suppressed");
        expect(row.providerDispatchKey).toBeNull();
        expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
        expect(f.provider.sendWhatsAppImage).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    }, 120000);

    it.each([
      "valid",
      "missing-carrier",
      "parameter-tamper",
      "pointer",
      "source",
      "name",
      "website",
      "checkout",
    ] as const)(
      "actual locked Meta common final permit validates %s without changing approved snapshots",
      async (change) => {
        const f = await fixture(`meta-${change}`, "AGENT", false, false);
        const meta = await registeredCommon(f);
        try {
          const { commonLayout: originalCommon, ...legacyIdentity } =
            meta.identity;
          const identity: FinalTemplateIdentity =
            change === "missing-carrier"
              ? legacyIdentity
              : change === "source"
                ? {
                    ...meta.identity,
                    commonLayout: {
                      ...originalCommon!,
                      reference: {
                        ...originalCommon!.reference,
                        sourceHash: "0".repeat(64),
                      },
                    },
                  }
                : meta.identity;
          const parameters = structuredClone(meta.parameters);
          if (change === "parameter-tamper")
            parameters.body[0] = "Unattested injected name";
          if (change === "pointer") {
            const next = await f.publish();
            await f.db.whatsAppConversationWrapperActiveSlot.update({
              where: { audience: "SHARED" },
              data: {
                definitionId: next.definition.id,
                editVersion: { increment: 1 },
              },
            });
          }
          if (change === "name")
            await f.db.shopBrand.update({
              where: { shopId: f.shopId },
              data: { brandName: "Changed merchant" },
            });
          if (change === "website")
            await f.db.shop.update({
              where: { id: f.shopId },
              data: {
                domain: `changed-${f.shopId}.example.test`.toLowerCase(),
              },
            });
          if (change === "checkout")
            await f.db.checkoutRecovery.update({
              where: { id: f.recoveryId },
              data: {
                checkoutUrl: `${f.common.variables["shop.websiteUrl"]}/checkouts/new`,
              },
            });
          const phone = await f.db.customerPhone.findFirstOrThrow({
            where: {
              whatsappCanonicalPhone: f.recipient,
              customer: { shopId: f.shopId },
            },
          });
          const permit = await new OutboundSendFenceService(
            f.db,
            recoveryRuntimeEligibility,
          ).admitProviderDispatch({
            senderType: "AGENT",
            shopId: f.shopId,
            conversationId: f.conversationId,
            recoveryId: f.recoveryId,
            expectedControlRevision: 2,
            expectedInboundVersion: 1,
            messageId: f.source.messageId,
            recipient: f.recipient,
            expectedContent: f.source.body,
            deliveryKind: "TEMPLATE",
            now: new Date(),
            proactive: {
              verifiedCategory: "MARKETING",
              templateName: identity.providerTemplateName,
              languageCode: identity.providerLanguageCode,
              templateRegistration: identity,
              templateParameters: parameters,
              consent: {
                customerPhoneId: phone.id,
                canonicalRecipient: f.recipient,
                consentRevision: 1n,
                noContactRevision: 0n,
              },
            },
          });
          expect(permit.kind).toBe(
            change === "valid" ? "admitted" : "suppressed",
          );
          if (change !== "valid")
            expect(
              (
                await f.db.conversationMessage.findUniqueOrThrow({
                  where: { id: f.source.messageId },
                })
              ).providerDispatchKey,
            ).toBeNull();
          expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
          expect(f.provider.sendWhatsAppImage).not.toHaveBeenCalled();
        } finally {
          await meta.close();
          await f.close();
        }
      },
      120000,
    );
    it.each([false, true])(
      "eligible AGENT notice persists same common proof and refuses changed name %s before transport",
      async (stale) => {
        const f = await fixture(`notice-${stale}`, "AGENT", false, false);
        try {
          const repository = new PrismaConversationWrapperReadRepository(
            f.db,
            undefined,
            { read: async () => 7 },
          );
          const provider = {
            ...f.provider,
            resolveSender: async () => f.source.sender,
          };
          const moderation = f.persistedAllowModeration();
          const assessment = {
            ...moderation,
            assessText: async (
              ...args: Parameters<typeof moderation.assessText>
            ) => {
              const decision = await moderation.assessText(...args);
              if (stale)
                await f.db.shopBrand.update({
                  where: { shopId: f.shopId },
                  data: { brandName: "Changed after assessment" },
                });
              return decision;
            },
            requireCurrentAllowance:
              moderation.requireCurrentAllowance.bind(moderation),
          };
          const delivery = new OutboundMessageDeliveryService(
            f.db,
            provider as never,
            f.execution,
            new AiTurnOwnershipService(f.db),
            new OutboundSendFenceService(f.db, recoveryRuntimeEligibility),
            assessment as never,
            undefined,
            undefined,
            undefined,
            undefined,
            repository,
            async () => null,
            f.engine,
          );
          const result = await delivery.sendPreparedText({
            kind: "admitted",
            shopId: f.shopId,
            conversationId: f.conversationId,
            messageId: f.source.messageId,
            terminal: false,
            executionScope: "general",
            to: f.recipient,
            text: "Audio could not be transcribed.",
            prepareRecoveryFooter: true,
            expectedControlRevision: 2,
            expectedInboundVersion: 1,
          });
          const root = await f.db.conversationMessage.findUniqueOrThrow({
            where: { id: f.source.messageId },
          });
          const frozen = readFrozenCommonText(root.outboundPresentation);
          expect(frozen?.recoveryShopHeader.commonRef).toEqual(
            f.common.commonRef,
          );
          expect(frozen?.plan.body).toContain(
            "Our custom welcome: Common Shop Name",
          );
          expect(frozen?.plan.body).toContain(
            "Audio could not be transcribed.",
          );
          expect(root.contentType).toBe("TEXT");
          expect(result.kind).toBe(stale ? "suppressed" : "admitted");
          expect(f.provider.sendWhatsAppText).toHaveBeenCalledTimes(
            stale ? 0 : 1,
          );
          expect(
            await f.db.conversationDeliveryPart.count({
              where: { messageId: root.id },
            }),
          ).toBe(0);
        } finally {
          await f.close();
        }
      },
      120000,
    );

    it.each(["normal", "unknown", "missing-common", "revoked"] as const)(
      "AI generation failure uses one guarded saved-basket fallback root (%s)",
      async (mode) => {
        const f = await fixture(
          `generation-fallback-${mode}`,
          "AGENT",
          false,
          false,
          true,
          180000,
          profiles[0],
          { websiteFooter: true },
        );
        try {
          await f.db.checkoutRecovery.update({
            where: { id: f.recoveryId },
            data: {
              lineItems: [
                {
                  title: "Saved basket board",
                  quantity: 2,
                  price: "99999",
                  stock: 12345,
                },
              ],
            },
          });
          const repository = new PrismaConversationWrapperReadRepository(
              f.db,
              undefined,
              { read: async () => 7 },
            ),
            wrapper = new ConversationWrapperService({
              repository,
              logoResolver: async () => null,
              onMissingSlot: "passthrough",
            }),
            ownership = new AiTurnOwnershipService(f.db);
          const delivery = new OutboundMessageDeliveryService(
            f.db,
            {
              ...f.provider,
              resolveSender: async () => f.source.sender,
            } as never,
            f.execution,
            ownership,
            new OutboundSendFenceService(f.db, recoveryRuntimeEligibility),
            f.persistedAllowModeration(),
            undefined,
            undefined,
            undefined,
            undefined,
            repository,
            async () => null,
            f.engine,
          );
          if (mode === "unknown")
            f.provider.sendWhatsAppText.mockRejectedValue(
              new Error("uncertain transport"),
            );
          if (mode === "missing-common")
            await f.db.whatsAppConversationWrapperActiveSlot.delete({
              where: { audience: "SHARED" },
            });
          const pendingAt = new Date(Date.now() - 30000);
          await f.db.conversation.update({
            where: { id: f.conversationId },
            data: {
              inboundVersion: 1,
              lastProcessedVersion: 0,
              pendingTurnStartedAt: pendingAt,
              pendingAiNotBeforeAt: pendingAt,
              pendingAiDelayMinutes: 0,
              pendingAiControlRevision: 2,
            },
          });
          const reserved = {
            kind: "admitted" as const,
            shopId: f.shopId,
            conversationId: f.conversationId,
            messageId: f.source.messageId,
            terminal: false,
            executionScope: "general" as const,
          };
          const reserve = vi.fn(async () => reserved),
            runAgent = vi.fn(async (): Promise<never> => {
              throw new CommerceHostError(
                "INVALID_FINAL",
                false,
                hostDiagnostic("host.runner_result", "HOST_RUNNER_FAILURE"),
              );
            });
          const prepare = new AiFailureFallbackService(f.db, repository);
          const processor = new ConversationTurnProcessor({
            queue: { add: async () => {} },
            conversation: new ConversationService(),
            ownership,
            admission: {
              reserve,
              sendPreparedText: (i) => delivery.sendPreparedText(i),
              sendPreparedConversation: (i) =>
                delivery.sendPreparedConversation(i),
              failPrepared: (id) => delivery.failPrepared(id),
            },
            abuseAdmission: {
              admitSettledTurn: async () => ({ kind: "allowed" }),
            },
            loadTurn: async () => ({
              shopId: f.shopId,
              to: f.recipient,
              customerPhone: f.recipient,
              conversationType: "RECOVERY",
              checkoutRecoveryId: f.recoveryId,
              hasReplyContext: true,
              context: {},
              languageMessage: "Question",
            }),
            prepareFailureFallback: async (input) => {
              const body = await prepare.prepare(input);
              if (mode === "revoked") await f.changeOwner("AI", "HUMAN", 2);
              return body;
            },
            aiWrapper: wrapper,
            runAgent,
            getResult: () => {
              throw Error("no model success result");
            },
            runtimeConfig: {
              current: () => ({
                conversationQuietWindowMs: 0,
                conversationMaxSettleWindowMs: 0,
              }),
            } as never,
          });
          const before = await f.db.conversationMessage.count({
            where: { conversationId: f.conversationId },
          });
          await processor
            .process({ conversationId: f.conversationId, observedVersion: 1 })
            .catch((error) => {
              if (mode !== "unknown") throw error;
            });
          expect(runAgent).toHaveBeenCalledOnce();
          expect(reserve).toHaveBeenCalledOnce();
          expect(
            await f.db.conversationMessage.count({
              where: { conversationId: f.conversationId },
            }),
          ).toBe(before);
          const parts = await f.list();
          if (mode === "revoked") {
            expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
            expect(parts).toHaveLength(0);
            return;
          }
          if (mode === "missing-common") {
            expect(parts).toHaveLength(0);
          } else {
            expect(parts).toHaveLength(1);
            expect(parts[0]!.payload).toMatchObject({
              kind: "TEXT",
              body: expect.stringContaining(
                "Saved basket snapshot\n2 × Saved basket board",
              ),
            });
          }
          const root = await f.db.conversationMessage.findUniqueOrThrow({
            where: { id: f.source.messageId },
          });
          expect(root.content).toContain(
            "Saved basket snapshot\n2 × Saved basket board",
          );
          expect(root.content).not.toMatch(/99999|12345/);
          expect(root.content.endsWith(f.source.checkoutUrl)).toBe(true);
          if (mode !== "missing-common")
            await f.engine.continue(f.source.messageId);
          await processor
            .process({ conversationId: f.conversationId, observedVersion: 1 })
            .catch(() => {});
          expect(f.provider.sendWhatsAppText).toHaveBeenCalledOnce();
          expect(
            await f.db.usageEvent.count({
              where: { sourceId: f.source.messageId },
            }),
          ).toBe(1);
          if (mode === "unknown")
            expect((await f.list())[0]!.state).toBe("UNKNOWN");
        } finally {
          await f.close();
        }
      },
      120000,
    );
    it("actual Free AI processor composes compact text and accounts for one logical reply", async () => {
      const f = await fixture("producer-ai", "AGENT", false, false);
      try {
        const repository = new PrismaConversationWrapperReadRepository(
          f.db,
          undefined,
          { read: async () => 7 },
        );
        const wrapper = new ConversationWrapperService({
          repository,
          logoResolver: async () => null,
        });
        const ownership = new AiTurnOwnershipService(f.db);
        const provider = {
          ...f.provider,
          resolveSender: async () => f.source.sender,
        };
        const delivery = new OutboundMessageDeliveryService(
          f.db,
          provider as never,
          f.execution,
          ownership,
          new OutboundSendFenceService(f.db, recoveryRuntimeEligibility),
          f.persistedAllowModeration(),
          undefined,
          undefined,
          undefined,
          undefined,
          repository,
          async () => null,
          f.engine,
        );
        const pendingAt = new Date(Date.now() - 30000);
        await f.db.conversation.update({
          where: { id: f.conversationId },
          data: {
            inboundVersion: 1,
            lastProcessedVersion: 0,
            pendingTurnStartedAt: pendingAt,
            pendingAiNotBeforeAt: pendingAt,
            pendingAiDelayMinutes: 0,
            pendingAiControlRevision: 2,
          },
        });
        const processor = new ConversationTurnProcessor({
          queue: { add: async () => {} },
          conversation: new ConversationService(),
          ownership,
          admission: {
            reserve: async () => ({
              kind: "admitted",
              shopId: f.shopId,
              conversationId: f.conversationId,
              messageId: f.source.messageId,
              terminal: false,
              executionScope: "general",
            }),
            sendPreparedText: (i) => delivery.sendPreparedText(i),
            sendPreparedConversation: (i) =>
              delivery.sendPreparedConversation(i),
            failPrepared: (id) => delivery.failPrepared(id),
          },
          abuseAdmission: {
            admitSettledTurn: async () => ({ kind: "allowed" }),
          },
          loadTurn: async () => ({
            shopId: f.shopId,
            to: f.recipient,
            customerPhone: f.recipient,
            conversationType: "RECOVERY",
            checkoutRecoveryId: f.recoveryId,
            hasReplyContext: true,
            context: {
              conversation: {
                messages: [{ role: "user", content: "Please help" }],
              },
            },
            languageMessage: "Please help",
          }),
          aiWrapper: wrapper,
          runAgent: async () => ({
            replyText: answer,
            detectedLanguageTag: null,
            detectedLanguageConfidence: null,
          }),
          getResult: (r) => r,
          runtimeConfig: {
            current: () => ({
              conversationQuietWindowMs: 0,
              conversationMaxSettleWindowMs: 0,
            }),
          } as never,
        });
        await processor.process({
          conversationId: f.conversationId,
          observedVersion: 1,
        });
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledOnce();
        expect(await f.list()).toMatchObject([{
          role: "ANSWER",
          state: "ACKNOWLEDGED",
          payload: {
            kind: "TEXT",
            body: `${f.common.variables["shop.name"]}\n\n${answer}\n\n${f.common.variables["shop.websiteUrl"]}\n${f.common.variables["checkout.url"]}`,
          },
        }]);
        expect(
          await f.db.usageEvent.count({
            where: { sourceId: f.source.messageId },
          }),
        ).toBe(1);
        await f.delivered(0);
        await f.engine.continue(f.source.messageId);
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledOnce();
        const root = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: f.source.messageId },
        });
        expect(root.status).toBe("DELIVERED");
        expect(root.contentType).toBe("TEXT");
        expect(root.content).toBe(f.source.body);
        const usage = await f.db.usageEvent.findMany({
          where: { sourceId: f.source.messageId },
          select: { metric: true, quantity: true },
        });
        expect(usage).toHaveLength(2);
        expect(
          Object.fromEntries(
            usage.map(({ metric, quantity }) => [metric, quantity.toString()]),
          ),
        ).toEqual({
          OUTBOUND_AUTOMATED_MESSAGE: "1",
          DELIVERED_WHATSAPP_MESSAGE: "1",
        });
      } finally {
        await f.close();
      }
    }, 120000);
    it("refuses a different syntactically valid root manifest than the original immutable HUMAN preparation before any provider permit", async () => {
      const f = await fixture(
        "human-plan-conflict",
        "HUMAN",
        false,
        false,
        true,
      );
      try {
        const wrapper = new ConversationWrapperService({
          repository: new PrismaConversationWrapperReadRepository(
            f.db,
            undefined,
            { read: async () => 7 },
          ),
          logoResolver: async () => null,
        });
        const preparer = new HumanPreparedCommandService(
          f.db,
          new HumanWrapperPreparationService(wrapper),
        );
        const claim = await f.commands.loadClaimedCommand(
          f.source.command!.id,
          f.source.command!.leaseToken,
          new Date(),
        );
        if (claim.kind !== "claimed") throw Error("claim");
        const frozen = await preparer.freeze(
          claim.command,
          f.source.command!.leaseToken,
        );
        if (frozen.kind !== "frozen" || !frozen.evidence.multipartPreparation)
          throw Error("frozen producer");
        const original = structuredClone(frozen.evidence.multipartPreparation);
        const different = buildRecoveryMultipartDeliveryPlan({
          checkoutUrl: f.source.checkoutUrl,
          parts: [
            {
              role: "ANSWER",
              plan: { schemaVersion: 1, kind: "TEXT", body: frozen.body },
            },
          ],
        });
        await f.engine.freeze({
          ...f.source,
          plan: different,
          planDigest: digestRecoveryMultipartDeliveryPlan(different, sha256),
        });
        await f.approve();
        expect(await f.engine.continue(f.source.messageId)).toBe("cancelled");
        expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
        expect(f.provider.sendWhatsAppImage).not.toHaveBeenCalled();
        const command =
          await f.db.merchantConversationSendCommand.findUniqueOrThrow({
            where: { id: f.source.command!.id },
          });
        expect(command.preparedWrapperEvidence).toMatchObject({
          multipartPreparation: original,
        });
        expect(
          (
            await f.db.conversationMessage.findUniqueOrThrow({
              where: { id: f.source.messageId },
            })
          ).providerDispatchKey,
        ).toBeNull();
      } finally {
        await f.close();
      }
    }, 120000);
    it("freezes the basket photo and full HUMAN reply once and sends the reply after a newer inbound message", async () => {
      const authoredReply = "Complete merchant-authored answer. "
        .repeat(45)
        .trimEnd();
      const f = await fixture(
        "producer-human",
        "HUMAN",
        false,
        false,
        true,
        undefined,
        undefined,
        { authoredReply },
      );
      try {
        const pair = { productId: "gid://shopify/Product/1", variantId: null };
        const imageUrl = "https://merchant.example/basket.jpg";
        await f.db.checkoutRecovery.update({
          where: { id: f.recoveryId },
          data: {
            lineItems: [
              { ...pair, title: "Verified basket product", quantity: 1, imageUrl },
            ],
          },
        });
        const media = basketMediaFixture(f.shopId, pair);
        const wrapper = new ConversationWrapperService({
          repository: new PrismaConversationWrapperReadRepository(
            f.db,
            undefined,
            { read: async () => 7 },
          ),
          logoResolver: async () => null,
          mediaDependencies: media.dependencies as never,
          readReplyExecutionLimits: async () => ({
            modelSteps: 12,
            remoteCalls: 10,
            maxDeliveryParts: 2,
          }),
        });
        const dispatcher = f.dispatcher(
          undefined,
          undefined,
          undefined,
          undefined,
          {
            preparation: new HumanPreparedCommandService(
              f.db,
              new HumanWrapperPreparationService(wrapper),
            ),
            multipart: f.engine,
            senderIdentity: async () => f.source.sender,
          },
        );
        await dispatcher.processClaim(
          f.source.command!.id,
          f.source.command!.leaseToken,
        );
        const command =
          await f.db.merchantConversationSendCommand.findUniqueOrThrow({
            where: { id: f.source.command!.id },
          });
        expect(command.state).toBe("DISPATCH_ADMITTED");
        expect(command.preparedTextBody).toBe(f.source.body);
        expect(command.preparedWrapperEvidence).toMatchObject({
          outcome: "RENDERED",
          audience: "SHARED",
          recoveryShopHeader: { schemaVersion: 2 },
          multipartPreparation: {
            receipt: { controlRevision: 1, inboundVersion: 0, productPairs: [pair] },
          },
        });
        const root = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: f.source.messageId },
        });
        expect(root.contentType).toBe("TEXT");
        expect(root.content).toBe(f.source.body);
        expect(
          media.dependencies.prepareConversationProductImage,
        ).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            source: expect.objectContaining({ ...pair, sourceUrl: imageUrl }),
          }),
        );
        expect((await f.list()).map(({ role, state }) => [role, state])).toEqual([
          ["PRODUCT", "ACKNOWLEDGED"],
          ["ANSWER", "PREPARED"],
        ]);
        expect(f.provider.sendWhatsAppImage).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ link: media.image.publicUrl }),
        );
        expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
        expect(f.providerHttpRequests).toHaveLength(0);
        await f.db.conversation.update({
          where: { id: f.conversationId },
          data: { inboundVersion: 8 },
        });
        await f.delivered(0);
        await f.engine.continue(f.source.messageId);
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            text: `${authoredReply}\n\nShop: ${f.common.variables["shop.websiteUrl"]}\nReturn to your checkout:\n${f.source.checkoutUrl}`,
          }),
        );
        expect((await f.commandState(f.source.command!.id))!.state).toBe(
          "SENT",
        );
      } finally {
        await f.close();
      }
    }, 120000);

    it.each(["AGENT", "HUMAN"] as const)(
      "sends %s exact custom common frame while retaining complete body and original HUMAN policy",
      async (actor) => {
        const f = await fixture(actor, actor);
        try {
          expect(await f.engine.continue(f.source.messageId)).toBe(
            "acknowledged",
          );
          if (actor === "HUMAN")
            expect((await f.commandState(f.source.command!.id))!.state).toBe(
              "DISPATCH_ADMITTED",
            );
          await f.delivered(0);
          if (actor === "HUMAN")
            await f.db.conversation.update({
              where: { id: f.conversationId },
              data: { inboundVersion: 7 },
            });
          await f.engine.continue(f.source.messageId);
          expect(
            f.provider.sendWhatsAppText.mock.calls.map(
              (x) => (x[0] as { text: string }).text,
            ),
          ).toEqual([
            f.common.boundaries.header,
            answer + f.common.boundaries.footer,
          ]);
          const root = await f.db.conversationMessage.findUniqueOrThrow({
            where: { id: f.source.messageId },
          });
          expect(root.content).toBe(f.source.body);
          expect(root.content).not.toContain("──────────");
          expect(root.content).toContain(
            "Our custom welcome: Common Shop Name",
          );
          expect(root.status).toBe("SENT");
          if (actor === "HUMAN")
            expect((await f.commandState(f.source.command!.id))!.state).toBe(
              "SENT",
            );
        } finally {
          await f.close();
        }
      },
      120000,
    );
    it.each(["active-source", "name", "website", "checkout"] as const)(
      "refuses stale current %s after header without re-rendering the tail",
      async (variant) => {
        const f = await fixture(variant);
        try {
          await f.engine.continue(f.source.messageId);
          await f.delivered(0);
          if (variant === "active-source") {
            const next = await f.publish();
            await f.db.whatsAppConversationWrapperActiveSlot.update({
              where: { audience: "SHARED" },
              data: {
                definitionId: next.definition.id,
                editVersion: { increment: 1 },
              },
            });
          }
          if (variant === "name")
            await f.db.shopBrand.update({
              where: { shopId: f.shopId },
              data: { brandName: "New saved name" },
            });
          if (variant === "website")
            await f.db.shop.update({
              where: { id: f.shopId },
              data: {
                domain: `changed-${f.shopId}.example.test`.toLowerCase(),
              },
            });
          if (variant === "checkout")
            await f.db.checkoutRecovery.update({
              where: { id: f.recoveryId },
              data: {
                checkoutUrl: `${f.common.variables["shop.websiteUrl"]}/checkouts/changed`,
              },
            });
          expect(await f.engine.continue(f.source.messageId)).toBe("cancelled");
          expect(f.provider.sendWhatsAppText).toHaveBeenCalledTimes(1);
          expect((await f.list()).map((p) => p.state)).toEqual([
            "DELIVERED",
            "CANCELLED",
          ]);
          expect(
            await f.db.usageEvent.count({
              where: { sourceId: f.source.messageId },
            }),
          ).toBe(1);
        } finally {
          await f.close();
        }
      },
      120000,
    );
    it("repair waits for the exact current moderation allowance after freeze, then resumes without resetting authority/deadline", async () => {
      const f = await fixture("moderation-gap", "AGENT", true, false);
      const assess = vi
        .spyOn(moderationAssessmentService, "assessText")
        .mockResolvedValueOnce({
          kind: "retry",
          assessmentId: "moderation-gap-assessment",
          retryAt: new Date(Date.now() + 60_000),
        });
      try {
        const original = (await f.list()).map((p) => ({
          sourceIdentity: p.sourceIdentity,
          deadlineAt: p.deadlineAt,
          payload: p.payload,
        }));
        expect(await f.engine.continue(f.source.messageId)).toBe("waiting");
        expect(assess).toHaveBeenCalledWith(
          expect.objectContaining({ effectiveText: f.source.body }),
        );
        expect((await f.list()).map((p) => p.state)).toEqual([
          "PREPARED",
          "PREPARED",
        ]);
        expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
        expect((await f.approve()).kind).toBe("allow");
        expect(await f.engine.continue(f.source.messageId)).toBe(
          "acknowledged",
        );
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledTimes(1);
        expect(
          (await f.list()).map((p) => ({
            sourceIdentity: p.sourceIdentity,
            deadlineAt: p.deadlineAt,
            payload: p.payload,
          })),
        ).toEqual(original);
      } finally {
        assess.mockRestore();
        await f.close();
      }
    }, 120000);
    it("the v2 HUMAN reader resumes a frozen root before assessment through existing moderation before ordered dispatch", async () => {
      const f = await fixture("human-moderation-gap", "HUMAN", true, false);
      try {
        expect(
          await f.db.conversationModerationAssessment.count({
            where: { merchantSendCommandId: f.source.command!.id },
          }),
        ).toBe(0);
        await f
          .dispatcher(undefined, undefined, undefined, undefined, {
            multipart: f.engine,
          })
          .processClaim(f.source.command!.id, f.source.command!.leaseToken);
        const assessment =
          await f.db.conversationModerationAssessment.findFirstOrThrow({
            where: { merchantSendCommandId: f.source.command!.id },
          });
        expect(assessment.decision).toBe("ALLOW");
        expect(assessment.contentSha256).toBe(digest(f.source.body));
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledTimes(1);
        expect(f.provider.sendWhatsAppText.mock.calls[0]?.[0]).toMatchObject({
          text: f.common.boundaries.header,
        });
        expect(f.providerHttpRequests).toHaveLength(0);
        expect((await f.commandState(f.source.command!.id))!.state).toBe(
          "DISPATCH_ADMITTED",
        );
        expect((await f.list()).map((p) => p.state)).toEqual([
          "ACKNOWLEDGED",
          "PREPARED",
        ]);
      } finally {
        await f.close();
      }
    }, 120000);
    it("an old reader preserves a v2 HUMAN producer crash gap, then a valid prepermit reclaim can complete the frozen group", async () => {
      const f = await fixture("human-crash-gap", "HUMAN", false);
      try {
        const id = f.source.command!.id;
        const before =
          await f.db.merchantConversationSendCommand.findUniqueOrThrow({
            where: { id },
          });
        await f
          .dispatcher(undefined, undefined, undefined, undefined, {
            multipart: f.engine,
          })
          .processClaim(id, f.source.command!.leaseToken);
        const deferred =
          await f.db.merchantConversationSendCommand.findUniqueOrThrow({
            where: { id },
          });
        expect(deferred.state).toBe("FAILED");
        expect(deferred.failureCode).toBe("multipart_root_not_prepared");
        expect(deferred.preparedTextBody).toBe(before.preparedTextBody);
        expect(deferred.preparedWrapperEvidence).toEqual(
          before.preparedWrapperEvidence,
        );
        expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
        expect(f.provider.sendWhatsAppImage).not.toHaveBeenCalled();
        const claim = (
          await f.commands.claimDueHumanCommands({
            limit: 100,
            now: new Date(Date.now() + 6000),
          })
        ).find((x) => x.id === id)!;
        await f.engine.freeze({
          ...f.source,
          command: { id, leaseToken: claim.leaseToken },
        });
        await f.engine.continue(f.source.messageId);
        await f.delivered(0);
        await f.engine.continue(f.source.messageId);
        expect((await f.commandState(id))!.state).toBe("SENT");
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledTimes(2);
      } finally {
        await f.close();
      }
    }, 120000);
  },
);
