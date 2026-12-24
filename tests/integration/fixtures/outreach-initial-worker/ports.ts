import type { PrismaClient } from "@prisma/client";
import { expect, vi } from "vitest";
import { abandonedCheckoutLookupService } from "../../../../src/services/abandoned-checkout-lookup.service.js";
import { RecoveryOutreachMcpSelectorService } from "../../../../src/services/recovery-offers/recovery-outreach-mcp-selector.service.js";
import { moderationAssessmentService } from "../../../../src/services/conversation-moderation/moderation-assessment.service.js";
import { checkoutRecoveryService } from "../../../../src/services/checkout-recovery.service.js";
import { outboundWhatsAppAdmissionService } from "../../../../src/services/outbound-whatsapp-admission.service.js";
import { WooGuardedInitialSenderService } from "../../../../src/services/woocommerce-recovery/woo-guarded-initial-sender.service.js";
import { WooRecoveryOrchestratorService } from "../../../../src/services/woocommerce-recovery/woo-recovery-orchestrator.service.js";
import { whatsAppService } from "../../../../src/services/whatsapp.service.js";
import { RecoveryTemplatePreparer, recoveryTemplatePreparer } from "../../../../src/services/recovery-template-preparation/recovery-template-preparer.service.js";
import { PrismaRecoveryTemplateRepository } from "../../../../src/services/recovery-template-preparation/recovery-template-repository.js";
import type { PreparedRecoveryTemplate } from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";
import { currentCommonReferenceMatches } from "../../../../src/services/recovery-multipart/common-layout.js";
import { createMediaFixture, type MediaFault } from "../outreach-composite/media.js";
import { publicOrigin } from "../outreach-composite/catalogue.js";
import { recipient } from "../outreach-composite/checkout.js";
import { expectCredits, lifecycleModeration, type LifecycleCheckout } from "../outreach-lifecycle/authority.js";
import { mockShopifyInitialOutreachCatalogue } from "../shopify-initial-outreach-context.fixture.js";
import type { InitialWorkerHarness } from "./harness.js";

/** Replace only external checkout/catalogue/media/provider I/O and the remote
 * moderation classifier. Do not mock initial offer evaluation, recovery
 * admission, billing, sender ownership, dispatch, compensation or finalization. */
