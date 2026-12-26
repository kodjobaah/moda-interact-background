import { readRecoveryCommonReference } from "./common-layout-policy.js";
import {
  captionWithinDisplayTarget,
  fitVerifiedProductCaption,
} from "../../commerce/compact-product-presentation.js";
import { readTemplateCompositeProfile } from "./composite-profile.js";
import {
  prepareCompositeReply,
  compositeReplyEnabled,
  type CompositeReceipt,
  type CompositeDependencies,
} from "./composite.js";
import {
  buildRecoveryMultipartDeliveryPlan,
  recoveryReplyBodyParts,
  composeCommerceWhatsAppPreview,
  buildConversationBrandImageDeliveryPlan,
  type RecoveryCompositeMultipartDeliveryPlanV2,
  type WrapperSlot,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import {
  commerceStoreHostname,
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
  resolveConversationLogo,
  readBrandMediaPolicyRef,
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
    presentedPairs =
      p.envelope.answerKind === "ANSWER"
        ? facts
          ? facts.map(({ productId, variantId }) => ({ productId, variantId }))
          : [...(p.productPairs ?? [])]
        : [];
  }
  const renderDiagnostic: { refusal?: { stage: string; reason: string } } = {};
  let boundaries = renderCommonLayoutBoundaries(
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
  if (basketProduct?.products[0]) {
    const { productId, variantId } = basketProduct.products[0];
    presentedPairs = [{ productId, variantId }];
  }
  let mediaPresentation =
    input.commercePresentation ??
    (basketProduct ? { verifiedProducts: basketProduct } : undefined);
  const ordered =
    input.source === "AI" &&
    process.env.RECOVERY_REPLY_BODY_PHOTOS_ENABLED === "true";
  const maxDeliveryParts = ordered
    ? await (
        deps.readReplyExecutionLimits ?? readRecoveryReplyExecutionLimits
      )().then(
        ({ maxDeliveryParts }) =>
          maxDeliveryParts ?? DEFAULT_RECOVERY_REPLY_DELIVERY_PARTS,
        () => MIN_RECOVERY_REPLY_DELIVERY_PARTS,
      )
    : DEFAULT_RECOVERY_REPLY_DELIVERY_PARTS;
  if (
    !ordered &&
    compositeReplyEnabled() &&
    input.source === "AI" &&
    input.commercePresentation?.envelope.answerKind === "ANSWER" &&
    !captionWithinDisplayTarget(boundaries.body + boundaries.footer)
  ) {
    const fitted = fitVerifiedProductCaption(
      input.commercePresentation,
      (candidate) =>
        renderCommonLayoutBoundaries(
          selected.reference,
          variables,
          candidate,
          context.shopId,
          input.conversationId,
        ),
    );
    if (fitted) {
      boundaries = fitted.boundaries;
      presentedPairs = fitted.pairs;
      mediaPresentation = fitted.presentation;
    }
  }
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
  let multipartPlan: RecoveryCompositeMultipartDeliveryPlanV2,
    brandMediaPolicy: BrandMediaPolicyRef | undefined,
    compositeReceipt: CompositeReceipt | undefined;
  if (ordered && maxDeliveryParts === MIN_RECOVERY_REPLY_DELIVERY_PARTS) {
    multipartPlan = buildRecoveryMultipartDeliveryPlan({
      parts: recoveryReplyBodyParts(boundaries, undefined, maxDeliveryParts),
      checkoutUrl: checkout,
    });
  } else if (ordered || compositeReplyEnabled()) {
    if (!ordered && !readTemplateCompositeProfile(commonLayout))
      return refuse("COMPOSITE_PROFILE", "MISSING_COMPOSITE_PROFILE");
    const deadlineAt =
      input.mediaDeadlineAt ?? input.commercePresentation?.deadlineAt ?? 0;
    const signal = input.mediaSignal ?? input.commercePresentation?.signal;
    const prepareMedia =
      deps.compositeDependencies?.product ??
      ((mediaInput) =>
        prepareConversationDelivery(mediaInput, deps.mediaDependencies));
    const row =
      ordered && maxDeliveryParts >= 3 && mediaPresentation?.verifiedProducts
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
    const bodyParts = ordered
      ? recoveryReplyBodyParts(boundaries, row?.plan, maxDeliveryParts)
      : undefined;
    const prepared = await prepareCompositeReply(
      {
        common: commonLayout,
        conversationId: input.conversationId,
        messageIdentity: input.messageIdentity,
        presentedPairs: ordered ? [] : presentedPairs,
        ...(!ordered && mediaPresentation
          ? { presentation: mediaPresentation }
          : {}),
        deadlineAt,
        ...(signal ? { signal } : {}),
        ...(bodyParts ? { bodyParts } : {}),
      },
      {
        ...deps.compositeDependencies,
        ...(deps.logger ? { logger: deps.logger } : {}),
        ...(deps.mediaDependencies && !deps.compositeDependencies?.product
          ? {
              product: (
                mediaInput: Parameters<typeof prepareConversationDelivery>[0],
              ) =>
                prepareConversationDelivery(mediaInput, deps.mediaDependencies),
            }
          : {}),
        ...(deps.logoResolver ? { logoResolver: deps.logoResolver } : {}),
      },
    );
    if (prepared) {
      multipartPlan = prepared.plan;
      if (prepared.kind === "COMPOSITE") {
        brandMediaPolicy = prepared.policy;
        compositeReceipt = prepared.receipt;
      }
    } else
      multipartPlan = buildRecoveryMultipartDeliveryPlan({
        parts: bodyParts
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
          : [
              {
                role: "ANSWER",
                plan: { schemaVersion: 1, kind: "TEXT", body },
              },
            ],
        checkoutUrl: checkout,
        ...(bodyParts ? { checkoutFooter: "FINAL_PART" as const } : {}),
      });
  } else {
    const headerBody = boundaries.header + boundaries.footer,
      answerBody = boundaries.body + boundaries.footer;
    let header: import("@modainteract/moda-interact-shared/commerce/presentation").ConversationMediaDeliveryPlan =
      { schemaVersion: 1, kind: "TEXT", body: headerBody };

    if (!basketProduct && Array.from(headerBody).length <= 1024) {
      try {
        const resolved = await (deps.logoResolver ?? resolveConversationLogo)(
          context.shopId,
        );
        const policy = readBrandMediaPolicyRef(resolved?.policyRef),
          image = resolved?.image;
        if (
          image &&
          policy &&
          policy.publicOrigin === image.publicOrigin &&
          image.origin.shopId === context.shopId &&
          ["LOGO", "SQUARE_LOGO"].includes(image.origin.role) &&
          image.origin.shopDomain ===
            commerceStoreHostname(variables["shop.websiteUrl"])
        ) {
          const built = buildConversationBrandImageDeliveryPlan({
            plan: header,
            origin: image.origin,
            publicOrigin: image.publicOrigin,
            image,
          });
          if (built.plan.kind !== "IMAGE") header = built.plan;
          if (header.kind === "BRAND_IMAGE") brandMediaPolicy = policy;
        }
      } catch {
        /* Optional logo cannot discard authored content. */
      }
    }
    const consolidated = brandedMainReplyEnabled();
    const captionFits = !consolidated && Array.from(answerBody).length <= 1024;
    const media = mediaPresentation
      ? await prepareConversationDelivery(
          {
            body: captionFits ? answerBody : boundaries.footer,
            binding: {
              variable: "response.productImage",
              placement: "BEFORE_BODY",
              optional: true,
            },
            shopId: context.shopId,
            displayedPairs: presentedPairs,
            verifiedProducts: mediaPresentation.verifiedProducts,
            deadlineAt:
              input.commercePresentation?.deadlineAt ??
              input.mediaDeadlineAt ??
              Date.now(),
            signal: input.commercePresentation?.signal,
          },
          deps.mediaDependencies,
        ).catch((error: unknown) => {
          if (!basketProduct) throw error;
          return null;
        })
      : null;
    const parts: import("@modainteract/moda-interact-shared/commerce/presentation").RecoveryMultipartDeliveryPlan["parts"] =
      [];
    if (consolidated) {
      let main: typeof header = { schemaVersion: 1, kind: "TEXT", body };
      if (Array.from(body).length <= 1024 && header.kind === "BRAND_IMAGE")
        main = { ...header, body };
      else brandMediaPolicy = undefined;
      if (main.kind === "BRAND_IMAGE" || media?.plan.kind === "IMAGE")
        parts.push({ role: "HEADER", plan: main });
      else parts.push({ role: "ANSWER", plan: main });
      if (media?.plan.kind === "IMAGE")
        parts.push({ role: "PRODUCT", plan: media.plan });
    } else {
      parts.push({ role: "HEADER", plan: header });
      if (media?.plan.kind === "IMAGE") {
        parts.push({ role: "PRODUCT", plan: media.plan });
        if (!captionFits)
          parts.push({
            role: "ANSWER",
            plan: { schemaVersion: 1, kind: "TEXT", body: answerBody },
          });
      } else
        parts.push({
          role: "ANSWER",
          plan: { schemaVersion: 1, kind: "TEXT", body: answerBody },
        });
    }
    // If a physical caption/text cannot fit, preserve the whole valid logical
    // response in the existing one-message TEXT fallback, never truncate it.

    try {
      multipartPlan = buildRecoveryMultipartDeliveryPlan({
        parts,
        checkoutUrl: checkout,
      });
    } catch {
      multipartPlan = buildRecoveryMultipartDeliveryPlan({
        parts: [
          { role: "ANSWER", plan: { schemaVersion: 1, kind: "TEXT", body } },
        ],
        checkoutUrl: checkout,
      });
      brandMediaPolicy = undefined;
    }
  }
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

/** Reader-first rollout: all unrecognized values keep legacy writes disabled. */
export const brandedMainReplyEnabled = () =>
  process.env.RECOVERY_BRANDED_MAIN_REPLY_ENABLED === "true";
