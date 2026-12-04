import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import type { OutboundAdmissionResult } from "../outbound-whatsapp-admission.types.js";
import { initialOutreachDiagnostic } from "../outbound-provider-failure.service.js";
import type { TemplateDispatchState } from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";
import { deliveryLogger } from "./logging.js";
import {
  acceptedOutcome,
  classifyProviderFailure,
  receiptFailureOutcome,
} from "./delivery-outcome.js";
import { markSent } from "./receipt.js";

export async function dispatchTemplate(
  ctx: Pick<DeliveryContext, "database" | "provider" | "providerFailure">,
  state: TemplateDispatchState,
  dispatchSender: WhatsAppSenderIdentity,
): Promise<OutboundAdmissionResult> {
  const {
    admission,
    input,
    initial,
    identity,
    retry,
    prepared,
    outboundText,
    noticePlan,
  } = state;
  if (retry)
    deliveryLogger.info("recovery.delivery_retry.dispatch_admitted", {
      ...retry,
      stage: "provider_permit_committed",
      providerAccountId: dispatchSender.providerAccountId,
      providerPhoneNumberId: dispatchSender.providerPhoneNumberId,
    });
  const credentialDiagnosticContext = {
    ...(identity.recoveryId ? { checkoutRecoveryId: identity.recoveryId } : {}),
    ...(identity.attemptId ? { outreachAttemptId: identity.attemptId } : {}),
    conversationId: identity.conversationId,
  };
  let result: { providerMessageId: string; providerStatus?: string };
  try {
    result = prepared
      ? await ctx.provider.sendWhatsAppTemplate({
          ...prepared.providerInput,
          expectedSender: dispatchSender!,
          ...(process.env.MODA_WHATSAPP_CREDENTIAL_DIAGNOSTICS_ENABLED === "1"
            ? { credentialDiagnosticContext }
            : {}),
        })
      : noticePlan && noticePlan.kind !== "TEXT"
        ? await ctx.provider.sendWhatsAppImage({
            to: input.to,
            link: noticePlan.image.publicUrl,
            caption: outboundText,
            expectedSender: dispatchSender!,
            ...(process.env.MODA_WHATSAPP_CREDENTIAL_DIAGNOSTICS_ENABLED === "1"
              ? { credentialDiagnosticContext }
              : {}),
          })
        : await ctx.provider.sendWhatsAppText({
            to: input.to,
            text: outboundText,
            expectedSender: dispatchSender!,
            ...(process.env.MODA_WHATSAPP_CREDENTIAL_DIAGNOSTICS_ENABLED === "1"
              ? { credentialDiagnosticContext }
              : {}),
          });
  } catch (error) {
    if (retry)
      deliveryLogger.error("recovery.delivery_retry.dispatch_failed", {
        ...retry,
        stage: "provider_http",
        deliveryOutcome: classifyProviderFailure(error),
        sourceError: initialOutreachDiagnostic(error),
      });
    if (initial)
      deliveryLogger.error("outbound.initial.send.failed", {
        ...identity,
        stage: "provider_http",
        deliveryOutcome: classifyProviderFailure(error),
        sourceError: initialOutreachDiagnostic(error),
      });
    if (!initial && !retry)
      deliveryLogger.error("outbound.template.send.failed", {
        ...identity,
        stage: "provider_http",
        deliveryOutcome: classifyProviderFailure(error),
        sourceError: initialOutreachDiagnostic(error),
      });
    try {
      await ctx.providerFailure.afterProviderError(
        admission.messageId,
        input.to,
        error,
        initial,
      );
    } catch (reconciliationError) {
      // Retain BOTH the provider/local-send error and the reconciliation
      // failure. The Woo worker must not acknowledge an uncertain outcome.
      if (initial) {
        deliveryLogger.error("outbound.initial.cleanup.failed", {
          ...identity,
          stage: "provider_reconciliation",
          sendError: initialOutreachDiagnostic(error),
          reconciliationError: initialOutreachDiagnostic(reconciliationError),
        });
        throw new AggregateError(
          [error, reconciliationError],
          "WOO_PROVIDER_OUTCOME_RECONCILIATION_FAILED",
          { cause: reconciliationError },
        );
      }
      deliveryLogger.error("outbound.template.reconciliation.failed", {
        ...identity,
        sendError: initialOutreachDiagnostic(error),
        reconciliationError: initialOutreachDiagnostic(reconciliationError),
      });
      throw reconciliationError;
    }
    throw error;
  }
  try {
    await markSent(
      ctx,
      admission.conversationId,
      admission.messageId,
      result.providerMessageId,
    );
  } catch (error) {
    if (retry)
      deliveryLogger.error("recovery.delivery_retry.dispatch_failed", {
        ...retry,
        stage: "receipt_persistence",
        deliveryOutcome: receiptFailureOutcome(),
        sourceError: initialOutreachDiagnostic(error),
      });
    if (initial)
      deliveryLogger.error("outbound.initial.send.failed", {
        ...identity,
        stage: "receipt_persistence",
        deliveryOutcome: receiptFailureOutcome(),
        sourceError: initialOutreachDiagnostic(error),
      });
    if (!initial && !retry)
      deliveryLogger.error("outbound.template.send.failed", {
        ...identity,
        stage: "receipt_persistence",
        deliveryOutcome: receiptFailureOutcome(),
        sourceError: initialOutreachDiagnostic(error),
      });
    throw error;
  }
  if (retry)
    deliveryLogger.info("recovery.delivery_retry.provider_accepted", {
      ...retry,
      providerMessageId: result.providerMessageId,
      deliveryConfirmed: false,
      stage: "receipt_persisted",
    });
  return { ...admission, deliveryOutcome: acceptedOutcome() };
}
