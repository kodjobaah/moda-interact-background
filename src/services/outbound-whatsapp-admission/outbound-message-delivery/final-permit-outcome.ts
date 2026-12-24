import { isOriginalInitialTemplatePermitDeferral } from "../../../domain/initial-preparation-deferral.js";
import { isRecipientRetryDeferral } from "../../../domain/recovery-recipient-retry-window.js";
import type { OutboundSuppressionReason } from "../outbound-whatsapp-admission.types.js";
import type { SuppressedOutbound } from "./contracts.js";
import { suppressed } from "./delivery-outcome.js";
import type { DeliveryContext } from "./dependencies.js";

type FinalPermitScope =
  "general" | "recovery" | "recovery-initial" | "woo-initial";

type RefusalPolicy = {
  reason: OutboundSuppressionReason;
  cleanupPrepared: boolean;
};

/** Preserve the existing scope-specific result and cleanup contract. A final
 * permit can already have reached the provider: never clean up a duplicate.
 * The recovery duplicate's legacy outward reason differs from general/Woo.
 */
function classifyFinalPermitRefusal(
  reason: string,
  scope: FinalPermitScope,
): RefusalPolicy {
  const recovery = scope === "recovery" || scope === "recovery-initial";
  if (reason === "turn-lease-lost") return { reason, cleanupPrepared: false };
  if (reason === "already-admitted-or-sent")
    return {
      reason: recovery ? "conversation-invalid" : "duplicate",
      cleanupPrepared: false,
    };
  if (
    (scope === "recovery-initial" || scope === "woo-initial") &&
    isRecipientRetryDeferral(reason)
  )
    return { reason, cleanupPrepared: false };
  if (recovery && reason === "allowance-capacity-reopened")
    return { reason, cleanupPrepared: false };
  if (
    scope !== "general" &&
    (reason === "TEMPLATE_REGISTRATION_UNAVAILABLE" ||
      reason === "TEMPLATE_PROVIDER_STATUS_UNRESOLVED" ||
      reason === "TEMPLATE_PROVIDER_STATUS_STALE")
  )
    return { reason, cleanupPrepared: true };
  return { reason: "conversation-invalid", cleanupPrepared: true };
}

export async function resolveFinalPermitRefusal(
  ctx: Pick<DeliveryContext, "failPrepared">,
  messageId: string,
  reason: string,
  scope: FinalPermitScope,
  sourceReasonCode?: string,
  initialAttemptId?: string,
): Promise<SuppressedOutbound> {
  const policy = classifyFinalPermitRefusal(reason, scope);
  // Only an original initial template permit has a dedicated preparation
  // wakeup. Surface its precise reason and retain pending message/usage.
  // The owner re-inspects the durable evidence before deferring. Physical
  // retries and other sends keep their existing cleanup semantics.
  if (
    (scope === "recovery-initial" || scope === "woo-initial") &&
    (sourceReasonCode === undefined || sourceReasonCode === reason) &&
    isOriginalInitialTemplatePermitDeferral(reason, initialAttemptId)
  )
    return suppressed(reason, reason, "final_permit");
  if (policy.cleanupPrepared) await ctx.failPrepared(messageId);
  return suppressed(policy.reason, sourceReasonCode ?? reason, "final_permit");
}
