import type { OutboundAdmissionResult } from "../outbound-whatsapp-admission/outbound-whatsapp-admission.types.js";
import type { ShopExecutionDenialReason } from "../shop-execution-eligibility.service.js";

export function temporaryShopDenial(
  reason: ShopExecutionDenialReason | undefined,
): reason is "SUBSCRIPTION_FROZEN" | "SYNC_ERROR" {
  return reason === "SUBSCRIPTION_FROZEN" || reason === "SYNC_ERROR";
}

export function temporaryAgentReservationRefusal(
  result: Extract<OutboundAdmissionResult, { kind: "suppressed" }>,
): boolean {
  return (
    result.reason === "allowance-funding-held" ||
    result.reason === "subscription-frozen"
  );
}

/** Only known single-response pre-provider refusals may re-enter generation.
 * The existing delivery service owns guarded cleanup. A surviving usage key
 * must be inspected, not interpreted as permission to create another message.
 * Multipart has its own durable owner and must never enter this policy. */
export function agentResponseRetryDisposition(
  result: OutboundAdmissionResult,
  multipart: boolean,
): "immediate" | "deferred" | null {
  if (result.kind !== "suppressed") return null;
  // Preserve the established continuation capacity resumption contract.
  if (result.reason === "allowance-capacity-reopened") return "immediate";
  if (multipart) return null;
  const outcome = result.deliveryOutcome;
  if (!outcome || outcome.providerDispatchState !== "NOT_DISPATCHED")
    return null;
  if (
    outcome.stage === "eligibility" &&
    outcome.disposition === "DEFERRED" &&
    (outcome.reasonCode === "SUBSCRIPTION_FROZEN" ||
      outcome.reasonCode === "SYNC_ERROR")
  )
    return "deferred";
  if (
    outcome.stage === "moderation" &&
    ((outcome.disposition === "DEFERRED" &&
      outcome.reasonCode === "MODERATION_RETRY") ||
      (outcome.disposition === "REPREPARE" &&
        outcome.reasonCode === "MODERATION_ALLOWANCE_STALE"))
  )
    return "deferred";
  if (
    outcome.stage === "final_permit" &&
    outcome.reasonCode === "prepared-checkout-url-stale"
  )
    return "deferred";
  if (
    outcome.stage === "final_permit" &&
    outcome.disposition === "DEFERRED" &&
    [
      "sender-assignment-unavailable",
      "recipient-suppressed",
      "allowance-funding-unavailable",
    ].includes(outcome.reasonCode)
  )
    return "deferred";
  return null;
}
