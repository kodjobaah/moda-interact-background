import type { ConversationMediaDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import type { OutboundAdmissionResult } from "../outbound-whatsapp-admission.types.js";
import type { DeliveryContext } from "./dependencies.js";
import { initialOutreachDiagnostic } from "../../recovery-delivery-retry/error-diagnostic.js";
import { deliveryLogger } from "./logging.js";
import {
  acceptedOutcome,
  classifyProviderFailure,
  receiptFailureOutcome,
} from "./delivery-outcome.js";
import { markSent } from "./receipt.js";

type ConversationDispatch = {
  shopId: string;
  conversationId: string;
  messageId: string;
  terminal: boolean;
  executionScope: "general" | "recovery";
  to: string;
  outboundText: string;
  plan: ConversationMediaDeliveryPlan | undefined;
  previewUrl: boolean | undefined;
  replyToProviderMessageId: string | undefined;
};

/** Dispatch only after the caller has acquired the final provider permit.
 * Receipt persistence failures must not enter provider-error reconciliation.
 */
export async function dispatchConversation(
  ctx: Pick<DeliveryContext, "database" | "provider" | "providerFailure">,
  {
    shopId,
    conversationId,
    messageId,
    terminal,
    executionScope,
    to,
    outboundText,
    plan,
    previewUrl,
    replyToProviderMessageId,
  }: ConversationDispatch,
  sender: WhatsAppSenderIdentity,
): Promise<OutboundAdmissionResult> {
  let result: { providerMessageId: string; providerStatus?: string };
  try {
    result =
      plan && plan.kind !== "TEXT"
        ? await ctx.provider.sendWhatsAppImage({
            to,
            link: plan.image.publicUrl,
            caption: plan.body,
            expectedSender: sender,
            ...(replyToProviderMessageId ? { replyToProviderMessageId } : {}),
          })
        : await ctx.provider.sendWhatsAppText({
            to,
            expectedSender: sender,
            text: outboundText,
            ...(previewUrl !== undefined ? { previewUrl } : {}),
            ...(replyToProviderMessageId ? { replyToProviderMessageId } : {}),
          });
  } catch (error) {
    deliveryLogger.error("outbound.conversation.send.failed", {
      shopId,
      conversationId,
      messageId,
      deliveryOutcome: classifyProviderFailure(error),
      sourceError: initialOutreachDiagnostic(error),
    });
    try {
      await ctx.providerFailure.afterProviderError(messageId, to, error);
    } catch (reconciliationError) {
      deliveryLogger.error("outbound.conversation.reconciliation.failed", {
        shopId,
        conversationId,
        messageId,
        sendError: initialOutreachDiagnostic(error),
        reconciliationError: initialOutreachDiagnostic(reconciliationError),
      });
      throw reconciliationError;
    }
    throw error;
  }
  try {
    await markSent(ctx, conversationId, messageId, result.providerMessageId);
  } catch (error) {
    deliveryLogger.error("outbound.conversation.send.failed", {
      shopId,
      conversationId,
      messageId,
      deliveryOutcome: receiptFailureOutcome(),
      sourceError: initialOutreachDiagnostic(error),
    });
    throw error;
  }
  return {
    kind: "admitted",
    shopId,
    messageId,
    conversationId,
    terminal,
    executionScope,
    deliveryOutcome: acceptedOutcome(),
  };
}