export function installInitialWorkerPorts(input: {
  db: PrismaClient;
  h: InitialWorkerHarness;
  f: LifecycleCheckout;
  fault: MediaFault;
  logo: boolean;
  afterAllowedModeration?: () => Promise<void>;
}) {
  const { db, h, f, fault } = input;
  const moderation = lifecycleModeration(db);
  const preparations: PreparedRecoveryTemplate[] = [];
  const assessments: string[] = [];
  const spies: Array<{ mockRestore(): void }> = [];
  const restore = () => {
    for (const spy of spies.reverse()) spy.mockRestore();
    vi.unstubAllEnvs();
  };
  try {
    // Call-through spies: expose the real worker/permit decisions without
    // replacing them, so a negative case cannot pass on the wrong early gate.
    const materialize = vi.spyOn(checkoutRecoveryService, "materializeMaturedCandidate");
    const wooDispatch = vi.spyOn(WooRecoveryOrchestratorService.prototype, "onInitialDispatch");
    const resume = vi.spyOn(outboundWhatsAppAdmissionService, "resumeInitialTemplate");
    const wooSend = vi.spyOn(WooGuardedInitialSenderService.prototype, "sendInitial");
    spies.push(materialize, wooDispatch, resume, wooSend);
    const catalogueReads = mockShopifyInitialOutreachCatalogue(f.lineItems[0]!);
    const selector = RecoveryOutreachMcpSelectorService.prototype;
    spies.push(vi.mocked(selector.connect), vi.mocked(selector.tools), vi.mocked(selector.profile), vi.mocked(selector.close), catalogueReads);
    const lookup = vi.spyOn(abandonedCheckoutLookupService, "lookup").mockImplementation(async request => {
      expect(f.shop.platform).toBe("SHOPIFY");
      expect(request).toMatchObject({ shopId: f.shop.id, shopDomain: f.shop.domain, checkoutToken: f.recovery.checkoutToken });
      return { kind: "found", checkout: {
        shopifyAbandonedCheckoutId: null, abandonedCheckoutUrl: f.checkoutUrl,
        createdAt: f.recovery.detectedAt.toISOString(), completedAt: null,
        shopifyPlus: false, consentReceiptAttribute: { kind: "MISSING" },
        billingPhone: null, shippingPhone: null,
        currencyCode: "GBP", totalPrice: "24.00",
        internationalContext: { languageTag: "en", languageSource: null, countryCode: "GB", currencyCode: "GBP", timeZone: null },
        customer: { shopifyCustomerId: "gid://shopify/Customer/123456789", email: null, phone: `+${recipient}`, firstName: null, lastName: null },
        authoritativeCheckoutAttributes: { kind: "available", values: [] },
        lineItems: f.lineItems.map(line => ({ ...line, sku: null })),
      } };
    });
    spies.push(lookup);
    spies.push(vi.spyOn(whatsAppService, "sendWhatsAppTemplate").mockImplementation(async request => {
      expect(request.to).toBe(recipient);
      expect(preparations).toHaveLength(1);
      expect(assessments).toHaveLength(1);
      expect(request.templateName).toBe(preparations[0]!.providerTemplateName);
      await expectCredits(db, f.shop.id, 1, 0);
      return h.provider.provider.sendWhatsAppTemplate(request);
    }));
    spies.push(vi.spyOn(whatsAppService, "sendWhatsAppText").mockImplementation(async () => { throw new Error("Unexpected free-form send in initial worker test"); }));
    spies.push(vi.spyOn(whatsAppService, "sendWhatsAppImage").mockImplementation(async () => { throw new Error("Unexpected standalone image in initial worker test"); }));
    spies.push(vi.spyOn(recoveryTemplatePreparer, "prepare").mockImplementation(async request => {
      expect(request.shopId).toBe(f.shop.id);
      expect(request.stage).toBe("INITIAL");
      expect(request.outreachEvaluation).toMatchObject({ kind: "ready", shopId: f.shop.id, runId: f.attempt.id, offerDecision: { kind: "NO_VERIFIED_OFFER" } });
      const [candidate] = request.initialProductImages ?? [];
      if (!candidate)
        throw new Error("Worker did not supply a basket image candidate");
      expect(request.initialProductImages).toEqual([
        {
          shopId: f.shop.id,
          checkoutRecoveryId: f.recovery.id,
          outreachAttemptId: f.attempt.id,
          generation: f.recovery.generation,
          productId: f.lineItems[0]!.productId,
          variantId: f.lineItems[0]!.variantId,
        },
      ]);
      await expectCredits(db, f.shop.id, 0, 0);
      const media = await createMediaFixture(
        db,
        { ...candidate, stage: "INITIAL" },
        fault,
      );
      const resolveProduct = vi.spyOn(media.resolver, "prepareForBinding");
      if (input.logo) await media.addLogo(f.shop.domain);
      const preparer = new RecoveryTemplatePreparer(
        new PrismaRecoveryTemplateRepository(db),
        async () => h.accountId,
        async () => null,
        [new URL(publicOrigin).hostname],
        () => new Date(),
        media.logger,
        () => media.resolver,
        (ref) => db.$transaction((tx) => currentCommonReferenceMatches(tx, ref)),
        media.prepare,
      );
      const result = await preparer.prepare(request);
      expect(resolveProduct).toHaveBeenCalledExactlyOnceWith(
        { ...candidate, stage: "INITIAL" },
        expect.any(AbortSignal),
      );
      if (result.outcome !== "prepared") throw new Error(`Initial worker template refused: ${result.reason}`);
      expect(result.purpose).toBe("INITIAL_NO_OFFER");
      if (fault === "none") {
        expect(result.outreachComposite?.image.provenance).toMatchObject({ shopId: f.shop.id, checkoutRecoveryId: f.recovery.id, outreachAttemptId: f.attempt.id, stage: "INITIAL", platform: f.shop.platform });
        if (input.logo) expect(result.outreachComposite!.image.provenance.logo).not.toBeNull();
        else expect(result.outreachComposite!.image.provenance.logo).toBeNull();
        expect(media.compositeKeys.size).toBe(1);
      } else {
        expect(result.outreachComposite).toBeUndefined();
        if (fault === "missing-product") {
          expect(media.logger.warn).toHaveBeenCalledWith(
            "recovery_product_media.unavailable",
            expect.objectContaining({ reasonCode: "PRODUCT_IMAGE_UNAVAILABLE" }),
          );
        }
        expect(media.compositeKeys.size).toBe(0);
      }
      preparations.push(result);
      return result;
    }));
    spies.push(vi.spyOn(moderationAssessmentService, "assessText").mockImplementation(async request => {
      expect(request.shopId).toBe(f.shop.id);
      expect(request.conversationId).toBe(f.conversation.id);
      expect(preparations).toHaveLength(1);
      if (request.subject.kind !== "AUTOMATION_MESSAGE") throw new Error("Expected outbound automation moderation");
      const result = await moderation.assessText(request);
      expect(result.kind).toBe("allow");
      await expectCredits(db, f.shop.id, 1, 0);
      assessments.push(request.subject.messageId);
      expect(assessments).toHaveLength(1);
      await input.afterAllowedModeration?.();
      return result;
    }));
    spies.push(vi.spyOn(moderationAssessmentService, "requireCurrentAllowance").mockImplementation(request => moderation.requireCurrentAllowance(request)));
    return { preparations, assessments, catalogueReads, lookup, materialize, wooDispatch, resume, wooSend, restore };
  } catch (error) {
    restore();
    throw error;
  }
}
