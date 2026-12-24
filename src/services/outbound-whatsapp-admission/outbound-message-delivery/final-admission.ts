import { isPreparedFollowUpDeferral } from "../../../domain/recovery-outreach-follow-up.js";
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
import { suppressed } from "./delivery-outcome.js";
import { resolveFinalPermitRefusal } from "./final-permit-outcome.js";

export async function revalidateBeforeProvider(
  ctx: Pick<DeliveryContext, "executionEligibility" | "failPrepared">,
  admission: AdmittedOutbound,
  retainPreparedAgentText = false,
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

  if (
    !retainPreparedAgentText ||
    !["SUBSCRIPTION_FROZEN", "SYNC_ERROR"].includes(execution.reason)
  )
    await ctx.failPrepared(admission.messageId);
  return suppressed(
    suppressionReason(execution.reason),
    execution.reason,
    "eligibility",
  );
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
    return suppressed(
      "conversation-invalid",
      "INITIAL_RECOVERY_OWNERSHIP_MISMATCH",
      "final_permit",
    );
  if (
    input.scheduledFollowUp &&
    ownership?.recoveryId !== input.scheduledFollowUp.recoveryId
  )
    return suppressed(
      "conversation-invalid",
      "SCHEDULED_FOLLOW_UP_SCOPE_INVALID",
      "final_permit",
    );
  if (
    input.agentTextReplay?.recoveryId &&
    ownership?.recoveryId !== input.agentTextReplay.recoveryId
  ) {
    return suppressed(
      "conversation-invalid",
      "stale-control-revision",
      "final_permit",
    );
  }
  if (!ownership) {
    if (input.deliveryPlan?.kind === "BRAND_IMAGE") {
      await ctx.failPrepared(input.messageId);
      return suppressed(
        "conversation-invalid",
        "BRAND_MEDIA_OWNER_UNAVAILABLE",
        "final_permit",
      );
    }
    if (input.productContextUpdate) {
      await ctx.failPrepared(input.messageId);
      return suppressed(
        "conversation-invalid",
        "PRODUCT_CONTEXT_OWNER_UNAVAILABLE",
        "final_permit",
      );
    }
    // A recovery-scoped reservation may not bypass the recovery consent/STOP
    // fence merely because ownership resolution returned no row.
    if (input.executionScope === "recovery") {
      await ctx.failPrepared(input.messageId);
      return suppressed(
        "conversation-invalid",
        "RECOVERY_OWNER_UNAVAILABLE",
        "final_permit",
      );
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
      ...(input.turnLease ? { turnLease: input.turnLease } : {}),
    });
    if (permit.kind === "admitted")
      return { kind: "sender", sender: permit.sender };
    if (
      input.agentTextReplay &&
      permit.sourceReasonCode === "sender-assignment-unavailable"
    )
      return suppressed(
        "conversation-invalid",
        permit.sourceReasonCode,
        "final_permit",
      );
    return resolveFinalPermitRefusal(
      ctx,
      input.messageId,
      permit.reason,
      "general",
      permit.sourceReasonCode,
    );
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
    return suppressed(
      "conversation-invalid",
      "PREPARED_MESSAGE_SENDER_INVALID",
      "final_permit",
    );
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
      return suppressed("conversation-invalid", permission.reason, "consent");
    }
    // BG007's legacy HUMAN sender can still use its own provider verifier
    // until it migrates. Automated recovery *must* carry BG001 registration.
    if (!input.template.registration) {
      await ctx.failPrepared(input.messageId);
      return suppressed(
        "TEMPLATE_REGISTRATION_UNAVAILABLE",
        "TEMPLATE_REGISTRATION_UNAVAILABLE",
        "final_permit",
      );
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
      ...(input.agentTextReplay?.recoveryId
        ? { agentTextReplay: input.agentTextReplay }
        : {}),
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
      ...(input.turnLease ? { turnLease: input.turnLease } : {}),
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
      ...(input.scheduledFollowUp
        ? { scheduledFollowUp: input.scheduledFollowUp }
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
  if (
    input.agentTextReplay?.recoveryId &&
    [
      "sender-assignment-unavailable",
      "recipient-suppressed",
      "allowance-funding-unavailable",
    ].includes(permit.reason)
  )
    return suppressed("conversation-invalid", permit.reason, "final_permit");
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
  if (
    input.scheduledFollowUp &&
    (isPreparedFollowUpDeferral(permit.reason) ||
      permit.reason.startsWith("scheduled-follow-up-"))
  )
    return suppressed("conversation-invalid", permit.reason, "final_permit");
  return resolveFinalPermitRefusal(
    ctx,
    input.messageId,
    permit.reason,
    input.initialOutreach ? "recovery-initial" : "recovery",
    undefined,
    input.initialOutreach?.outreachAttemptId,
  );
}
