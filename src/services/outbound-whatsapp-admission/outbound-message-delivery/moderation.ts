import { moderationConfig } from "../../conversation-moderation/moderation-policy.js";
import { suppressed } from "./delivery-outcome.js";
import { initialOutreachDiagnostic } from "../../recovery-delivery-retry/error-diagnostic.js";
import type { SuppressedOutbound } from "./contracts.js";
import { OutboundPreparationRetryError } from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";
import { deliveryLogger } from "./logging.js";

/** Null means allowed; a refusal preserves its original moderation evidence. */
export async function approvePreparedOutbound(
  ctx: Pick<DeliveryContext, "database" | "moderation">,
  input: {
    shopId: string;
    conversationId: string;
    messageId: string;
    outboundText: string;
    initial?: boolean;
  },
): Promise<SuppressedOutbound | null> {
  try {
    const message = await ctx.database.conversationMessage.findUnique({
      where: { id: input.messageId },
      select: { senderType: true, content: true },
    });
    if (
      !message ||
      message.content !== input.outboundText ||
      (message.senderType !== "AGENT" && message.senderType !== "AUTOMATION")
    )
      return suppressed(
        "conversation-invalid",
        "MODERATION_SUBJECT_INVALID",
        "moderation",
      );
    const subject = {
      kind:
        message.senderType === "AGENT"
          ? ("AGENT_MESSAGE" as const)
          : ("AUTOMATION_MESSAGE" as const),
      messageId: input.messageId,
    };
    const policyVersion = moderationConfig().policyVersion;
    const outcome = await ctx.moderation.assessText({
      subject,
      shopId: input.shopId,
      conversationId: input.conversationId,
      effectiveText: input.outboundText,
      inputKind: "TEXT",
      policyVersion,
      now: new Date(),
    });
    if (input.initial && outcome.kind === "retry")
      throw new OutboundPreparationRetryError(
        outcome.assessmentId,
        outcome.retryAt,
      );
    if (outcome.kind === "retry")
      return suppressed(
        "conversation-invalid",
        "MODERATION_RETRY",
        "moderation",
      );
    if (outcome.kind === "block" || outcome.kind === "review_required")
      return suppressed(
        "conversation-invalid",
        outcome.kind === "block"
          ? "MODERATION_BLOCKED"
          : "MODERATION_REVIEW_REQUIRED",
        "moderation",
        outcome.reasonCode,
      );
    if (
      outcome.kind === "allow" &&
      (await ctx.moderation.requireCurrentAllowance({
        subject,
        effectiveText: input.outboundText,
        policyVersion,
      }))
    )
      return null;
    return suppressed(
      "conversation-invalid",
      "MODERATION_ALLOWANCE_STALE",
      "moderation",
    );
  } catch (error) {
    // Woo technical dependency failures must retry; only an explicit
    // moderation deny is a known pre-permit suppression.
    if (!input.initial)
      deliveryLogger.error("outbound.template.moderation.failed", {
        shopId: input.shopId,
        conversationId: input.conversationId,
        errorType: error instanceof Error ? error.name : "unknown",
        sourceError: initialOutreachDiagnostic(error),
      });
    // A moderation dependency exception is not a customer refusal. Propagate
    // for retry, with the existing pre-permit cleanup in the caller.
    throw error;
  }
}
