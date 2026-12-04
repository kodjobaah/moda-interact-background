import type { PrismaClient } from "@prisma/client";
import { expect } from "vitest";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { OutboundWhatsAppAdmissionService } from "../../../../src/services/outbound-whatsapp-admission.service.js";
import { conversationMessageService } from "../../../../src/services/conversation.message.service.js";
import { OutboundMessageDeliveryService } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery.service.js";
import { WooGuardedInitialSenderService } from "../../../../src/services/woocommerce-recovery/woo-guarded-initial-sender.service.js";
import { AiTurnOwnershipService } from "../../../../src/services/recovery-conversation/ai-turn-ownership.service.js";
import { OutboundSendFenceService } from "../../../../src/services/recovery-conversation/outbound-send-fence.service.js";
import { recoveryRuntimeEligibility } from "../../../../src/services/recovery-conversation/recovery-runtime-eligibility.service.js";
import { RecoveryStoredConsentService } from "../../../../src/services/recovery-conversation/recovery-stored-consent.service.js";
import { RecoveryTemplatePreparer } from "../../../../src/services/recovery-template-preparation/recovery-template-preparer.service.js";
import { PrismaRecoveryTemplateRepository } from "../../../../src/services/recovery-template-preparation/recovery-template-repository.js";
import type { RecoveryTemplatePreparationInput } from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";
import { currentCommonReferenceMatches } from "../../../../src/services/recovery-multipart/common-layout.js";
import { templateSendFields } from "../../../../src/services/recovery-template-integration/prepared-template-send.js";
import { recoveryBillingService, type RecoveryBillingAdmission } from "../../../../src/services/recovery-billing.service.js";
import { publicOrigin } from "../outreach-composite/catalogue.js";
import { recipient, brandName, basketSummary } from "../outreach-composite/checkout.js";
import { createMediaFixture, type MediaFault } from "../outreach-composite/media.js";
import type { startArch040BackgroundMocks } from "../arch040-background-mocks.fixture.js";
import { lifecycleModeration, type LifecycleCheckout } from "./authority.js";

export async function prepareLifecycleTemplate(db: PrismaClient, f: LifecycleCheckout, request: RecoveryTemplatePreparationInput, fault: MediaFault) {
  const media = await createMediaFixture(db, request.productImage!, fault);
  const preparer = new RecoveryTemplatePreparer(
    new PrismaRecoveryTemplateRepository(db), async () => request.senderWabaId,
    async () => null, [new URL(publicOrigin).hostname], () => new Date(), media.logger,
    () => media.resolver, ref => db.$transaction(tx => currentCommonReferenceMatches(tx, ref)), media.prepare,
  );
  const prepared = await preparer.prepare(request);
  if (prepared.outcome !== "prepared") throw new Error(`Preparation refused: ${prepared.reason}`);
  expect(prepared.purpose).toBe(`${request.stage}_NO_OFFER`);
  const fields = templateSendFields(prepared, f.promise);
  expect(fields.bodyParameters).toEqual([brandName, basketSummary, f.website, f.checkoutUrl]);
  if (fault === "none") {
    expect(prepared.outreachComposite?.image.provenance).toMatchObject({
      shopId: f.shop.id, checkoutRecoveryId: f.recovery.id, outreachAttemptId: request.productImage!.outreachAttemptId,
      stage: request.stage, platform: f.shop.platform, logo: null,
    });
    expect(fields.imageHeader?.link).toBe(prepared.outreachComposite!.image.publicUrl);
  } else {
    expect(prepared.outreachComposite).toBeUndefined();
    expect(fields.imageHeader).toBeUndefined();
    expect(media.logger.warn).toHaveBeenCalledWith("recovery.outreach.composite_omitted", expect.objectContaining({ reason: "PRODUCT_IMAGE_UNAVAILABLE" }));
  }
  return { prepared, fields };
}
export type LifecycleTemplate = Awaited<ReturnType<typeof prepareLifecycleTemplate>>;

export async function reserveCredit(f: LifecycleCheckout, attemptId: string) {
  const scope = { shopId: f.shop.id, recoveryId: f.recovery.id, outreachAttemptId: attemptId };
  const funding = await recoveryBillingService.admit(scope);
  if (funding.kind !== "admitted") throw new Error(`Credit admission refused: ${funding.reason}`);
  const current = await recoveryBillingService.revalidateBeforeProvider({ ...scope, admission: funding.admission });
  if (current.kind !== "admitted") throw new Error(`Credit revalidation refused: ${current.reason}`);
  expect(current.admission.kind).toBe("lifetime-free");
  return current.admission;
}

