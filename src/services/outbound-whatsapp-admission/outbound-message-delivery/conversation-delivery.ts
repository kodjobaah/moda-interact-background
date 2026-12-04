import {
  freezeBrandMedia,
  messageBrandReceipt,
  validConversationPlan,
  matchesConversationReceipt,
} from "../../conversation-delivery-plan.js";
import {
  prepareRecoveryBrandPlan,
  frozenBrandPlanCurrent,
} from "../../conversation-brand-media.js";
import { ConversationMediaDeliveryPlanSchema } from "@modainteract/moda-interact-shared/commerce/presentation";
import type { OutboundAdmissionResult } from "../outbound-whatsapp-admission.types.js";
import {
  type PreparedConversationInput,
  TERMINAL_MESSAGE,
} from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";
import {
  prepareRecoveryFreeformBody,
  readNoticeIdentity,
} from "./presentation.js";
import {
  frozenPending,
  hasCompletedPreparation,
} from "./message-preparation.js";
import { approvePreparedOutbound } from "./moderation.js";
import {
  fenceProviderSend,
  revalidateBeforeProvider,
} from "./final-admission.js";
import { suppressed } from "./delivery-outcome.js";
import { dispatchConversation } from "./conversation-provider.js";
import { sendMultipartConversation } from "./multipart-conversation.js";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";

