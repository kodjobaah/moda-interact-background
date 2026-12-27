import { readRecoveryCommonReference } from "./common-layout-policy.js";
import {
  prepareCompositeReply,
  type CompositeDependencies,
} from "./composite.js";
import {
  buildRecoveryMultipartDeliveryPlan,
  recoveryReplyBodyParts,
  composeCommerceWhatsAppPreview,
  type RecoveryCompositeMultipartDeliveryPlanV2,
  type WrapperSlot,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import {
  DEFAULT_RECOVERY_REPLY_DELIVERY_PARTS,
  MIN_RECOVERY_REPLY_DELIVERY_PARTS,
} from "@modainteract/moda-interact-shared/commerce";
import { readRecoveryReplyExecutionLimits } from "../platform-configuration/consumers.js";
import {
  digest,
  readPreparedWrapper,
  stableJson,
} from "../conversation-wrappers/projection.js";
import {
  languageChoices,
  validDefinition,
} from "../conversation-wrappers/selection.js";
import type {
  RenderConversationResponseInput,
  VerifiedWrapperContext,
  WrappedResult,
} from "../conversation-wrappers/contracts.js";
import { prepareConversationDelivery } from "../conversation-product-media.js";
import {
  type ConversationLogoResolver,
  type BrandMediaPolicyRef,
} from "../conversation-brand-media.js";
import {
  commonLayoutVariables,
  renderCommonLayoutBoundaries,
  commonLayoutBody,
  humanCommonLayoutApplicationKey,
  type CommonLayoutReceipt,
} from "./common-layout.js";
import { wrapperApplicationKey } from "../conversation-wrappers/application-key.js";
export type CommonReplyPreparation = Readonly<{
  commonLayout: CommonLayoutReceipt;
  multipartPlan: RecoveryCompositeMultipartDeliveryPlanV2;
  brandMediaPolicy?: BrandMediaPolicyRef;
}>;
/** A common-shaped active SHARED revision is the only opt-in. Existing generic
 * audience wrappers remain exact legacy content until coordinated activation. */
export function selectedCommonLayout(
  slots: readonly WrapperSlot[],
  context: VerifiedWrapperContext,
  preferred?: string | null,
) {
  const matches = slots.filter((s) => s.audience === "SHARED");
  if (matches.length !== 1) return null;
  const slot = matches[0]!;
  if (!validDefinition(slot.definition, slot)) return null;
  const choices = languageChoices({
    conversationTag: context.conversationLanguageTag,
    merchantTag: context.merchantLanguageTag,
    preferredTag: preferred,
    platformFallbackTag: null,
  });
  if (choices === "invalid") return null;
  const locale = choices
    .map((tag) => slot.definition.locales.find((l) => l.languageTag === tag))
    .find(Boolean);
  if (
    !locale ||
    locale.providerLanguageCode !== null ||
    locale.status !==
      (locale.languageTag === "en" ? "SOURCE_SAVED" : "REVIEWED") ||
    (locale.languageTag !== "en" &&
      (!locale.reviewedAt || !locale.reviewedByAdminId))
  )
    return null;
  const prepared = readPreparedWrapper(locale.localeAst, locale.contentHash);
  if (prepared.kind !== "ok") return null;
  const parsed = readRecoveryCommonReference({
    schemaVersion: 1,
    definitionId: slot.definitionId,
    sourceHash: slot.definition.sourceHash,
    localeId: locale.id,
    languageTag: locale.languageTag,
    contentHash: locale.contentHash,
    prepared: prepared.prepared,
  });
  return parsed.kind === "ok" ? { slot, reference: parsed.reference } : null;
}
/** No new content formatter. Both the complete body and exact physical
 * boundaries come from the same published renderer and selected SHARED source. */
export async function composeCommonReply(
  input: RenderConversationResponseInput,
  context: VerifiedWrapperContext,
  selected: NonNullable<ReturnType<typeof selectedCommonLayout>>,
  deps: {
    logoResolver?: ConversationLogoResolver;
    logger?: import("@modainteract/moda-interact-shared/logging").StructuredLogger;
    mediaDependencies?: Parameters<typeof prepareConversationDelivery>[1];
    compositeDependencies?: CompositeDependencies;
    readReplyExecutionLimits?: typeof readRecoveryReplyExecutionLimits;
    onRefusal?: (stage: string, reason: string) => void;
  } = {},
): Promise<WrappedResult | null> {
  const refuse = (stage: string, reason: string) => {
    deps.onRefusal?.(stage, reason);
    try {
      deps.logger?.warn("conversation_wrapper.common_preparation_refused", {
        conversationId: input.conversationId,
        messageIdentity: input.messageIdentity,
        source: input.source,
        definitionId: selected.reference.definitionId,
        localeId: selected.reference.localeId,
        stage,
        reason,
      });
    } catch {
      // Diagnostics cannot change the preparation result.
    }
    return null;
  };
  const website = context.recoveryShopHeader?.websiteUrl;
  const checkout = context.checkoutAvailable
    ? context.variables["checkout.url"]
    : undefined;
  if (!website || !checkout)
    return refuse("VARIABLES", "MISSING_COMMON_LAYOUT_VARIABLES");
  const variables = commonLayoutVariables(
    context.shopId,
    website,
    context.recoveryShopHeader?.name,
    checkout,
  );
  if (!variables) return refuse("VARIABLES", "INVALID_COMMON_LAYOUT_VARIABLES");
  let middle = input.responseBody;
  let presentedPairs: { productId: string; variantId: string | null }[] = [];
  if (input.commercePresentation) {
    const p = input.commercePresentation;
    const plain = composeCommerceWhatsAppPreview({
      responseStyle: "AGENT",
      envelope: p.envelope,
      presentation: p.verified,
      ...(context.conversationLanguageTag
        ? { locale: context.conversationLanguageTag }
        : {}),
      brandName:
        context.variables["shopBrand.brandName"] ??
        context.variables["shop.name"] ??
        null,
      wrapper: {
        slots: [],
        context,
        digest,
        platformFallbackLanguageTag: null,
      },
    });
    if (plain.kind === "refused")
      return refuse("COMMERCE_RESPONSE", plain.reason);
    middle = plain.body;
    const facts =
      p.verified.disposition === "PRODUCT_DETAILS"
        ? p.verified.productFacts
        : p.verified.disposition === "PRODUCT_OPTIONS"
          ? p.verified.optionFacts
          : null;
    presentedPairs = p.productPairs?.length
      ? [...p.productPairs]
      : facts?.map(({ productId, variantId }) => ({ productId, variantId })) ?? [];
  }
  const renderDiagnostic: { refusal?: { stage: string; reason: string } } = {};
  const boundaries = renderCommonLayoutBoundaries(
    selected.reference,
    variables,
    middle,
    context.shopId,
    input.conversationId,
    {
      acceptExactAiEnvelope: input.source === "AI",
      onRefusal: (stage, reason) => {
        renderDiagnostic.refusal = { stage, reason };
      },
    },
  );
  if (!boundaries)
    return refuse(
      renderDiagnostic.refusal?.stage ?? "WRAPPER_BOUNDARIES",
      renderDiagnostic.refusal?.reason ?? "INVALID_COMMON_LAYOUT_BOUNDARIES",
    );
  const basketProduct =
    !input.commercePresentation &&
    input.source === "AI" &&
    input.basketProduct?.shopId === context.shopId
      ? input.basketProduct
      : undefined;
  if (basketProduct)
    presentedPairs = basketProduct.products.map(({ productId, variantId }) => ({ productId, variantId }));
  const mediaPresentation =
    input.commercePresentation ??
    (basketProduct ? { verifiedProducts: basketProduct } : undefined);
  const maxDeliveryParts = await (
    deps.readReplyExecutionLimits ?? readRecoveryReplyExecutionLimits
  )().then(
    ({ maxDeliveryParts }) => maxDeliveryParts ?? DEFAULT_RECOVERY_REPLY_DELIVERY_PARTS,
    () => MIN_RECOVERY_REPLY_DELIVERY_PARTS,
  );
  const commonLayout: CommonLayoutReceipt = {
    schemaVersion: 2,
    kind: "RECOVERY_COMMON_LAYOUT",
    shopId: context.shopId,
    commonRef: selected.reference,
    variables,
    boundaries,
  };
  const body = commonLayoutBody(commonLayout);
  if (Array.from(body).length > 4096)
    return refuse("WRAPPER_BODY", "OUTPUT_TOO_LONG");
  const deadlineAt =
    input.mediaDeadlineAt ?? input.commercePresentation?.deadlineAt ?? 0;
  const signal = input.mediaSignal ?? input.commercePresentation?.signal;
  const prepareMedia =
    deps.compositeDependencies?.product ??
    ((mediaInput) =>
      prepareConversationDelivery(mediaInput, deps.mediaDependencies));
  const row =
    maxDeliveryParts >= 3 && mediaPresentation?.verifiedProducts
      ? await prepareMedia({
          body: commonLayout.variables["shop.name"],
          binding: {
            variable: "response.productImage",
            placement: "BEFORE_BODY",
            optional: true,
          },
          shopId: context.shopId,
          displayedPairs: presentedPairs,
          verifiedProducts: mediaPresentation.verifiedProducts,
          deadlineAt,
          signal,
          productRow: true,
        }).catch(() => undefined)
      : undefined;
  const bodyParts = recoveryReplyBodyParts(boundaries, row?.plan, maxDeliveryParts);
  const includeHeader = maxDeliveryParts > MIN_RECOVERY_REPLY_DELIVERY_PARTS;
  const prepared = includeHeader
    ? await prepareCompositeReply(
        {
          common: commonLayout,
          conversationId: input.conversationId,
          messageIdentity: input.messageIdentity,
          bodyParts,
          deadlineAt,
          ...(signal ? { signal } : {}),
        },
        {
          ...deps.compositeDependencies,
          ...(deps.logger ? { logger: deps.logger } : {}),
          ...(deps.logoResolver ? { logoResolver: deps.logoResolver } : {}),
        },
      )
    : null;
  const compositeReceipt = prepared?.receipt;
  const brandMediaPolicy = prepared?.policy;
  const multipartPlan = prepared?.plan ?? buildRecoveryMultipartDeliveryPlan({
    parts: includeHeader
      ? [
          {
            role: "HEADER",
            plan: {
              schemaVersion: 1,
              kind: "TEXT",
              body: boundaries.header,
            },
          },
          ...bodyParts,
        ]
      : bodyParts,
    checkoutUrl: checkout,
    checkoutFooter: "FINAL_PART",
  });
  const responseDigest = input.commercePresentation
    ? digest(
        stableJson({
          envelope: input.commercePresentation.envelope,
          verified: input.commercePresentation.verified,
          productPairs: input.commercePresentation.productPairs ?? [],
          verifiedProducts: input.commercePresentation.verifiedProducts ?? null,
        }),
      )
    : digest(input.responseBody);
  const applicationKey =
    input.source === "HUMAN"
      ? humanCommonLayoutApplicationKey({
          commandId: input.messageIdentity,
          conversationId: input.conversationId,
          shopId: context.shopId,
          slotEditVersion: selected.slot.editVersion,
          textBody: input.responseBody,
          body,
          receipt: commonLayout,
          ...(compositeReceipt
            ? {
                composite: {
                  plan: multipartPlan,
                  receipt: compositeReceipt,
                  policyRef: brandMediaPolicy ?? null,
                },
              }
            : {}),
        })
      : wrapperApplicationKey({
          conversationId: input.conversationId,
          messageIdentity: input.messageIdentity,
          source: input.source,
          wrapperDefinitionId: selected.reference.definitionId,
          localeId: selected.reference.localeId,
          contentHash: selected.reference.contentHash,
          editVersion: selected.slot.editVersion,
          responseDigest,
          body,
          recoveryCheckoutUrl: checkout,
          commonLayout,
          multipartPlan,
          ...(compositeReceipt ? { compositeReceipt } : {}),
        });
  return {
    kind: "rendered",
    body,
    wrapperDefinitionId: selected.reference.definitionId,
    localeId: selected.reference.localeId,
    audience: "SHARED",
    slotEditVersion: selected.slot.editVersion,
    languageTag: selected.reference.languageTag,
    contentHash: selected.reference.contentHash,
    messageIdentity: input.messageIdentity,
    source: input.source,
    applicationKey,
    responseDigest,
    replayed: false,
    recoveryCheckoutUrl: checkout,
    commonLayout,
    multipartPlan,
    presentedPairs,
    ...(compositeReceipt ? { compositeReceipt } : {}),
    ...(brandMediaPolicy ? { brandMediaPolicy } : {}),
  };
}
