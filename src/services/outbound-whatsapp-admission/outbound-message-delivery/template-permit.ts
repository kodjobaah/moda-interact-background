import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import type { SenderPermit, TemplateDispatchState } from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";
import { deliveryLogger } from "./logging.js";
import { fenceProviderSend } from "./final-admission.js";
import { classifyRefusal } from "./delivery-outcome.js";
import { resolveFinalPermitRefusal } from "./final-permit-outcome.js";

export async function admitTemplateDispatch(
  ctx: Pick<
    DeliveryContext,
    | "database"
    | "failPrepared"
    | "generalFence"
    | "ownership"
    | "recoveryConsent"
    | "recoveryFence"
    | "wooInitialFence"
  >,
  state: TemplateDispatchState,
): Promise<SenderPermit> {
  const {
    admission,
    input,
    wooScope,
    retry,
    prepared,
    outboundText,
    recoveryShopHeader,
    noticePlan,
    noticeReceipt,
  } = state;
  let dispatchSender: WhatsAppSenderIdentity;
  if (wooScope) {
    // BG001 compilation already established immutable Marketing purpose.
    // The *actual* registration approval and latest Meta observation are
    // re-read under the existing Woo final SQL permit, never over Meta HTTP.
    const permit = await ctx.wooInitialFence.admitFinalSend({
      ...wooScope,
      shopId: admission.shopId,
      conversationId: admission.conversationId,
      messageId: admission.messageId,
      recipient: input.to,
      expectedContent: outboundText,
      templateName: input.templateName,
      languageCode: input.languageCode,
      verifiedCategory: "MARKETING",
      templateRegistration: input.templateRegistration!,
      ...(input.templateRegistration?.commonLayout ||
      input.templateRegistration?.purpose.startsWith("FOLLOW_UP_")
        ? {
            templateParameters: {
              header: input.textHeader ? [input.textHeader] : [],
              body: input.bodyParameters ?? [],
              ...(input.templateRegistration?.outreachComposite &&
              input.imageHeader
                ? { imageHeaderUrl: input.imageHeader.link }
                : {}),
            },
          }
        : {}),
    });
    if (permit.kind === "suppressed") {
      if (retry)
        deliveryLogger.debug("recovery.delivery_retry.dispatch_held", {
          ...retry,
          stage: "woo_final_permit",
          reason: permit.reason,
          deliveryOutcome: classifyRefusal(permit.reason, "final_permit"),
        });
      return resolveFinalPermitRefusal(
        ctx,
        admission.messageId,
        permit.reason,
        "woo-initial",
        undefined,
        wooScope.attemptId,
      );
    }
    dispatchSender = permit.sender;
  } else {
    const fenced = await fenceProviderSend(ctx, {
      shopId: admission.shopId,
      conversationId: admission.conversationId,
      messageId: admission.messageId,
      to: input.to,
      expectedContent: outboundText,
      ...(admission.executionScope === undefined
        ? {}
        : { executionScope: admission.executionScope }),
      deliveryKind: prepared
        ? "TEMPLATE"
        : noticePlan && noticePlan.kind !== "TEXT"
          ? "IMAGE"
          : "TEXT",
      ...(noticePlan && noticeReceipt
        ? {
            deliveryPlan: noticePlan,
            presentationReceipt: noticeReceipt,
            expectedControlRevision: noticeReceipt.controlRevision,
            expectedInboundVersion: noticeReceipt.inboundVersion,
          }
        : {}),
      ...(recoveryShopHeader ? { recoveryShopHeader } : {}),
      ...(input.scheduledFollowUp
        ? { scheduledFollowUp: input.scheduledFollowUp }
        : {}),
      ...(input.initialOutreach
        ? {
            initialOutreach: {
              outreachAttemptId: input.initialOutreach.outreachAttemptId,
              recoveryId: input.initialOutreach.recoveryId,
              idempotencyKey: `recovery-outreach:${input.initialOutreach.outreachAttemptId}`,
              recoveryCreditSourceKey: input.recoveryCreditSourceKey!,
              expectedContent: outboundText,
            },
          }
        : {}),
      ...(noticeReceipt || input.expectedControlRevision === undefined
        ? {}
        : { expectedControlRevision: input.expectedControlRevision }),
      ...(!admission.terminal
        ? {
            template: {
              name: input.templateName,
              languageCode: input.languageCode,
              ...(input.templateRegistration?.commonLayout ||
              input.templateRegistration?.purpose.startsWith("FOLLOW_UP_")
                ? {
                    parameters: {
                      header: input.textHeader ? [input.textHeader] : [],
                      body: input.bodyParameters ?? [],
                      ...(input.templateRegistration?.outreachComposite &&
                      input.imageHeader
                        ? { imageHeaderUrl: input.imageHeader.link }
                        : {}),
                    },
                  }
                : {}),
              ...(input.templateRegistration
                ? { registration: input.templateRegistration }
                : {}),
            },
          }
        : {}),
    });
    if (fenced.kind === "suppressed") {
      if (retry)
        deliveryLogger.debug("recovery.delivery_retry.dispatch_held", {
          ...retry,
          stage: "shopify_final_permit",
          reason: fenced.reason,
          deliveryOutcome: fenced.deliveryOutcome,
        });
      return fenced;
    }
    dispatchSender = fenced.sender;
  }
  return { kind: "sender", sender: dispatchSender };
}