export async function sendPreparedConversation(
  ctx: Pick<
    DeliveryContext,
    | "database"
    | "executionEligibility"
    | "failPrepared"
    | "generalFence"
    | "logoResolver"
    | "moderation"
    | "multipart"
    | "ownership"
    | "prepareUnadmittedContent"
    | "provider"
    | "providerFailure"
    | "recoveryConsent"
    | "recoveryFence"
    | "recoveryFooterContext"
  >,
  {
    compositeReceipt,
    commonLayout,
    multipartPlan,
    brandMediaPolicy,
    messageId,
    shopId,
    conversationId,
    terminal,
    executionScope = "general",
    to,
    text,
    previewUrl,
    replyToProviderMessageId,
    expectedControlRevision,
    expectedInboundVersion,
    productContextUpdate,
    deliveryPlan,
    presentationReceipt,
    prepareRecoveryFooter,
    recoveryShopHeader,
  }: PreparedConversationInput,
): Promise<OutboundAdmissionResult> {
  let outboundText = terminal ? TERMINAL_MESSAGE : text;
  if (commonLayout || multipartPlan)
    return sendMultipartConversation(ctx, {
      compositeReceipt,
      commonLayout,
      multipartPlan,
      brandMediaPolicy,
      messageId,
      shopId,
      conversationId,
      terminal,
      executionScope,
      to,
      text,
      expectedControlRevision,
      expectedInboundVersion,
      productContextUpdate,
      presentationReceipt,
      prepareRecoveryFooter,
    });
  // A replay/uncertain permit is immutable even if a newly supplied plan is invalid.
  if (await hasCompletedPreparation(ctx, messageId))
    return suppressed("duplicate", "duplicate", "preparation");
  const parsed =
    deliveryPlan === undefined
      ? undefined
      : ConversationMediaDeliveryPlanSchema.safeParse(deliveryPlan);
  if (parsed && !parsed.success) {
    await ctx.failPrepared(messageId, {
      shopId,
      conversationId,
      unpreparedOnly: true,
    });
    return suppressed(
      "conversation-invalid",
      "INVALID_DELIVERY_PLAN",
      "preparation",
    );
  }
  let plan = parsed?.success ? parsed.data : undefined;
  if (
    plan &&
    (prepareRecoveryFooter ||
      expectedControlRevision === undefined ||
      expectedInboundVersion === undefined ||
      terminal ||
      !matchesConversationReceipt(presentationReceipt, {
        shopId,
        conversationId,
        messageId,
        expectedInboundVersion,
        expectedControlRevision,
      }) ||
      !validConversationPlan(plan, outboundText, shopId, presentationReceipt))
  ) {
    await ctx.failPrepared(messageId, {
      shopId,
      conversationId,
      unpreparedOnly: true,
    });
    return suppressed(
      "conversation-invalid",
      "PRESENTATION_BINDING_INVALID",
      "preparation",
    );
  }
  if (plan?.kind === "BRAND_IMAGE") {
    // Billing scope is not relationship authority: normal contracts use general
    // billing even for a durable recovery. Retain the ORIGINAL revision/tenant.
    const decision = await ctx.ownership.checkAutomatedTurn({
      conversationId,
      shopId,
      expectedRevision: expectedControlRevision!,
      phase: "before-provider",
    });
    if (decision.kind !== "allowed") {
      await ctx.failPrepared(messageId, {
        shopId,
        conversationId,
        unpreparedOnly: true,
      });
      return suppressed("conversation-invalid", decision.reason, "preparation");
    }
  }
  const suppression = await revalidateBeforeProvider(ctx, {
    kind: "admitted",
    shopId,
    messageId,
    conversationId,
    terminal,
    executionScope,
  });
  if (suppression) return suppression;
  const frozen = await frozenPending(ctx, {
    shopId,
    conversationId,
    messageId,
  });
  if (frozen === "INVALID") {
    await ctx.failPrepared(messageId);
    return suppressed(
      "conversation-invalid",
      "FROZEN_PRESENTATION_INVALID",
      "preparation",
    );
  }
  if (frozen) {
    // An explicitly supplied, conflicting plan is not a replay of this root.
    // Preserve the stored plan and allow a matching caller to resume it.
    if (
      plan &&
      frozen.plan &&
      canonicalJson(plan) !== canonicalJson(frozen.plan)
    )
      return suppressed(
        "conversation-invalid",
        "FROZEN_PRESENTATION_CONFLICT",
        "preparation",
      );
    outboundText = frozen.body;
    plan = frozen.plan;
    recoveryShopHeader = frozen.header;
    brandMediaPolicy = frozen.policy;
    if (frozen.receipt) {
      presentationReceipt = frozen.receipt;
      expectedControlRevision = frozen.receipt.controlRevision;
      expectedInboundVersion = frozen.receipt.inboundVersion;
    }
  }
  const identity =
    !frozen && (terminal || prepareRecoveryFooter)
      ? await readNoticeIdentity(
          ctx,
          shopId,
          conversationId,
          expectedControlRevision,
        )
      : null;
  if (!frozen && (terminal || prepareRecoveryFooter)) {
    const preparedTerminal = await prepareRecoveryFreeformBody(
      ctx,
      { shopId, conversationId, executionScope },
      outboundText,
    );
    if (preparedTerminal === null) {
      await ctx.failPrepared(messageId);
      return suppressed(
        "conversation-invalid",
        "RECOVERY_FREEFORM_PREPARATION_UNAVAILABLE",
        "preparation",
      );
    }
    outboundText = preparedTerminal.body;
    recoveryShopHeader = preparedTerminal.recoveryShopHeader;
    if (identity) {
      plan = await prepareRecoveryBrandPlan(
        {
          shopId,
          body: outboundText,
          header: recoveryShopHeader,
          onPolicy: (ref) => {
            brandMediaPolicy = ref;
          },
        },
        ctx.logoResolver,
      );
      if (!plan && recoveryShopHeader?.schemaVersion === 2)
        plan = { schemaVersion: 1, kind: "TEXT", body: outboundText };
      if (plan) {
        expectedControlRevision ??= identity.revision;
        expectedInboundVersion ??= identity.inboundVersion;
        presentationReceipt = {
          shopId,
          conversationId,
          messageId,
          controlRevision: expectedControlRevision,
          inboundVersion: expectedInboundVersion,
          firstPair: null,
        };
      }
    }
  }

  if (plan?.kind === "BRAND_IMAGE") {
    try {
      freezeBrandMedia(
        plan,
        messageBrandReceipt(presentationReceipt!),
        recoveryShopHeader!,
        brandMediaPolicy!,
      );
    } catch {
      await ctx.failPrepared(messageId, {
        shopId,
        conversationId,
        unpreparedOnly: true,
      });
      return suppressed(
        "conversation-invalid",
        "BRAND_MEDIA_BINDING_INVALID",
        "preparation",
      );
    }
  }
  if (
    !(await ctx.prepareUnadmittedContent(
      messageId,
      outboundText,
      plan,
      { shopId, conversationId },
      presentationReceipt,
      recoveryShopHeader,
      brandMediaPolicy,
    ))
  )
    return suppressed("duplicate", "PREPARATION_WRITE_REFUSED", "preparation");
  const moderationRefusal = await approvePreparedOutbound(ctx, {
    shopId,
    conversationId,
    messageId,
    outboundText,
  });
  if (moderationRefusal) {
    await ctx.failPrepared(messageId);
    return moderationRefusal;
  }
  if (plan && !(await frozenBrandPlanCurrent(plan, ctx.logoResolver))) {
    await ctx.failPrepared(messageId);
    return suppressed(
      "conversation-invalid",
      "BRAND_MEDIA_STALE",
      "preparation",
    );
  }
  const fenced = await fenceProviderSend(ctx, {
    shopId,
    conversationId,
    messageId,
    to,
    expectedContent: outboundText,
    executionScope,
    deliveryKind: plan && plan.kind !== "TEXT" ? "IMAGE" : "TEXT",
    ...(recoveryShopHeader ? { recoveryShopHeader } : {}),
    ...(plan ? { deliveryPlan: plan, presentationReceipt } : {}),
    ...(productContextUpdate ? { productContextUpdate } : {}),
    ...(expectedControlRevision === undefined
      ? {}
      : { expectedControlRevision }),
    ...(expectedInboundVersion === undefined ? {} : { expectedInboundVersion }),
  });
  if (fenced.kind === "suppressed") return fenced;

  return dispatchConversation(
    ctx,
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
    },
    fenced.sender,
  );
}
