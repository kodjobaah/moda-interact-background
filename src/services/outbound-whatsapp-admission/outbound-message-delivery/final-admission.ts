import { isRecipientRetryDeferral } from "../../../domain/recovery-recipient-retry-window.js";
import type {
  OutboundSendFenceService,
  RecoveryMarketingPermit,
} from "../../recovery-conversation/outbound-send-fence.service.js";
import type { OutboundAdmissionResult } from "../outbound-whatsapp-admission.types.js";
import { suppressionReason } from "../outbound-delivery-errors.js";
import type { StoredRecoveryConsentReader } from "../../recovery-conversation/recovery-stored-consent.service.js";
import type {
  AdmittedOutbound,
  FenceProviderInput,
  SenderPermit,
} from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";
import { deliveryLogger } from "./logging.js";

export const templateSuppression = (reason: string) =>
  reason === "TEMPLATE_REGISTRATION_UNAVAILABLE" ||
  reason === "TEMPLATE_PROVIDER_STATUS_UNRESOLVED" ||
  reason === "TEMPLATE_PROVIDER_STATUS_STALE";

export async function revalidateBeforeProvider(
  ctx: Pick<DeliveryContext, "executionEligibility" | "failPrepared">,
  admission: AdmittedOutbound,
): Promise<Extract<OutboundAdmissionResult, { kind: "suppressed" }> | null> {
  const execution =
    admission.executionScope === "recovery"
      ? await ctx.executionEligibility.evaluate(
          admission.shopId,
          undefined,
          "recovery",
        )
      : await ctx.executionEligibility.evaluate(admission.shopId);
  if (execution.allowed) return null;

  await ctx.failPrepared(admission.messageId);
  return {
    kind: "suppressed",
    reason: suppressionReason(execution.reason),
  };
}

/** Both general and recovery sends must commit a final Shop-ordered permit
 * before Meta I/O. Never recapture a recovery turn revision after takeover.
 */
