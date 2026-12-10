import { selectedCommonLayout } from "../../recovery-multipart/composition.js";
import {
  commonLayoutVariables,
  renderCommonLayoutBoundaries,
  commonLayoutBody,
  type RecoveryLayoutReceipt,
} from "../../recovery-multipart/common-layout.js";
import { prepareRecoveryReplyBody } from "../../conversation-wrappers/recovery-shop-header.js";
import type { AdmittedOutbound } from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";

/** Resolve outside moderation/admission transactions; never append after the permit. */
export async function prepareRecoveryFreeformBody(
  ctx: Pick<DeliveryContext, "ownership" | "recoveryFooterContext">,
  admission: Pick<
    AdmittedOutbound,
    "shopId" | "conversationId" | "executionScope"
  >,
  body: string,
): Promise<{
  body: string;
  recoveryShopHeader?: RecoveryLayoutReceipt;
  plainText?: true;
} | null> {
  const owner = await ctx.ownership.readTurnOwnership(admission.conversationId);
  if (!owner) return admission.executionScope === "recovery" ? null : { body };
  if (owner.shopId !== admission.shopId || owner.mode !== "AI") return null;
  const context = await ctx.recoveryFooterContext.loadContext(
    admission.conversationId,
  );
  if (
    !context ||
    context === "TENANT_MISMATCH" ||
    context.shopId !== admission.shopId ||
    context.conversationId !== admission.conversationId
  )
    return null;
  const slots = await ctx.recoveryFooterContext.loadSlots?.();
  const selected =
    slots && context.checkoutAvailable && context.recoveryShopHeader
      ? selectedCommonLayout(slots, context)
      : null;
  if (selected) {
    const variables = commonLayoutVariables(
      context.shopId,
      context.recoveryShopHeader!.websiteUrl,
      context.recoveryShopHeader!.name,
      context.variables["checkout.url"] ?? "",
    );
    let bodyRefused = false;
    const boundaries = variables
      ? renderCommonLayoutBoundaries(
          selected.reference,
          variables,
          body,
          context.shopId,
          admission.conversationId,
          {
            onRefusal: (stage, reason) => {
              bodyRefused =
                stage === "WRAPPER_BODY" && reason !== "OUTPUT_TOO_LONG";
            },
          },
        )
      : null;
    if (bodyRefused) return null;
    if (variables && boundaries) {
      const common = {
        schemaVersion: 2 as const,
        kind: "RECOVERY_COMMON_LAYOUT" as const,
        shopId: context.shopId,
        commonRef: selected.reference,
        variables,
        boundaries,
      };
      return { body: commonLayoutBody(common), recoveryShopHeader: common };
    }
  }
  const plainText =
    context.checkoutAvailable &&
    context.recoveryShopHeader &&
    slots?.some((slot) => slot.audience === "SHARED");
  const prepared = prepareRecoveryReplyBody({ body, source: "AI", context });
  return prepared.kind === "ready"
    ? { ...prepared, ...(plainText && { plainText: true as const }) }
    : null;
}

/** Capture once before new notice formatting/media; never recapture a revised owner for an image. */
export async function readNoticeIdentity(
  ctx: Pick<DeliveryContext, "database" | "ownership">,
  shopId: string,
  conversationId: string,
  expectedRevision?: number,
): Promise<{ revision: number; inboundVersion: number } | null> {
  const owner = await ctx.ownership.readTurnOwnership(conversationId);
  if (
    !owner ||
    owner.shopId !== shopId ||
    owner.mode !== "AI" ||
    (expectedRevision !== undefined && owner.revision !== expectedRevision)
  )
    return null;
  const conversation = await ctx.database.conversation.findUnique({
    where: { id: conversationId },
    select: { inboundVersion: true },
  });
  return conversation && Number.isSafeInteger(conversation.inboundVersion)
    ? {
        revision: owner.revision,
        inboundVersion: conversation.inboundVersion,
      }
    : null;
}
