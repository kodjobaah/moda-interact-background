import { randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "vitest";
import { PostgresModerationAssessmentService } from "../../../../src/services/conversation-moderation/moderation-assessment.service.js";
import type { ModerationOperation } from "../../../../src/services/conversation-moderation/moderation-operation.js";
import { recipient, type seedCheckout } from "../outreach-composite/checkout.js";

export type LifecycleCheckout = Awaited<ReturnType<typeof seedCheckout>>;

/** Give the disposable merchant two genuine Free credits. No reservation or
 * usage rows are fabricated: the production admission and settlement own them. */
export async function seedFunding(db: PrismaClient, f: LifecycleCheckout) {
  const shopId = f.shop.id;
  const plan = await db.billingPlan.create({
    data: {
      shopifyPlanHandle: `outreach-lifecycle-${randomUUID()}`,
      name: "Disposable outreach lifecycle",
      kind: "FREE",
      active: true,
    },
  });
  const feature = await db.feature.upsert({
    where: { key: "checkout_recovery" },
    create: {
      key: "checkout_recovery",
      displayName: "Checkout recovery",
      activationMode: "MERCHANT_OPT_IN",
    },
    update: {},
  });
  expect(feature.active).toBe(true);
  await db.shop.update({
    where: { id: shopId },
    data: { status: "ACTIVE", onboardingCompleted: true, defaultCountryCode: "GB" },
  });
  await db.shopSettings.create({
    data: { shopId, recoveryOfferMode: "NONE", followUpEnabled: true, followUpDelayMinutes: 60 },
  });
  await db.billingPlanFeature.create({ data: { planId: plan.id, featureId: feature.id } });
  if (feature.activationMode === "MERCHANT_OPT_IN")
    await db.shopFeaturePreference.create({ data: { shopId, featureId: feature.id, enabled: true } });
  await db.subscription.create({
    data: { shopId, planId: plan.id, status: "ACTIVE", observedShopifyPlanHandle: plan.shopifyPlanHandle },
  });
  await db.platformBillingPolicy.upsert({
    where: { id: "default" },
    create: { id: "default", absoluteOutboundHardLimit: 20, defaultWarningPercent: 80 },
    update: {},
  });
  await db.shopEntitlementCounter.create({
    data: { shopId, counter: "LIFETIME_FREE_RECOVERY_CREDITS", grantedQuantity: 2 },
  });
}

/** Seed the platform's actual current consent projection and immutable witness
 * together. UNKNOWN is intentionally left without a fabricated grant. */
export async function seedConsent(db: PrismaClient, f: LifecycleCheckout, grant: boolean) {
  const shopId = f.shop.id;
  const woo = f.shop.platform === "WOOCOMMERCE";
  const installation = woo
    ? await db.wooCommerceInstallation.findUniqueOrThrow({ where: { shopId } })
    : null;
  const customer = await db.customer.create({
    data: { shopId, phone: `+${recipient}`, ...(woo ? {} : { shopifyCustomerId: "gid://shopify/Customer/123456789" }) },
  });
  const at = new Date();
  await db.$transaction(async (tx) => {
    const phone = await tx.customerPhone.create({
      data: {
        customerId: customer.id,
        phone: `+${recipient}`,
        ...(grant ? {} : { whatsappCanonicalPhone: recipient, whatsappPhoneVerifiedAt: at }),
      },
    });
    if (grant) {
      await tx.customerPhone.update({
        where: { id: phone.id },
        data: {
          whatsappCanonicalPhone: recipient,
          whatsappPhoneVerifiedAt: at,
          whatsappConsentPurpose: "WHATSAPP_CHECKOUT_RECOVERY",
          whatsappConsentDecision: "GRANTED",
          whatsappConsentSource: woo ? "WOO_MODA_CHECKBOX" : "SHOPIFY_NATIVE",
          whatsappConsentProviderObservedAt: at,
          whatsappConsentVerifiedAt: at,
          whatsappConsentRevision: { increment: 1 },
          whatsappConsentDecisionSequence: { increment: 1 },
        },
      });
      await tx.whatsAppConsentEvidence.create({
        data: {
          eventId: randomUUID(), shopId, installationId: installation?.id ?? null,
          customerId: customer.id, customerPhoneId: phone.id, canonicalPhone: recipient,
          purpose: "WHATSAPP_CHECKOUT_RECOVERY", decision: "GRANT", decisionAt: at,
          decisionSequence: 1n, phoneConsentRevision: 1n, payloadDigest: Uint8Array.from(randomBytes(32)),
          disclosureText: "Receive WhatsApp checkout recovery messages.", disclosureVersion: "test-v1", disclosureLocale: "en",
        },
      });
    }
    await tx.checkoutRecovery.update({ where: { id: f.recovery.id }, data: { customerId: customer.id } });
    await tx.conversation.update({ where: { id: f.conversation.id }, data: { customerId: customer.id } });
  });
  return customer.id;
}

/** Persist actual ALLOW assessments; only the external classifier is replaced. */
export function lifecycleModeration(db: PrismaClient) {
  const operation: ModerationOperation = {
    moderation: { key: "omini.moderation", version: 1, value: { baseUrl: "http://127.0.0.1:1/v1/moderations", modelId: "omni-moderation-latest" } },
    providerVersion: 1,
    openAiApiKey: "disposable-test-only",
  };
  return new PostgresModerationAssessmentService(
    db,
    async () => ({ flagged: false, categories: { harassment: false }, categoryScores: { harassment: 0.01 }, returnedModel: "omni-moderation-latest" }),
    undefined,
    async () => operation,
  );
}

export async function expectCredits(db: PrismaClient, shopId: string, reserved: number, committed: number) {
  expect(await db.shopEntitlementCounter.findUniqueOrThrow({
    where: { shopId_counter: { shopId, counter: "LIFETIME_FREE_RECOVERY_CREDITS" } },
  })).toMatchObject({ grantedQuantity: 2, reservedQuantity: reserved, committedQuantity: committed });
  expect(await db.usageReservation.count({ where: { shopId, status: "RESERVED" } })).toBe(reserved);
  expect(await db.usageReservation.count({ where: { shopId, status: "COMMITTED" } })).toBe(committed);
  expect(await db.usageEvent.count({ where: { shopId, metric: "RECOVERY_CONVERSATION" } })).toBe(committed);
}