export async function fenceProviderSend(
  ctx: Pick<
    DeliveryContext,
    | "database"
    | "failPrepared"
    | "generalFence"
    | "ownership"
    | "recoveryConsent"
    | "recoveryFence"
  >,
  input: FenceProviderInput,
): Promise<SenderPermit> {
  const ownership = await ctx.ownership.readTurnOwnership(input.conversationId);
  if (
    input.initialOutreach &&
    ownership?.recoveryId !== input.initialOutreach.recoveryId
  )
    return { kind: "suppressed", reason: "conversation-invalid" };
  if (!ownership) {
    if (input.deliveryPlan?.kind === "BRAND_IMAGE") {
      await ctx.failPrepared(input.messageId);
      return { kind: "suppressed", reason: "conversation-invalid" };
    }
    if (input.productContextUpdate) {
      await ctx.failPrepared(input.messageId);
      return { kind: "suppressed", reason: "conversation-invalid" };
    }
    // A recovery-scoped reservation may not bypass the recovery consent/STOP
    // fence merely because ownership resolution returned no row.
    if (input.executionScope === "recovery") {
      await ctx.failPrepared(input.messageId);
      return { kind: "suppressed", reason: "conversation-invalid" };
    }
    const permit = await ctx.generalFence.admitFinalSend({
      shopId: input.shopId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      recipient: input.to,
      expectedContent: input.expectedContent,
      ...(input.deliveryPlan
        ? {
            deliveryPlan: input.deliveryPlan,
            presentationReceipt: input.presentationReceipt,
            expectedControlRevision: input.expectedControlRevision,
          }
        : {}),
      ...(input.expectedInboundVersion === undefined
        ? {}
        : { expectedInboundVersion: input.expectedInboundVersion }),
    });
    if (permit.kind === "admitted")
      return { kind: "sender", sender: permit.sender };
    if (permit.reason === "already-admitted-or-sent")
      return { kind: "suppressed", reason: "duplicate" };
    await ctx.failPrepared(input.messageId);
    return { kind: "suppressed", reason: "conversation-invalid" };
  }
  const message = await ctx.database.conversationMessage.findUnique({
    where: { id: input.messageId },
    select: { senderType: true },
  });
  if (
    !message ||
    (message.senderType !== "AGENT" && message.senderType !== "AUTOMATION")
  ) {
    await ctx.failPrepared(input.messageId);
    return { kind: "suppressed", reason: "conversation-invalid" };
  }
  let proactive: RecoveryMarketingPermit | undefined;
  if (input.template) {
    // Stored-consent preflight is performed outside SQL; no Meta GET.
    // A changed consent/STOP revision is independently caught inside the
    // Shop-locked final permit; this check cannot perform Shopify GraphQL.
    let permission: Awaited<
      ReturnType<StoredRecoveryConsentReader["preflight"]>
    >;
    try {
      permission = await ctx.recoveryConsent.preflight({
        shopId: input.shopId,
        recoveryId: ownership.recoveryId,
        recipient: input.to,
      });
    } catch (error) {
      deliveryLogger.error("shopify.consent.outbound.blocked", {
        shopId: input.shopId,
        recoveryId: ownership.recoveryId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        operation: "proactive_final_send",
        stage: "consent_preflight",
        outcome: "retryable_failure",
        reasonCode: "CONSENT_PREFLIGHT_FAILED",
        error,
      });
      throw error;
    }
    if (permission.kind !== "allowed") {
      deliveryLogger.info("shopify.consent.outbound.blocked", {
        shopId: input.shopId,
        recoveryId: ownership.recoveryId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        operation: "proactive_final_send",
        stage: "consent_preflight",
        outcome: "blocked",
        reasonCode: permission.reason,
      });
      await ctx.failPrepared(input.messageId);
      return { kind: "suppressed", reason: "conversation-invalid" };
    }
    // BG007's legacy HUMAN sender can still use its own provider verifier
    // until it migrates. Automated recovery *must* carry BG001 registration.
    if (!input.template.registration) {
      await ctx.failPrepared(input.messageId);
      return {
        kind: "suppressed",
        reason: "TEMPLATE_REGISTRATION_UNAVAILABLE",
      };
    }
    proactive = {
      verifiedCategory: "MARKETING",
      templateName: input.template.name,
      languageCode: input.template.languageCode,
      consent: permission.snapshot,
      templateRegistration: input.template.registration,
      ...(input.template.parameters
        ? { templateParameters: input.template.parameters }
        : {}),
    };
  }
  let permit: Awaited<ReturnType<OutboundSendFenceService["admitFinalSend"]>>;
  try {
    permit = await ctx.recoveryFence.admitFinalSend({
      senderType: message.senderType,
      ...(input.recoveryShopHeader
        ? { recoveryShopHeader: input.recoveryShopHeader }
        : {}),
      conversationId: input.conversationId,
      shopId: input.shopId,
      recoveryId: ownership.recoveryId,
      expectedControlRevision:
        input.expectedControlRevision ?? ownership.revision,
      ...(input.expectedInboundVersion === undefined
        ? {}
        : { expectedInboundVersion: input.expectedInboundVersion }),
      messageId: input.messageId,
      recipient: input.to,
      now: new Date(),
      expectedContent: input.expectedContent,
      ...(input.productContextUpdate
        ? {
            productContextUpdate: input.productContextUpdate,
            expectedContent: input.expectedContent,
          }
        : {}),
      ...(proactive ? { proactive } : {}),
      deliveryKind: input.deliveryKind,
      ...(input.deliveryPlan
        ? {
            deliveryPlan: input.deliveryPlan,
            presentationReceipt: input.presentationReceipt,
            expectedContent: input.expectedContent,
          }
        : {}),
      ...(input.initialOutreach
        ? { initialOutreach: input.initialOutreach }
        : {}),
    });
  } catch (error) {
    if (proactive) {
      deliveryLogger.error("shopify.consent.outbound.blocked", {
        shopId: input.shopId,
        recoveryId: ownership.recoveryId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        operation: "proactive_final_send",
        stage: "postgresql_final_fence",
        outcome: "retryable_failure",
        reasonCode: "FINAL_SEND_FENCE_FAILED",
        error,
      });
    }
    throw error;
  }
  if (permit.kind === "admitted")
    return { kind: "sender", sender: permit.sender };
  if (proactive) {
    deliveryLogger.info("shopify.consent.outbound.blocked", {
      shopId: input.shopId,
      recoveryId: ownership.recoveryId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      operation: "proactive_final_send",
      stage: "postgresql_final_fence",
      outcome: "blocked",
      reasonCode: permit.reason,
    });
  }
  if (input.initialOutreach && isRecipientRetryDeferral(permit.reason))
    return { kind: "suppressed", reason: permit.reason };
  if (permit.reason === "allowance-capacity-reopened")
    return { kind: "suppressed", reason: "allowance-capacity-reopened" };
  if (permit.reason !== "already-admitted-or-sent") {
    await ctx.failPrepared(input.messageId);
  }
  return {
    kind: "suppressed",
    reason: templateSuppression(permit.reason)
      ? (permit.reason as
          | "TEMPLATE_REGISTRATION_UNAVAILABLE"
          | "TEMPLATE_PROVIDER_STATUS_UNRESOLVED"
          | "TEMPLATE_PROVIDER_STATUS_STALE")
      : "conversation-invalid",
  };
}
