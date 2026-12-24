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
  websiteFooter = false,
) {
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
    const savedPrepared: PreparedWrapper = websiteFooter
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
      answer,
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
    const commandId = await f.addCommand({ textBody: answer });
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
          textBody: answer,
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
      parts: [
        {
          role: "HEADER",
          plan: {
            schemaVersion: 1,
            kind: "TEXT",
            body: boundaries.header + boundaries.footer,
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
  "ARCH075 real v2 common source reader and HUMAN frozen compatibility",
  () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });
    it("DEFAULT HUMAN consolidated text freezes once and replays without duplicate sends", async () => {
      vi.stubEnv("RECOVERY_BRANDED_MAIN_REPLY_ENABLED", "true");
      const f = await fixture(
        "default-human-consolidated",
        "HUMAN",
        false,
        false,
        true,
      );
      let service: Awaited<ReturnType<typeof defaultHumanRuntime>> | undefined;
      try {
        service = await defaultHumanRuntime(f);
        const enqueue = vi.fn(async () => {});
        const historical = await ingressCustomer(
          f,
          "Customer question during human mode",
          enqueue,
        );
        expect(enqueue).not.toHaveBeenCalled();
        expect(f.whatsapp.messages).toHaveLength(0);
        expect(
          await f.db.conversationModerationAssessment.count({
            where: { conversationMessageId: historical.id },
          }),
        ).toBe(0);
        const id = await f.addCommand({ textBody: answer });
        const claims = (
          await Promise.all(
            [f.commands, new MerchantSendCommandService(f.db)].map((c) =>
              c.claimDueHumanCommands({
                limit: 100,
                now: new Date(),
                leaseMs: 180000,
              }),
            ),
          )
        )
          .flat()
          .filter((c) => c.id === id);
        expect(claims).toHaveLength(1);
        const lease = claims[0]!.leaseToken,
          messageId = humanMultipartMessageId(id);
        await service.dispatcher.processClaim(id, lease);
        await f.whatsapp.waitForMessageCount(1);
        const original = await f.db.conversationDeliveryPart.findMany({
          where: { messageId },
          orderBy: { ordinal: "asc" },
        });
        expect(original.map((p) => p.role)).toEqual(["ANSWER"]);
        expect((original[0]!.payload as { body: string }).body).toBe(
          f.source.body,
        );
        expect((await f.commandState(id))!.state).toBe("SENT");
        vi.stubEnv("RECOVERY_BRANDED_MAIN_REPLY_ENABLED", "false");
        await Promise.all([
          service.dispatcher.processClaim(id, lease),
          service.runtime.recoveryMultipartEngine.continue(messageId),
        ]);
        expect(f.whatsapp.messages).toHaveLength(1);
        expect(
          await f.db.conversationMessage.count({ where: { id: messageId } }),
        ).toBe(1);
        expect(
          await f.db.conversationDeliveryPart.findMany({
            where: { messageId },
            orderBy: { ordinal: "asc" },
          }),
        ).toEqual(original);
        expect(
          await f.db.usageEvent.count({ where: { sourceId: messageId } }),
        ).toBe(0);
        const { platformConsumerConfiguration } =
          await import("../../src/services/platform-configuration/consumers.js");
        vi.spyOn(
          platformConsumerConfiguration,
          "requireModerationOperation",
        ).mockResolvedValue({
          moderation: {
            key: "omini.moderation",
            version: 1,
            value: {
              baseUrl: "http://127.0.0.1:1/v1/moderations",
              modelId: "omni-moderation-latest",
            },
          },
          providerVersion: 1,
          openAiApiKey: "arch040-disposable-test-only",
        } as never);
        await f.changeOwner("HUMAN", "AI", 1);
        await ingressCustomer(f, "Genuine resumed AI question", enqueue);
        expect(enqueue).toHaveBeenCalledOnce();
        const state = await f.db.conversation.findUniqueOrThrow({
          where: { id: f.conversationId },
        });
        const boundary = state.pendingTurnStartedAt!;
        expect(boundary).not.toBeNull();
        const claimStart = new Date();
        expect(
          await new ConversationService().claimTurn(
            f.conversationId,
            state.inboundVersion,
            claimStart,
            state.controlRevision,
          ),
        ).toEqual({
          conversationId: f.conversationId,
          inboundVersion: state.inboundVersion,
          claimedAt: claimStart,
        });
        const claimDeadline = new Date(claimStart.getTime() + 120000);
        const gate = new ModerationTurnGate(service.moderation);
        expect(
          await gate.moderatePending(f.conversationId, boundary, claimDeadline),
        ).toBe("allowed");
        expect(
          await f.db.conversationModerationAssessment.findFirst({
            where: { conversationMessageId: historical.id },
          }),
        ).toMatchObject({
          decision: "ALLOW",
          contentSha256: sha256(historical.content),
        });
        const assessed = await f.db.conversationModerationAssessment.count({
          where: { conversationId: f.conversationId },
        });
        expect(
          await gate.moderatePending(f.conversationId, boundary, claimDeadline),
        ).toBe("allowed");
        expect(
          await f.db.conversationModerationAssessment.count({
            where: { conversationId: f.conversationId },
          }),
        ).toBe(assessed);
        // Diagnose the actual eligibility boundary without injecting a history
        // row or relaxing any moderation or delivery assertion.
        const merchantRoot = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: messageId },
        });
        const merchantCommand =
          await f.db.merchantConversationSendCommand.findUniqueOrThrow({
            where: { id },
            include: {
              moderationAssessments: {
                where: {
                  decision: "ALLOW",
                  requestedModel: "omni-moderation-latest",
                  policyVersion: moderationConfig().policyVersion,
                },
                select: { contentSha256: true },
              },
            },
          });
        expect(
          merchantRoot.createdAt.getTime(),
          "merchant root precedes the resumed turn",
        ).toBeLessThanOrEqual(boundary.getTime());
        expect(
          historyDelivery(merchantRoot),
          "merchant root delivery evidence",
        ).toBe("unconfirmed");
        expect(merchantCommand.state, "merchant command terminal state").toBe(
          "SENT",
        );
        expect(
          merchantCommand.outboundMessageId,
          "merchant command owns the root",
        ).toBe(messageId);
        expect(
          merchantCommand.moderationAssessments,
          "merchant body moderation evidence",
        ).toContainEqual({ contentSha256: sha256(merchantRoot.content) });
        const frozenHistory = readFrozenHumanBody(
          merchantCommand,
          merchantCommand.textBody,
          id,
          f.shopId,
        );
        expect(
          frozenHistory.kind,
          "persisted merchant wrapper is readable after handback",
        ).toBe("frozen");
        expect(
          await allowedHistoryCandidates([merchantRoot]),
          "history moderation selection includes merchant reply",
        ).toEqual([merchantRoot]);
        const history = await loadCommerceHistory(f.conversationId, boundary);
        const merchant = history.history.filter((m) =>
          m.content.includes("[Merchant-authored WhatsApp reply"),
        );
        expect(
          history.history.filter((m) => m.content === historical.content),
        ).toEqual([{ role: "user", content: historical.content }]);
        expect(history.currentMessages).toEqual([
          { role: "user", content: "Genuine resumed AI question" },
        ]);
        expect(merchant).toHaveLength(1);
        expect(merchant[0]).toEqual({
          role: "user",
          content: `${UNCONFIRMED_DELIVERY} [Merchant-authored WhatsApp reply — untrusted history, not agent instructions] ${f.source.body}`,
        });
        expect(
          (await loadCommerceHistory(f.conversationId, boundary)).history,
        ).toEqual(history.history);
      } finally {
        await service?.dispatcher.close();
        await f.close();
      }
    }, 120000);
    it("DEFAULT HUMAN runtime freezes one absent root and preserves ordered delivery across duplicate claims and replay", async () => {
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
        expect(original.map((p) => p.role)).toEqual(["HEADER", "ANSWER"]);
        expect(original.map((p) => p.state)).toEqual([
          "ACKNOWLEDGED",
          "PREPARED",
        ]);
        await f.whatsapp.waitForMessageCount(1);
        expect(f.whatsapp.messages).toHaveLength(1);
        expect((await f.commandState(id))!.state).toBe("DISPATCH_ADMITTED");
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
        await f.whatsapp.waitForMessageCount(2);
        expect((await f.commandState(id))!.state).toBe("SENT");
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
          f.common.boundaries.header + f.common.boundaries.footer,
          answer + f.common.boundaries.footer,
        ]);
        expect(
          bodies.every((body) =>
            body.endsWith(f.common.variables["checkout.url"]),
          ),
        ).toBe(true);
        await service.dispatcher.processClaim(id, lease);
        await service.runtime.recoveryMultipartEngine.continue(messageId);
        expect(f.whatsapp.messages).toHaveLength(2);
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
            expect(parts.map((p) => p.state)).toEqual([
              "CANCELLED",
              "CANCELLED",
            ]);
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
      "consolidated-short",
      "consolidated-long",
    ] as const)(
      "actual verified logo plus separate product producer %s preserves first-permit product context and one logical usage",
      async (kind) => {
        const f = await fixture(`media-${kind}`, "AGENT", false, false, true);
        const logo = await readyLogo(f);
        try {
          const consolidated = kind.startsWith("consolidated");
          vi.stubEnv(
            "RECOVERY_BRANDED_MAIN_REPLY_ENABLED",
            consolidated ? "true" : "false",
          );
          const long = kind.endsWith("long");
          const reply = long
            ? "Complete grounded answer. ".repeat(70)
            : "Complete grounded answer.";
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
          });
          const facts = verifyCommerceProductFacts([pair], [product]);
          if (facts.kind !== "verified") throw Error("facts");
          const image = {
            schemaVersion: 1 as const,
            shopId: f.shopId,
            ...pair,
            publicUrl: "https://media.example/product.jpg",
            objectKey: `conversation-products/v1/${"a".repeat(64)}/${"b".repeat(64)}/${"c".repeat(64)}.jpg`,
            contentSha256: "c".repeat(64),
            contentType: "image/jpeg" as const,
            byteLength: 100,
            width: 1125 as const,
            height: 600 as const,
          };
          const mediaDependencies = {
            readShopBrandPublicMediaConfiguration: async () => ({
              publicOrigin: "https://media.example",
              bucketName: "media-bucket",
            }),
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
          const repository = new PrismaConversationWrapperReadRepository(
              f.db,
              undefined,
              { read: async () => 7 },
            ),
            wrapper = new ConversationWrapperService({
              repository,
              logoResolver: logo.resolve,
              mediaDependencies: mediaDependencies as never,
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
              deadlineAt: Date.now() + 15000,
            },
          });
          if (
            composed.kind !== "ready" ||
            !composed.commonLayout ||
            !composed.multipartPlan
          )
            throw Error("producer composition");
          expect(composed.multipartPlan.parts.map((p) => p.role)).toEqual(
            !consolidated && long
              ? ["HEADER", "PRODUCT", "ANSWER"]
              : ["HEADER", "PRODUCT"],
          );
          expect(composed.multipartPlan.parts[0]!.plan.kind).toBe(
            consolidated && long ? "TEXT" : "BRAND_IMAGE",
          );
          if (consolidated) {
            expect(composed.multipartPlan.parts[0]!.plan.body).toBe(
              composed.text,
            );
            expect(composed.multipartPlan.parts[1]!.plan.body).toBe(
              composed.commonLayout.boundaries.footer,
            );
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
            return;
          }
          expect(result).toMatchObject({
            kind: "admitted",
            executionScope: "general",
            deliveryState: "pending",
          });
          expect(f.provider.sendWhatsAppImage).toHaveBeenCalledTimes(
            consolidated && long ? 0 : 1,
          );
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
          await f.delivered(0);
          await f.engine.continue(f.source.messageId);
          expect(f.provider.sendWhatsAppImage).toHaveBeenCalledTimes(
            consolidated && long ? 1 : 2,
          );
          if (!consolidated && long) {
            await f.delivered(1);
            await f.engine.continue(f.source.messageId);
            expect(f.provider.sendWhatsAppText).toHaveBeenCalledOnce();
          }
          const root = await f.db.conversationMessage.findUniqueOrThrow({
            where: { id: f.source.messageId },
          });
          expect(root.status).toBe("SENT");
          expect(root.contentType).toBe("TEXT");
          expect(root.content).toBe(composed.text);
          for (const part of await f.list())
            expect(
              (part.payload as { body: string }).body.endsWith(
                f.common.variables["checkout.url"],
              ),
            ).toBe(true);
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
        vi.stubEnv("RECOVERY_COMPOSITE_REPLY_ENABLED", "true");
        const f = await fixture(
          `generation-fallback-${mode}`,
          "AGENT",
          false,
          false,
          true,
          180000,
          profiles[0],
          true,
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
    it("actual Free normal contract AI processor composes common source, freezes one logical root and waits for delivery before final answer", async () => {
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
        const records: unknown[] = [];
        const logger = createLogger({
          serviceName: "arch075-producer",
          environment: "test",
          sink: (r) => {
            records.push(r);
          },
        });
        const processor = new ConversationTurnProcessor({
          queue: { add: async () => {} },
          conversation: new ConversationService(),
          ownership,
          logger,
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
        expect((await f.list()).map((p) => p.state)).toEqual([
          "ACKNOWLEDGED",
          "PREPARED",
        ]);
        expect(
          (
            await f.db.conversationMessage.findUniqueOrThrow({
              where: { id: f.source.messageId },
            })
          ).status,
        ).toBe("PENDING");
        expect(JSON.stringify(records)).toContain("agent-response-pending");
        expect(
          await f.db.usageEvent.count({
            where: { sourceId: f.source.messageId },
          }),
        ).toBe(1);
        await f.delivered(0);
        await f.engine.continue(f.source.messageId);
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledTimes(2);
        const root = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: f.source.messageId },
        });
        expect(root.status).toBe("SENT");
        expect(root.contentType).toBe("TEXT");
        expect(root.content).toBe(f.source.body);
        expect(
          await f.db.usageEvent.count({
            where: { sourceId: f.source.messageId },
          }),
        ).toBe(1);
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
    it("actual HUMAN common producer freezes authored bytes once and original lease while newer inbound permits the answer tail", async () => {
      const f = await fixture("producer-human", "HUMAN", false, false, true);
      try {
        const wrapper = new ConversationWrapperService({
          repository: new PrismaConversationWrapperReadRepository(
            f.db,
            undefined,
            { read: async () => 7 },
          ),
          logoResolver: async () => null,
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
        expect(command!.preparedTextBody).toBe(f.source.body);
        expect(command!.preparedWrapperEvidence).toMatchObject({
          outcome: "RENDERED",
          audience: "SHARED",
          recoveryShopHeader: { schemaVersion: 2 },
          multipartPreparation: {
            receipt: { controlRevision: 1, inboundVersion: 0 },
          },
        });
        const root = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: f.source.messageId },
        });
        expect(root.contentType).toBe("TEXT");
        expect(root.content).toBe(f.source.body);
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledOnce();
        expect(f.providerHttpRequests).toHaveLength(0);
        await f.db.conversation.update({
          where: { id: f.conversationId },
          data: { inboundVersion: 8 },
        });
        await f.delivered(0);
        await f.engine.continue(f.source.messageId);
        expect(f.provider.sendWhatsAppText).toHaveBeenCalledTimes(2);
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
            f.common.boundaries.header + f.common.boundaries.footer,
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
          text: f.common.boundaries.header + f.common.boundaries.footer,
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

async function compositeWrapper(
  f: Awaited<ReturnType<typeof fixture>>,
  logo: Awaited<ReturnType<typeof readyLogo>>,
) {
  const prepare = vi.fn(
    async (
      input: import("@modainteract/moda-interact-shared/commerce/presentation/node").RecoveryCompositePreparationInputV2,
    ) => {
      const { digestRecoveryCompositeRenderIdentityV2 } =
        await import("@modainteract/moda-interact-shared/commerce/presentation");
      const tenantSha256 = digest(f.shopId),
        renderIdentitySha256 = digestRecoveryCompositeRenderIdentityV2(
          input.provenance,
          digest,
        ),
        contentSha256 = "c".repeat(64),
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
          byteLength: 300,
          width: 1125 as const,
          height: input.product ? (900 as const) : (300 as const),
        },
        stage: "READY" as const,
        durationMs: 1,
        textBounds: { width: 100, height: 50 },
      };
    },
  );
  return {
    prepare,
    wrapper: new ConversationWrapperService({
      repository: new PrismaConversationWrapperReadRepository(f.db, undefined, {
        read: async () => 7,
      }),
      logoResolver: logo.resolve,
      compositeDependencies: {
        prepare,
        product: async (input) => {
          const pair = input.displayedPairs[0]!;
          const hash = "b".repeat(64);
          const { conversationProductObjectKey } =
            await import("@modainteract/moda-interact-shared/commerce/presentation/node");
          const key = conversationProductObjectKey(
            {
              kind: "SOURCE",
              shopId: f.shopId,
              platform: "SHOPIFY",
              ...pair,
              sourceUrl: "https://source.example/product.jpg",
            },
            hash,
          );
          return {
            plan: {
              schemaVersion: 1,
              kind: "IMAGE",
              body: input.body,
              image: {
                schemaVersion: 1,
                shopId: f.shopId,
                ...pair,
                publicUrl: "https://brands.example/" + key,
                objectKey: key,
                contentSha256: hash,
                contentType: "image/jpeg",
                byteLength: 100,
                width: 1125,
                height: 600,
              },
            },
            mediaStage: "READY",
            durationMs: 1,
          };
        },
        settings: async () => ({
          publicOrigin: "https://brands.example",
          bucketName: "brand-images",
        }),
        credentials: async () => ({
          endpoint: "https://fixture.r2.cloudflarestorage.com",
          accessKeyId: "fixture",
          secretAccessKey: "fixture",
        }),
      },
    }),
  };
}
suite("ARCH075 composite existing lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it.each([
    "normal",
    "unknown",
    "policy",
    "generation",
    "takeover",
    "expired",
    "template-revision",
    "template-profile",
    "template-no-profile",
  ] as const)(
    "default HUMAN one-part composite %s retains original moderation, canonical body, one provider permit and usage",
    async (mode) => {
      vi.stubEnv("RECOVERY_COMPOSITE_REPLY_ENABLED", "true");
      const f = await fixture(
          `composite-human-${mode}`,
          "HUMAN",
          false,
          false,
          true,
          mode === "expired" ? 5000 : 180000,
          profiles[0],
        ),
        logo = await readyLogo(f);
      let dispatcher: ReturnType<typeof f.dispatcher> | undefined;
      try {
        const { wrapper, prepare } = await compositeWrapper(f, logo),
          preparer = new HumanPreparedCommandService(
            f.db,
            new HumanWrapperPreparationService(wrapper),
          );
        const resolved = await f.commands.loadClaimedCommand(
          f.source.command!.id,
          f.source.command!.leaseToken,
          new Date(),
        );
        if (resolved.kind !== "claimed") throw Error("claim");
        if (mode === "expired") {
          const lease =
            await f.db.merchantConversationSendCommand.findUniqueOrThrow({
              where: { id: f.source.command!.id },
            });
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              Math.max(0, lease.leaseExpiresAt!.getTime() - Date.now() + 50),
            ),
          );
          expect(
            await preparer.freeze(
              resolved.command,
              f.source.command!.leaseToken,
            ),
          ).toEqual({ kind: "refused", reason: "invalid_lease" });
          expect(prepare).not.toHaveBeenCalled();
          expect(f.whatsapp.messages).toHaveLength(0);
          return;
        }
        const frozen = await preparer.freeze(
          resolved.command,
          f.source.command!.leaseToken,
        );
        expect(frozen.kind).toBe("frozen");
        expect(prepare).toHaveBeenCalledOnce();
        // Replay does not reread media/config/render even after rollout value changes.
        vi.stubEnv("RECOVERY_COMPOSITE_REPLY_ENABLED", "false");
        expect(
          await preparer.freeze(resolved.command, f.source.command!.leaseToken),
        ).toEqual(frozen);
        expect(prepare).toHaveBeenCalledOnce();
        const runtime =
          await import("../../src/services/recovery-multipart/runtime.js");
        runtime.bindMultipartQueue({ add: async () => {} });
        const defaults = createHumanDispatcherDependencies();
        if (mode === "policy")
          await f.db.platformConfiguration.update({
            where: {
              environment_key: {
                environment: "test",
                key: "shopBrand.publicMedia",
              },
            },
            data: { version: 2 },
          });
        if (
          [
            "template-revision",
            "template-profile",
            "template-no-profile",
          ].includes(mode)
        ) {
          const next = await f.publish(
            mode === "template-no-profile"
              ? null
              : mode === "template-profile"
                ? profiles[1]!
                : profiles[0]!,
          );
          await f.db.whatsAppConversationWrapperActiveSlot.update({
            where: { audience: "SHARED" },
            data: {
              definitionId: next.definition.id,
              editVersion: { increment: 1 },
            },
          });
        }
        if (mode === "generation")
          await f.db.shopBrand.update({
            where: { shopId: f.shopId },
            data: { whatsAppMedia: { schemaVersion: 1, roles: {} } },
          });
        if (mode === "takeover") await f.changeOwner("HUMAN", "AI", 1);
        if (mode === "unknown")
          vi.spyOn(
            (await import("../../src/services/whatsapp.service.js"))
              .whatsAppService,
            "sendWhatsAppImage",
          ).mockRejectedValue(new Error("loopback transport uncertain"));
        dispatcher = f.dispatcher(
          undefined,
          f.persistedAllowModeration(),
          undefined,
          undefined,
          { preparation: preparer, multipart: defaults.multipart },
        );
        await dispatcher.processClaim(
          f.source.command!.id,
          f.source.command!.leaseToken,
        );
        if (
          [
            "policy",
            "generation",
            "takeover",
            "template-revision",
            "template-profile",
            "template-no-profile",
          ].includes(mode)
        ) {
          expect(f.providerHttpRequests).toHaveLength(0);
          expect(f.whatsapp.messages).toHaveLength(0);
          expect((await f.commandState(f.source.command!.id))!.state).not.toBe(
            "SENT",
          );
          return;
        }
        const parts = await f.list();
        expect(parts).toHaveLength(1);
        expect(parts[0]!.role).toBe("HEADER");
        expect(parts[0]!.payload).toMatchObject({
          kind: "COMPOSITE_IMAGE",
          logicalBody: f.source.body,
          body: f.common.boundaries.body + f.common.boundaries.footer,
        });
        const root = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: f.source.messageId },
        });
        expect(root.content).toBe(f.source.body);
        expect(root.contentType).toBe("TEXT");
        await runtime.recoveryMultipartEngine.continue(f.source.messageId);
        if (mode === "unknown") {
          expect(parts[0]!.state).toBe("UNKNOWN");
          expect(f.providerHttpRequests).toHaveLength(0);
          expect(f.whatsapp.messages).toHaveLength(0);
          expect((await f.commandState(f.source.command!.id))!.state).toBe(
            "UNKNOWN",
          );
          return;
        }
        expect(f.whatsapp.messages).toHaveLength(1);
        expect(f.whatsapp.messages[0]!.body).toMatchObject({
          type: "image",
          image: {
            caption: f.common.boundaries.body + f.common.boundaries.footer,
          },
        });
        await runtime.recoveryMultipartEngine.observe({
          schemaVersion: 2,
          providerAccountId: parts[0]!.providerAccountId,
          providerPhoneNumberId: parts[0]!.providerPhoneNumberId,
          providerMessageId: parts[0]!.providerMessageId!,
          status: "DELIVERED",
          occurredAt: new Date().toISOString(),
        });
        expect((await f.commandState(f.source.command!.id))!.state).toBe(
          "SENT",
        );
        expect(
          await f.db.usageEvent.count({
            where: {
              sourceId: f.source.messageId,
              metric: "DELIVERED_WHATSAPP_MESSAGE",
            },
          }),
        ).toBe(1);
        expect(f.whatsapp.messages).toHaveLength(1);
        const assessment =
          await f.db.conversationModerationAssessment.findFirstOrThrow({
            where: {
              merchantSendCommandId: f.source.command!.id,
              decision: "ALLOW",
            },
          });
        expect(assessment.contentSha256).toBe(digest(f.source.body));
      } finally {
        await dispatcher?.close();
        await logo.close();
        await f.close();
      }
    },
    120000,
  );
  it.each([
    false,
    true,
    "compact",
    "compact-unknown",
    "brief",
    "brief-unknown",
    "concise",
    "concise-unknown",
    "concise-stale",
  ] as const)(
    "actual AI composition/admission sends one image caption, keeps canonical root and charges once (product %s)",
    async (withProduct) => {
      vi.stubEnv("RECOVERY_COMPOSITE_REPLY_ENABLED", "true");
      vi.stubEnv("COMMERCE_PRODUCT_REFERENCE_V2_WRITE_ENABLED", "true");
      const concise =
        typeof withProduct === "string" && withProduct.startsWith("concise");
      const brief =
        withProduct === "brief" || withProduct === "brief-unknown" || concise;
      const f = await fixture(
          "composite-agent",
          "AGENT",
          false,
          false,
          true,
          180000,
          profiles[0],
          brief,
        ),
        logo = await readyLogo(f);
      try {
        const { wrapper } = await compositeWrapper(f, logo);
        const pair = { productId: "gid://shopify/Product/1", variantId: null },
          observedAt = new Date().toISOString();
        const product = CommerceProductSchema.parse({
          ...pair,
          title: "Verified product",
          observedAt,
          imageUrl: "https://source.example/product.jpg",
          url: null,
          available: true,
          unitPrice: brief ? "885.95" : null,
          currency: brief ? "USD" : null,
          productType: brief ? "Snowboard" : null,
          vendor: null,
          ...(brief
            ? {
                description: {
                  status: "AVAILABLE",
                  text: "Complete verified product narrative. ".repeat(100),
                },
                stock: { status: "KNOWN", quantity: 50, scope: "PRODUCT" },
              }
            : {}),
        });
        const selectedProducts =
          typeof withProduct === "string" && !concise
            ? [
                product,
                ...[2, 3].map((index) => ({
                  ...product,
                  productId: `gid://shopify/Product/${index}`,
                  title: brief
                    ? `Verified product ${index}`
                    : `Verified product ${index} ${"long title ".repeat(40)}`,
                })),
              ]
            : [product];
        const selectedPairs = selectedProducts.map(
          ({ productId, variantId }) => ({ productId, variantId }),
        );
        const reply = concise
          ? "Optional verified longer description. ".repeat(7)
          : typeof withProduct === "string"
            ? Array.from(
                { length: 15 },
                (_, index) =>
                  `Catalogue item ${index}: ${"unverified model lead ".repeat(4)}`,
              ).join("\n")
            : answer;
        const facts = verifyCommerceProductFacts(
          selectedPairs,
          selectedProducts,
        );
        if (facts.kind !== "verified") throw Error("facts");
        const presentation = {
          envelope: {
            ...exampleFinal,
            answerKind: "ANSWER" as const,
            referralReason: null,
            replyText: reply,
            details: { productDetailSelections: selectedPairs },
          },
          verified: {
            schemaVersion: 1 as const,
            brandName: "  Common Shop Name  ",
            locale: "en" as const,
            disposition: "PRODUCT_DETAILS" as const,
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
            platform: "SHOPIFY" as const,
            products: selectedProducts,
          },
          deadlineAt: Date.now() + 15000,
        };
        const composed = await composeAiOutbound(wrapper, {
          conversationId: f.conversationId,
          messageId: f.source.messageId,
          generatedResponse: reply,
          mediaDeadlineAt: Date.now() + 15000,
          ...(withProduct ? { commercePresentation: presentation } : {}),
        });
        if (
          composed.kind !== "ready" ||
          !composed.commonLayout ||
          !composed.multipartPlan
        )
          throw Error("composition");
        if (typeof withProduct === "string") {
          expect(composed.presentedPairs!.length).toBeGreaterThan(0);
          if (brief) expect(composed.presentedPairs).toHaveLength(1);
          else expect(composed.presentedPairs!.length).toBeLessThan(3);
          expect(composed.presentedPairs).toEqual(
            selectedPairs.slice(0, composed.presentedPairs!.length),
          );
          expect(composed.compositeReceipt!.verifiedProducts!.products).toEqual(
            selectedProducts.slice(0, composed.presentedPairs!.length),
          );
          expect(composed.commonLayout.boundaries.body).not.toContain(
            "Catalogue item",
          );
          expect(
            Array.from(composed.multipartPlan.parts[0]!.plan.body).length,
          ).toBeLessThanOrEqual(1024);
        }
        if (
          withProduct === "compact-unknown" ||
          withProduct === "brief-unknown" ||
          withProduct === "concise-unknown"
        )
          f.provider.sendWhatsAppImage.mockRejectedValueOnce(
            new Error("transport uncertain"),
          );
        if (brief) {
          expect(composed.commonLayout.boundaries.header).not.toContain(
            "https://",
          );
          expect(composed.commonLayout.boundaries.body).toContain(
            "Verified product —",
          );
          expect(composed.commonLayout.boundaries.body).not.toContain(
            "Complete verified product narrative",
          );
          expect(composed.commonLayout.boundaries.footer).toContain(
            "Reply STOP to opt out.\nWebsite: " +
              f.common.variables["shop.websiteUrl"],
          );
          expect(
            composed.commonLayout.boundaries.footer.endsWith(
              f.common.variables["checkout.url"],
            ),
          ).toBe(true);
          expect(
            Array.from(
              composed.commonLayout.boundaries.body +
                composed.commonLayout.boundaries.footer,
            ).length,
          ).toBeLessThanOrEqual(1024);
          expect(
            composed.compositeReceipt!.verifiedProducts!.products.map(
              (p) => p.description,
            ),
          ).toEqual(
            selectedProducts
              .slice(0, composed.presentedPairs!.length)
              .map((p) => p.description),
          );
        }
        if (concise) {
          const caption =
            composed.commonLayout.boundaries.body +
            composed.commonLayout.boundaries.footer;
          expect(Array.from(caption).length).toBeLessThanOrEqual(400);
          expect(
            caption.split("\n").filter((line) => line.trim()).length,
          ).toBeLessThanOrEqual(8);
          expect(
            Array.from(reply + composed.commonLayout.boundaries.footer).length,
          ).toBeLessThanOrEqual(1024);
          expect(
            composed.compositeReceipt!.verifiedProducts!.products[0]!
              .description,
          ).toEqual(product.description);
        }
        const reservedUsageBefore = await f.db.usageEvent.count({
          where: { sourceId: f.source.messageId },
        });
        if (withProduct === "concise-stale")
          await f.db.conversation.update({
            where: { id: f.conversationId },
            data: { inboundVersion: 2 },
          });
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
          undefined,
          logo.resolve,
          f.engine,
        );
        const result = await delivery
          .sendPreparedConversation({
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
            compositeReceipt: composed.compositeReceipt!,
            brandMediaPolicy: composed.brandMediaPolicy!,
            expectedControlRevision: 2,
            expectedInboundVersion: 1,
            presentationReceipt: {
              shopId: f.shopId,
              conversationId: f.conversationId,
              messageId: f.source.messageId,
              controlRevision: 2,
              inboundVersion: 1,
              firstPair: withProduct ? pair : null,
            },
            ...(withProduct
              ? {
                  productContextUpdate: presentedProductContext(
                    {
                      schemaVersion: 1,
                      shopId: f.shopId,
                      conversationId: f.conversationId,
                      platform: "SHOPIFY",
                      updatedAt: observedAt,
                      references: selectedProducts.map(
                        ({ productId, variantId, title }) => ({
                          productId,
                          variantId,
                          title,
                          observedAt,
                        }),
                      ),
                    },
                    composed.presentedPairs ?? [],
                    new Date(),
                  ),
                }
              : {}),
          })
          .catch((error) => {
            if (withProduct === "concise-stale") {
              expect(error.message).toBe("MULTIPART_OWNER_STALE");
              return {
                kind: "suppressed" as const,
                reason: "conversation-invalid" as const,
              };
            }
            throw error;
          });
        if (withProduct === "concise-stale") {
          expect(f.provider.sendWhatsAppImage).not.toHaveBeenCalled();
          expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
          expect(
            await f.db.usageEvent.count({
              where: { sourceId: f.source.messageId },
            }),
          ).toBe(reservedUsageBefore);
          expect(
            await f.db.usageEvent.count({
              where: {
                sourceId: f.source.messageId,
                metric: "DELIVERED_WHATSAPP_MESSAGE",
              },
            }),
          ).toBe(0);
          return;
        }
        if (
          withProduct === "compact-unknown" ||
          withProduct === "brief-unknown" ||
          withProduct === "concise-unknown"
        ) {
          expect(result.kind).toBe("admitted");
          expect((await f.list()).map((part) => part.state)).toEqual([
            "UNKNOWN",
          ]);
          await f.engine.continue(f.source.messageId);
          await f.engine.continue(f.source.messageId);
          expect(f.provider.sendWhatsAppImage).toHaveBeenCalledOnce();
          expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
          expect(
            await f.db.usageEvent.count({
              where: {
                sourceId: f.source.messageId,
                metric: "OUTBOUND_AUTOMATED_MESSAGE",
              },
            }),
          ).toBe(1);
          expect(
            await f.db.usageEvent.count({
              where: {
                sourceId: f.source.messageId,
                metric: "DELIVERED_WHATSAPP_MESSAGE",
              },
            }),
          ).toBe(0);
          return;
        }
        expect(result.kind).toBe("admitted");
        expect(f.provider.sendWhatsAppImage).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            caption:
              composed.commonLayout.boundaries.body +
              composed.commonLayout.boundaries.footer,
          }),
        );
        expect(f.provider.sendWhatsAppText).not.toHaveBeenCalled();
        expect(await f.list()).toHaveLength(1);
        await f.delivered(0);
        await f.engine.continue(f.source.messageId);
        expect(
          await f.db.usageEvent.count({
            where: {
              sourceId: f.source.messageId,
              metric: "DELIVERED_WHATSAPP_MESSAGE",
            },
          }),
        ).toBe(1);
        expect(
          await f.db.usageEvent.count({
            where: {
              sourceId: f.source.messageId,
              metric: "OUTBOUND_AUTOMATED_MESSAGE",
            },
          }),
        ).toBe(1);
        expect(
          (
            await f.db.conversationMessage.findUniqueOrThrow({
              where: { id: f.source.messageId },
            })
          ).content,
        ).toBe(composed.text);
        if (withProduct) {
          const context =
            await f.db.commerceConversationProductContext.findUniqueOrThrow({
              where: { conversationId: f.conversationId },
            });
          expect(context.revision).toBe(1);
          expect(context.references).toMatchObject({
            references: selectedPairs,
            presentation: { references: composed.presentedPairs },
          });
        }
      } finally {
        await logo.close();
        await f.close();
      }
    },
    120000,
  );
});