/** Use each platform's actual sender, not a direct emulator call. Consent,
 * moderation, allowance, final registration checks and provider dispatch stay live. */
export function lifecycleSender(db: PrismaClient, harness: Awaited<ReturnType<typeof startArch040BackgroundMocks>>) {
  const consent = new RecoveryStoredConsentService(db);
  const moderation = lifecycleModeration(db);
  const ownership = new AiTurnOwnershipService(db);
  const fence = new OutboundSendFenceService(db, recoveryRuntimeEligibility);
  const outbound = new OutboundWhatsAppAdmissionService(db, undefined, harness.provider as never, undefined, undefined, undefined, moderation, ownership, fence, consent);
  const delivery = new OutboundMessageDeliveryService(db, harness.provider as never, undefined, ownership, fence, moderation, undefined, undefined, consent);
  const woo = new WooGuardedInitialSenderService(
    { read: async () => ({ kind: "none-observed" }) },
    createLogger({ serviceName: "outreach-lifecycle-test", environment: "test" }), outbound, delivery,
  );
  return {
    outbound, consent,
    async send(f: LifecycleCheckout, customerId: string, attemptId: string, stage: "INITIAL" | "FOLLOW_UP", template: LifecycleTemplate, funding: RecoveryBillingAdmission, snapshot: Awaited<ReturnType<typeof consent.preflight>>) {
      const idempotencyKey = `recovery-outreach:${attemptId}`;
      if (stage === "INITIAL" && f.shop.platform === "WOOCOMMERCE") {
        if (snapshot.kind !== "allowed" || !snapshot.snapshot?.woo) throw new Error("Woo consent witness required");
        return woo.sendInitial({
          recovery: { id: f.recovery.id, shopId: f.shop.id, checkoutToken: f.recovery.checkoutToken, customerId, completedAt: null, status: "DETECTED", shop: { platform: "WOOCOMMERCE", status: "ACTIVE" } },
          attemptId, conversationId: f.conversation.id, recipient, consent: snapshot.snapshot.woo,
          template: { name: template.fields.templateName, languageCode: template.fields.languageCode, canonicalLanguageTag: template.prepared.canonicalLanguageTag, verifiedCategory: "MARKETING", sendFields: template.fields },
          idempotencyKey, recoveryCreditSourceKey: funding.sourceKey,
        });
      }
      if (stage === "INITIAL") {
        // Mirror the Shopify initiation service: reserve, then resume the
        // exact initial admission through its recovery-scoped entrypoint.
        const scope = {
          shopId: f.shop.id,
          recoveryId: f.recovery.id,
          outreachAttemptId: attemptId,
        };
        const resume = (messageId: string) =>
          outbound.resumeInitialTemplate({
            ...scope,
            messageId,
            recoveryCreditSourceKey: funding.sourceKey,
            template: { ...template.fields, to: recipient },
          });
        const progress = await outbound.inspectInitialOutreachAdmission(scope);
        if (progress.kind === "held") {
          throw new Error(`Initial admission held: ${progress.reason}`);
        }
        // On a replay, the real resume entrypoint rejects terminal evidence;
        // do not synthesize a duplicate result in the test driver.
        if (progress.kind !== "absent") return resume(progress.message.id);
        const admission = await outbound.reserve({
          shopId: f.shop.id,
          conversationId: f.conversation.id,
          senderType: "AUTOMATION",
          idempotencyKey,
          recoveryCreditSourceKey: funding.sourceKey,
          initialOutreach: scope,
          content: conversationMessageService.buildRecoveryTemplateDescriptor({
            purpose: template.prepared.purpose,
            templateName: template.prepared.providerTemplateName,
            canonicalLanguageTag: template.prepared.canonicalLanguageTag,
            providerLanguageCode: template.prepared.providerLanguageCode,
          }),
        });
        if (admission.kind !== "admitted") return admission;
        return resume(admission.messageId);
      }
      return outbound.sendTemplate({
        shopId: f.shop.id, conversationId: f.conversation.id, senderType: "AUTOMATION", expectedControlRevision: 0,
        idempotencyKey, recoveryCreditSourceKey: funding.sourceKey, to: recipient, ...template.fields,
      });
    },
  };
}
