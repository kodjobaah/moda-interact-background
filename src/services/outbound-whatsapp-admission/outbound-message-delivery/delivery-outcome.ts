import { isRecipientRetryDeferral } from "../../../domain/recovery-recipient-retry-window.js";
import { classifyRecoveryOutreachProviderCode } from "../../../domain/recovery-outreach-retry-policy.js";
import { isDefinitiveWhatsAppError } from "../../whatsapp-provider-rejection.js";
import type { OutboundSuppressionReason } from "../outbound-whatsapp-admission.types.js";

export type DeliveryDisposition =
  | "ACCEPTED"
  | "DELIVERED"
  | "REPREPARE"
  | "DEFERRED"
  | "RECONCILE"
  | "REPAIR_REQUIRED"
  | "PROHIBITED"
  | "SUPERSEDED";

const nextActions = {
  ACCEPTED: "TRACK_RECEIPTS",
  DELIVERED: "COMPLETE",
  REPREPARE: "REPREPARE_CONTENT",
  DEFERRED: "RESUME_WHEN_ELIGIBLE",
  RECONCILE: "RECONCILE_EXISTING_EVIDENCE",
  REPAIR_REQUIRED: "REPAIR_OR_REVIEW",
  PROHIBITED: "DO_NOT_SEND_CURRENT_REQUEST",
  SUPERSEDED: "CLOSE_OR_TRANSFER_STALE_REQUEST",
} as const satisfies Record<DeliveryDisposition, string>;

/** Classification, not persisted state or permission to resend.
 * NOT_DISPATCHED refers to this invocation only. Historical dispatch evidence
 * must still be checked by the existing owner before any new send.
 * A prohibition applies to the current request, not all future communication.
 */
export type DeliveryOutcome = Readonly<{
  disposition: DeliveryDisposition;
  nextAction: (typeof nextActions)[DeliveryDisposition];
  reasonCode: string;
  providerDispatchState: "NOT_DISPATCHED" | "UNKNOWN" | "REJECTED" | "ACCEPTED";
  stage:
    | "preparation"
    | "moderation"
    | "eligibility"
    | "consent"
    | "final_permit"
    | "provider"
    | "receipt"
    | "multipart";
  providerCode?: string;
  sourceReasonCode?: string;
}>;

type RefusalStage = Exclude<DeliveryOutcome["stage"], "provider" | "receipt">;

// Only explicit evidence can classify a refusal as terminal. Unrecognised or
// ambiguous reasons require repair/review rather than authorising another send.
const dispositions = new Map<string, DeliveryDisposition>([
  ...[
    "local-no-contact",
    "woo-local-no-contact",
    "stored-consent-denied",
    "recipient-mismatch",
    "human_messaging_suspended",
    "customer-window-closed",
    "MODERATION_BLOCKED",
  ].map((reason) => [reason, "PROHIBITED"] as const),
  ...[
    "terminal-recovery",
    "woo-observed-order-terminal",
    "woo-recovery-lifetime-elapsed",
    "stale-control-revision",
    "stale-inbound-version",
    "human-controlled",
    "human-inactive",
  ].map((reason) => [reason, "SUPERSEDED"] as const),
  ...[
    "sender-assignment-unavailable",
    "recipient-suppressed",
    "allowance-capacity-reopened",
    "allowance-funding-unavailable",
    "allowance-opening-unavailable",
    "initial-credit-unavailable",
    "woo-recovery-credit-not-reserved",
    "allowance-funding-held",
    "allowance-exhausted",
    "durable-eligibility-unavailable",
    "stored-consent-unavailable",
    "stored-consent-revision-changed",
    "stored-consent-evidence-missing",
    "woo-consent-changed",
    "follow-up-not-due",
    "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
    "TEMPLATE_PROVIDER_STATUS_STALE",
    "SYNC_ERROR",
    "SUBSCRIPTION_FROZEN",
    "CONTRACT_REQUIRED",
    "MODERATION_RETRY",
    "turn-lease-lost",
  ].map((reason) => [reason, "DEFERRED"] as const),
  ...[
    "TEMPLATE_REGISTRATION_UNAVAILABLE",
    "INITIAL_OUTREACH_IMAGE_INVALID",
    "marketing-template-unverified",
    "invalid-presentation",
    "brand-media-stale",
    "recovery-shop-header-stale",
    "prepared-checkout-url-stale",
    "product-context-conflict",
    "moderation_content_stale",
    "woo-prepared-content-changed",
    "INVALID_DELIVERY_PLAN",
    "PRESENTATION_BINDING_INVALID",
    "BRAND_MEDIA_BINDING_INVALID",
    "BRAND_MEDIA_STALE",
    "GENERAL_PREPARED_CONTENT_CHANGED",
    "MODERATION_ALLOWANCE_STALE",
    "automated_template_unsupported",
    "automated_template_invalid_parameters",
    "automated_template_promise_mismatch",
    "automated_template_invalid_header",
    "automated_template_invalid_media",
    "automated_template_invalid_button",
    "automated_template_input_too_large",
  ].map((reason) => [reason, "REPREPARE"] as const),
]);

