import { isInitialRetryId } from "../../../domain/recovery-outreach-identity.js";
import type { RecoveryLayoutReceipt } from "../../recovery-multipart/common-layout.js";
import {
  prepareRecoveryBrandPlan,
  frozenBrandPlanCurrent,
} from "../../conversation-brand-media.js";
import type { ConversationMediaDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import type { ConversationDeliveryReceipt } from "../../conversation-delivery-plan.js";
import { prepareAutomatedTemplateInput } from "../../conversation-moderation/automated-template-input.js";
import type { OutboundAdmissionResult } from "../outbound-whatsapp-admission.types.js";
import { initialOutreachDiagnostic } from "../outbound-provider-failure.service.js";
import {
  type AdmittedOutbound,
  type PreparedTemplateInput,
  type WooInitialScope,
  type TemplateDispatchState,
  type TemplateDispatchIdentity,
  type TemplateRetryDiagnostic,
  TERMINAL_MESSAGE,
  OutboundPreparationRetryError,
} from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";
import { deliveryLogger } from "./logging.js";
import {
  prepareRecoveryFreeformBody,
  readNoticeIdentity,
} from "./presentation.js";
import {
  frozenPending,
  hasCompletedPreparation,
} from "./message-preparation.js";
import { approvePreparedOutbound } from "./moderation.js";
import { revalidateBeforeProvider } from "./final-admission.js";
import { admitTemplateDispatch } from "./template-permit.js";
import { dispatchTemplate } from "./template-provider.js";

function describeTemplateDispatch(
  admission: AdmittedOutbound,
  input: PreparedTemplateInput,
  wooScope: WooInitialScope | undefined,
): {
  initial: boolean;
  identity: TemplateDispatchIdentity;
  retry: TemplateRetryDiagnostic | null;
} {
  const initial = !!(wooScope || input.initialOutreach);
  const identity = {
    shopId: admission.shopId,
    conversationId: admission.conversationId,
    messageId: admission.messageId,
    recoveryId: wooScope?.recoveryId ?? input.initialOutreach?.recoveryId,
    attemptId: wooScope?.attemptId ?? input.initialOutreach?.outreachAttemptId,
  };
  const retry =
    identity.attemptId && isInitialRetryId(identity.attemptId)
      ? {
          shopId: identity.shopId,
          checkoutRecoveryId: identity.recoveryId,
          conversationId: identity.conversationId,
          outreachAttemptId: identity.attemptId,
          retryIntentId: identity.attemptId.slice("retry_".length),
          outboundMessageId: identity.messageId,
        }
      : null;
  return { initial, identity, retry };
}

export async function sendPreparedTemplateInternal(
  ctx: Pick<
    DeliveryContext,
    | "database"
    | "executionEligibility"
    | "failPrepared"
    | "generalFence"
    | "getProviderAccountId"
    | "logoResolver"
    | "moderation"
    | "ownership"
    | "prepareUnadmittedContent"
    | "provider"
    | "providerFailure"
    | "recoveryConsent"
    | "recoveryFence"
    | "recoveryFooterContext"
    | "wooInitialFence"
  >,
  admission: AdmittedOutbound,
  input: PreparedTemplateInput,
  wooScope?: WooInitialScope,
): Promise<OutboundAdmissionResult> {
  const { initial, identity, retry } = describeTemplateDispatch(
    admission,
    input,
    wooScope,
  );
  if (
    input.initialOutreach &&
    (input.initialOutreach.shopId !== admission.shopId ||
      !input.recoveryCreditSourceKey ||
      admission.executionScope !== "recovery")
  )
    return { kind: "suppressed", reason: "conversation-invalid" };
  if (await hasCompletedPreparation(ctx, admission.messageId))
    return { kind: "suppressed", reason: "duplicate" };
  // The Woo initial recovery MUST send an approved Marketing template. Never
  // substitute the hard-limit terminal TEXT message on this path.
  if (initial && admission.terminal) {
    await ctx.failPrepared(admission.messageId);
    return { kind: "suppressed", reason: "normal-cap-reached" };
  }
  const suppression = await revalidateBeforeProvider(ctx, admission);
  if (suppression) return suppression;
  // Automated recovery may never silently fall back to the old, unlinked
  // Meta catalogue, even if another caller forgets the BG001 identity.
  if (
    (wooScope || admission.executionScope === "recovery") &&
    !admission.terminal &&
    !input.templateRegistration
  ) {
    await ctx.failPrepared(admission.messageId);
    return {
      kind: "suppressed",
      reason: "TEMPLATE_REGISTRATION_UNAVAILABLE",
    };
  }
  if (
    input.templateRegistration &&
    (input.templateRegistration.shopId !== admission.shopId ||
      input.templateRegistration.providerTemplateName !== input.templateName ||
      input.templateRegistration.providerLanguageCode !== input.languageCode ||
      input.templateRegistration.senderWabaId !==
        (await ctx.getProviderAccountId()))
  ) {
    await ctx.failPrepared(admission.messageId);
    return {
      kind: "suppressed",
      reason: "TEMPLATE_REGISTRATION_UNAVAILABLE",
    };
  }
  // DATABASE-005 has no structured automated-template columns: persist the
  // *exact* deterministic template/parameter input as the prepared message
  // TEXT before assessing it. Only those parameters are classified, not the
  // unseen Meta-managed static template body (whose approval is independent).
  // Terminal sends continue to moderate and send their fixed text instead.
  let prepared: ReturnType<typeof prepareAutomatedTemplateInput> | null = null;
  let outboundText = TERMINAL_MESSAGE;
  let recoveryShopHeader: RecoveryLayoutReceipt | undefined;
  let noticePlan: ConversationMediaDeliveryPlan | undefined;
  let noticePolicy:
    import("../../conversation-brand-media.js").BrandMediaPolicyRef | undefined;
  let noticeReceipt: ConversationDeliveryReceipt | undefined;
  let noticeIdentity: { revision: number; inboundVersion: number } | null =
    null;
  const frozenNotice = admission.terminal
    ? await frozenPending(ctx, admission)
    : null;
  if (frozenNotice === "INVALID") {
    await ctx.failPrepared(admission.messageId);
    return { kind: "suppressed", reason: "conversation-invalid" };
  }
  if (frozenNotice) {
    outboundText = frozenNotice.body;
    noticePlan = frozenNotice.plan;
    noticeReceipt = frozenNotice.receipt;
    recoveryShopHeader = frozenNotice.header;
    noticePolicy = frozenNotice.policy;
  }
  if (admission.terminal && !frozenNotice) {
    noticeIdentity = await readNoticeIdentity(
      ctx,
      admission.shopId,
      admission.conversationId,
      input.expectedControlRevision,
    );
    const preparedTerminal = await prepareRecoveryFreeformBody(
      ctx,
      admission,
      TERMINAL_MESSAGE,
    );
    if (preparedTerminal === null) {
      await ctx.failPrepared(admission.messageId);
      return { kind: "suppressed", reason: "conversation-invalid" };
    }
    outboundText = preparedTerminal.body;
    recoveryShopHeader = preparedTerminal.recoveryShopHeader;
    if (noticeIdentity)
      noticePlan = await prepareRecoveryBrandPlan(
        {
          shopId: admission.shopId,
          body: outboundText,
          header: recoveryShopHeader,
          onPolicy: (ref) => {
            noticePolicy = ref;
          },
        },
        ctx.logoResolver,
      );
  }
  if (
    !frozenNotice &&
    noticeIdentity &&
    recoveryShopHeader?.schemaVersion === 2
  ) {
    noticePlan ??= { schemaVersion: 1, kind: "TEXT", body: outboundText };
    noticeReceipt = {
      shopId: admission.shopId,
      conversationId: admission.conversationId,
      messageId: admission.messageId,
      controlRevision: input.expectedControlRevision ?? noticeIdentity.revision,
      inboundVersion: noticeIdentity.inboundVersion,
      firstPair: null,
    };
  }
  if (noticePlan?.kind === "BRAND_IMAGE") {
    if (!noticeReceipt && noticeIdentity)
      noticeReceipt = {
        shopId: admission.shopId,
        conversationId: admission.conversationId,
        messageId: admission.messageId,
        controlRevision:
          input.expectedControlRevision ?? noticeIdentity.revision,
        inboundVersion: noticeIdentity.inboundVersion,
        firstPair: null,
      };
    if (
      !noticeReceipt ||
      !(await frozenBrandPlanCurrent(noticePlan, ctx.logoResolver))
    ) {
      await ctx.failPrepared(admission.messageId);
      return { kind: "suppressed", reason: "conversation-invalid" };
    }
  }
  if (!admission.terminal) {
    try {
      prepared = prepareAutomatedTemplateInput(input);
      outboundText = prepared.effectiveText;
    } catch (error) {
      deliveryLogger.error("outbound.template.preparation.failed", {
        ...identity,
        stage: "preparation",
        ...(initial
          ? { sourceError: initialOutreachDiagnostic(error) }
          : { errorType: error instanceof Error ? error.name : "unknown" }),
      });
      // Known local validation failures are refusals, not retryable provider
      // faults. Unexpected exceptions are always logged and propagated so
      // the worker can retry rather than acknowledging a false refusal.
      if (!initial) await ctx.failPrepared(admission.messageId);
      const invalidTemplateInput =
        error instanceof Error &&
        [
          "automated_template_unsupported",
          "automated_template_invalid_parameters",
          "automated_template_promise_mismatch",
          "automated_template_invalid_header",
          "automated_template_invalid_media",
          "automated_template_invalid_button",
          "automated_template_input_too_large",
        ].includes(error.message);
      if (wooScope || !invalidTemplateInput) throw error;
      return { kind: "suppressed", reason: "conversation-invalid" };
    }
  }
  if (
    !(await ctx.prepareUnadmittedContent(
      admission.messageId,
      outboundText,
      noticePlan,
      { shopId: admission.shopId, conversationId: admission.conversationId },
      noticeReceipt,
      recoveryShopHeader,
      noticePolicy,
    ))
  )
    return { kind: "suppressed", reason: "duplicate" };
  let moderationAllowed: boolean;
  try {
    moderationAllowed = await approvePreparedOutbound(ctx, {
      shopId: admission.shopId,
      conversationId: admission.conversationId,
      messageId: admission.messageId,
      outboundText,
      initial,
    });
  } catch (error) {
    // Woo has not requested the SQL permit. A failed moderation dependency
    // cannot hold a completed provider admission or count as a refusal.
    if (initial) {
      if (error instanceof OutboundPreparationRetryError) {
        deliveryLogger.warn("outbound.template.moderation.retry", {
          ...identity,
          stage: "moderation",
          assessmentId: error.assessmentId,
          retryAt: error.retryAt,
        });
      } else {
        deliveryLogger.error("outbound.template.moderation.failed", {
          ...identity,
          stage: "moderation",
          sourceError: initialOutreachDiagnostic(error),
        });
      }
      throw error;
    }
    try {
      await ctx.failPrepared(admission.messageId);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "WOO_PRE_PERMIT_MODERATION_CLEANUP_FAILED",
        { cause: cleanupError },
      );
    }
    throw error;
  }
  if (!moderationAllowed) {
    await ctx.failPrepared(admission.messageId);
    return { kind: "suppressed", reason: "conversation-invalid" };
  }
  if (retry)
    deliveryLogger.debug("recovery.delivery_retry.offer_prepared", {
      ...retry,
      stage: "moderation_allowed",
    });
  const state: TemplateDispatchState = {
    admission,
    input,
    wooScope,
    initial,
    identity,
    retry,
    prepared,
    outboundText,
    recoveryShopHeader,
    noticePlan,
    noticeReceipt,
  };
  const permit = await admitTemplateDispatch(ctx, state);
  if (permit.kind === "suppressed") return permit;
  return dispatchTemplate(ctx, state, permit.sender);
}