function outcome(input: Omit<DeliveryOutcome, "nextAction">): DeliveryOutcome {
  return { ...input, nextAction: nextActions[input.disposition] };
}

export function classifyRefusal(
  reasonCode: string,
  stage: RefusalStage,
): DeliveryOutcome {
  const reconcile = [
    "already-admitted-or-sent",
    "duplicate",
    "PREPARATION_WRITE_REFUSED",
    "MULTIPART_OUTCOME_FAILED",
    "MULTIPART_OUTCOME_CANCELLED",
  ].includes(reasonCode);
  return outcome({
    disposition: reconcile
      ? "RECONCILE"
      : isRecipientRetryDeferral(reasonCode)
        ? "DEFERRED"
        : (dispositions.get(reasonCode) ?? "REPAIR_REQUIRED"),
    reasonCode,
    providerDispatchState: reconcile ? "UNKNOWN" : "NOT_DISPATCHED",
    stage,
  });
}

/** Keep existing caller-facing reason codes and add the lossless decision. */
export function suppressed(
  reason: OutboundSuppressionReason,
  reasonCode: string,
  stage: RefusalStage,
  sourceReasonCode?: string,
) {
  return {
    kind: "suppressed" as const,
    reason,
    deliveryOutcome: {
      ...classifyRefusal(reasonCode, stage),
      ...(sourceReasonCode === undefined ? {} : { sourceReasonCode }),
    },
  };
}

export function classifyProviderFailure(error: unknown): DeliveryOutcome {
  if (!isDefinitiveWhatsAppError(error)) {
    // Retain known SDK codes without weakening the existing unknown-outcome
    // fence (including sender mismatch and malformed provider responses).
    const code =
      error instanceof Error && error.name === "WhatsAppServiceError"
        ? (error as Error & { code?: unknown }).code
        : undefined;
    const reasonCode =
      typeof code === "string" &&
      [
        "sender-mismatch",
        "invalid-template-input",
        "invalid-provider-response",
      ].includes(code)
        ? code
        : "PROVIDER_OUTCOME_UNKNOWN";
    return outcome({
      disposition: "RECONCILE",
      reasonCode,
      providerDispatchState: "UNKNOWN",
      stage: "provider",
    });
  }
  if (error.code === "configuration-missing")
    return outcome({
      disposition: "REPAIR_REQUIRED",
      reasonCode: error.code,
      providerDispatchState: "NOT_DISPATCHED",
      stage: "provider",
    });
  const providerCode =
    typeof error.providerCode === "string" &&
    /^[0-9]{1,32}$/.test(error.providerCode)
      ? error.providerCode
      : undefined;
  const category = classifyRecoveryOutreachProviderCode(providerCode ?? null);
  // Existing policy still checks configuration, funding, retry limits and
  // recipient cooldown. A classification alone never grants another send.
  const disposition =
    category === "DO_NOT_RETRY"
      ? "PROHIBITED"
      : category === "TEMPORARY" ||
          category === "RATE_LIMIT" ||
          category === "MARKETING_HOLD"
        ? "DEFERRED"
        : "REPAIR_REQUIRED";
  return outcome({
    disposition,
    reasonCode: error.code,
    providerDispatchState: "REJECTED",
    stage: "provider",
    ...(providerCode ? { providerCode } : {}),
  });
}

export function acceptedOutcome(): DeliveryOutcome {
  return outcome({
    disposition: "ACCEPTED",
    reasonCode: "PROVIDER_ACCEPTED",
    providerDispatchState: "ACCEPTED",
    stage: "receipt",
  });
}

export function receiptFailureOutcome(): DeliveryOutcome {
  return outcome({
    disposition: "RECONCILE",
    reasonCode: "RECEIPT_PERSISTENCE_FAILED",
    providerDispatchState: "ACCEPTED",
    stage: "receipt",
  });
}
