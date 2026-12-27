import {
  canonicalJson,
  CommerceToolOutputs,
  mergeConversationProductContext,
  uniqueCommerceReplyProducts,
  type CommerceConversationProductContext,
  type CommerceProductObservation,
  type CommerceTurnIdentity,
} from "@modainteract/moda-interact-shared/commerce";
import {
  composeCommerceWhatsAppPreview,
  CommerceVerifiedPresentationSchema,
  chooseConversationProductRowSources,
  prepareRecoveryReplyFallback,
  resolveRecoveryReplyBasketPhoto,
  shouldUseRecoveryReplyFallback,
  type CommerceVerifiedPresentation,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import type { RunCommerceTurnResult } from "@modainteract/moda-interact-shared/commerce/runner";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { resolveModaConfigurationLocale } from "@modainteract/moda-interact-shared/internationalization";
import type { CommerceAgentResult } from "../agents/types.js";
import { conversationLanguageService } from "../services/conversation-language.service.js";
import {
  supportedOutreachLocale,
  type recoveryReplyFallbackLocale,
} from "../services/recovery-template-integration/customer-outreach-locale.js";
import { shouldReferAfterUngroundedDiscovery } from "./discovery-factuality.js";
import {
  recordEvidenceRefreshOutcome,
  type EvidenceExtractor,
  type TurnEvidenceRegistry,
} from "./evidence.js";
import { projectFinalSelectionShape } from "./final-selection-shape.js";
import { digest } from "./grants.js";
import { hostDiagnostic } from "./host-diagnostics.js";
import {
  renderRefreshedRecoveryIdentityDecision,
  type RecoveryIdentityDecisionReceipt,
} from "./identity-terminal-presentation.js";
import { CommerceHostError } from "./mcp-client.js";
import { namedCatalogueMatches } from "./named-catalogue-request.js";
import {
  prepareProductFactsPresentation,
  PresentationVerificationError,
} from "./presentation.js";
import { readRecommendationSelection } from "./recommendations/disposition.js";
import { verifyRecoveryRecommendations } from "./recommendations/verify-recovery.js";
import type { RecoveryVerificationContext } from "./recommendations/refresh-recovery-facts.js";
import { renderStoreReferral } from "./referral.js";
import { confirmedRecoveryReplyOffers } from "./recovery-reply-offers.js";
import { containsInternalReplyContent } from "./reply-content.js";

export async function composeRecoveryResponse({
  result,
  verification,
  turn,
  logger,
  evidence,
  extractEvidence,
  productContext,
  latestCustomerMessage,
  fallbackLanguageTag,
  resolvedMessageLanguageTag,
  shopperLanguageDetection,
  explicitReply,
  currentLanguageTag,
  namedRequest,
  cheaperAlternatives,
  currentDiscoveryAttempted,
  unsupportedShippingOmitted,
  identityReceipt,
  responseContractHash,
  deadlineAt,
  maxRemoteCalls,
  cancelled,
}: {
  result: Extract<RunCommerceTurnResult, { ok: true }>;
  verification: RecoveryVerificationContext;
  turn: CommerceTurnIdentity;
  logger: StructuredLogger;
  evidence: TurnEvidenceRegistry;
  extractEvidence: EvidenceExtractor;
  productContext: CommerceConversationProductContext | null;
  latestCustomerMessage: string;
  fallbackLanguageTag: ReturnType<typeof recoveryReplyFallbackLocale>;
  resolvedMessageLanguageTag: string | undefined;
  shopperLanguageDetection: { languageTag: string; confidence: number } | undefined;
  explicitReply: boolean;
  currentLanguageTag: string;
  namedRequest: string | null;
  cheaperAlternatives: boolean;
  currentDiscoveryAttempted: boolean;
  unsupportedShippingOmitted: boolean;
  identityReceipt: RecoveryIdentityDecisionReceipt | null;
  responseContractHash: string;
  deadlineAt: number;
  maxRemoteCalls: number;
  cancelled: () => boolean;
}): Promise<CommerceAgentResult> {
  const {
    recovery,
    recommendationContext,
    recommendationObservations,
    assertCurrent,
    available,
    descriptors,
    toolNotGranted,
    client,
    signal,
    observeMcp,
  } = verification;
  let envelope = result.result;
  if (containsInternalReplyContent(envelope.replyText)) {
    throw new CommerceHostError(
      "INVALID_FINAL",
      false,
      hostDiagnostic("host.runner_result", "HOST_UNSAFE_MODEL_REPLY"),
    );
  }
  let usedCalls = result.usage.remoteCalls;
  if (envelope.answerKind === "ANSWER" && envelope.evidenceIds.length > 0) {
    const refresh = await evidence.refresh(envelope.evidenceIds, {
      remoteCalls: usedCalls,
      maxRemoteCalls,
      now: Date.now,
      assertCurrent: async () => {
        await assertCurrent();
      },
      isCancelled: () => cancelled(),
      replay: async ({ name, arguments: args }) => {
        const invocation = (await available()).get(name);
        if (!invocation) throw toolNotGranted();
        usedCalls += 1;
        return client.call(invocation, args, signal);
      },
      extractEvidence,
    });
    recordEvidenceRefreshOutcome(refresh);
    if (cancelled()) throw new CommerceHostError("CANCELLED");
    await assertCurrent();
    if (refresh.kind === "suppress")
      throw new CommerceHostError(refresh.reason);
    if (refresh.kind === "refer")
      envelope = {
        ...envelope,
        answerKind: "REFER_TO_STORE",
        referralReason: "UNVERIFIABLE_FACTS",
        evidenceIds: [],
        details: {},
      };
  }
  const languageEvaluation =
    conversationLanguageService.evaluateDetectedLanguage({
      recoveryConversation: true,
      message: latestCustomerMessage,
      currentLanguageTag: fallbackLanguageTag,
      currentLanguageSource: explicitReply
        ? "customer-explicit"
        : "platform-default",
      detectedLanguageTag: envelope.detectedLanguageTag,
      detectedLanguageConfidence: envelope.detectedLanguageConfidence,
    });
  const replyLanguageTag =
    resolvedMessageLanguageTag ??
    supportedOutreachLocale(languageEvaluation.languageTag) ??
    fallbackLanguageTag;
  const replyLocale = resolveModaConfigurationLocale(replyLanguageTag);
  const hasDetectionCandidate =
    envelope.detectedLanguageTag !== null ||
    envelope.detectedLanguageConfidence !== null;
  if (hasDetectionCandidate) {
    logger.debug("whatsapp.language.detection_received", {
      conversationId: turn.conversationId,
      observedVersion: turn.inboundVersion,
      currentLanguageTag,
      detectedLanguageTag: envelope.detectedLanguageTag,
      detectedLanguageConfidence: envelope.detectedLanguageConfidence,
    });
  }
  if (languageEvaluation.reason !== "accepted") {
    if (hasDetectionCandidate) {
      logger.debug("whatsapp.language.detection_rejected", {
        conversationId: turn.conversationId,
        observedVersion: turn.inboundVersion,
        currentLanguageTag,
        detectedLanguageTag: envelope.detectedLanguageTag,
        detectedLanguageConfidence: envelope.detectedLanguageConfidence,
        reason: languageEvaluation.reason,
      });
    }
  }
  let currentShippingPresentationVerified = false;
  let commerceVerifiedPresentation: CommerceVerifiedPresentation =
    CommerceVerifiedPresentationSchema.parse({
      schemaVersion: 1,
      brandName: recovery.shop.brand?.brandName ?? null,
      locale: replyLocale,
      storeUrl: recommendationContext.storeUrl,
      disposition: "STANDARD",
      products: [],
      optionFacts: [],
      productFacts: [],
      requiresShipping: null,
      policyUrl: null,
      includeNoVerifiedOffer: false,
    });
  const productObservations = (): CommerceProductObservation[] =>
    [
      ...recommendationObservations.all("commerce_search_products"),
      ...recommendationObservations.all("commerce_get_product"),
    ].map((observation) => {
      const products =
        observation.toolName === "commerce_search_products"
          ? CommerceToolOutputs.commerce_search_products.parse(
              observation.output,
            ).products
          : (() => {
              const product = CommerceToolOutputs.commerce_get_product.parse(
                observation.output,
              ).product;
              return product ? [product] : [];
            })();
      return {
        toolName: observation.toolName,
        products,
        observedAt: observation.observedAt,
      };
    });
  const imageProducts: NonNullable<
    ReturnType<typeof CommerceToolOutputs.commerce_get_product.parse>["product"]
  >[] = [];
  if (namedRequest && envelope.answerKind === "ANSWER") {
    const matches = namedCatalogueMatches(
      namedRequest,
      recommendationObservations,
    );
    const keys = new Set(
      matches.map((product) =>
        JSON.stringify([product.productId, product.variantId]),
      ),
    );
    const selections = [
      envelope.details.productRecommendations,
      envelope.details.productDetailSelections,
      envelope.details.productOptionSelections,
    ].flatMap((items) => (Array.isArray(items) ? items : []));
    if (
      selections.length === 0 ||
      selections.some(
        (product) =>
          !keys.has(JSON.stringify([product?.productId, product?.variantId])),
      )
    ) {
      logger.info("commerce.response.named_search_unverified", {
        shopId: turn.shopId,
        recoveryId: recovery.id,
        conversationId: turn.conversationId,
        inboundVersion: turn.inboundVersion,
      });
      envelope = {
        ...envelope,
        answerKind: "REFER_TO_STORE",
        referralReason: "UNVERIFIABLE_FACTS",
        evidenceIds: [],
        details: {},
      };
    }
  }
  if (
    cheaperAlternatives &&
    envelope.answerKind === "ANSWER" &&
    !readRecommendationSelection(envelope.details)?.productRecommendations
      ?.length
  ) {
    envelope = {
      ...envelope,
      answerKind: "REFER_TO_STORE",
      referralReason: "UNVERIFIABLE_FACTS",
      evidenceIds: [],
      details: {},
    };
  }
  const authorizedPairs = [
    ...(productContext?.references ?? []),
    ...productObservations().flatMap((item) => item.products),
  ];
  let presentedRecommendationPairs: {
    productId: string;
    variantId: string | null;
  }[] = [];
  let factsPresentation: CommerceVerifiedPresentation | null = null;
  if (envelope.answerKind === "ANSWER") {
    factsPresentation = await prepareProductFactsPresentation({
      envelope,
      authorizedPairs,
      brandName: recovery.shop.brand?.brandName ?? null,
      locale: replyLocale,
      storeUrl: recommendationContext.storeUrl,
      assertCurrent: async () => {
        await assertCurrent();
      },
      consumeBudget: () => {
        if (signal.aborted) throw new PresentationVerificationError("DEADLINE");
        if (usedCalls >= maxRemoteCalls)
          throw new PresentationVerificationError("BUDGET_EXHAUSTED");
        usedCalls += 1;
      },
      readProduct: async (pair) => {
        const invocation = (await available()).get("commerce_get_product");
        if (!invocation) throw new CommerceHostError("DENIED", false);
        const fresh = await observeMcp(() =>
          client.call(invocation, pair, signal),
        );
        if (fresh.status !== "OK")
          throw new CommerceHostError(
            fresh.code,
            fresh.retryable,
            hostDiagnostic("presentation.verify", "HOST_PRESENTATION_REJECTED"),
          );
        const parsed = CommerceToolOutputs.commerce_get_product.safeParse(
          fresh.data,
        );
        if (!parsed.success)
          throw new CommerceHostError(
            "INCOMPATIBLE_VERSION",
            false,
            hostDiagnostic("mcp.tool_result", "MCP_TOOL_RESULT_SCHEMA_INVALID"),
            parsed.error,
          );
        recommendationObservations.record({
          toolName: "commerce_get_product",
          descriptorIdentity: canonicalJson(
            descriptors.find((d) => d.name === "commerce_get_product"),
          ),
          arguments: pair,
          output: parsed.data,
        });
        if (parsed.data.product) {
          imageProducts.push(parsed.data.product);
          const product = parsed.data.product;
          try {
            logger.info("commerce.product.lookup.verified", {
              shopId: turn.shopId,
              conversationId: turn.conversationId,
              recoveryId: recovery.id,
              productId: product.productId,
              variantId: product.variantId,
              stockStatus: product.stock?.status ?? "UNAVAILABLE",
              stockScope:
                product.stock?.status === "KNOWN" ? product.stock.scope : null,
              // Provider-only unavailable reasons remain in MCP diagnostics; the wire intentionally carries status only.
              reason:
                product.stock?.status === "KNOWN"
                  ? "KNOWN"
                  : product.stock?.status === "NOT_TRACKED"
                    ? "NOT_TRACKED"
                    : product.stock
                      ? null
                      : "MISSING_PROVIDER_FIELD",
              contextReferenceCount: productContext?.references.length ?? 0,
              presentationCount:
                productContext?.presentation?.references.length ?? 0,
            });
          } catch {
            /* best effort */
          }
        }
        return parsed.data;
      },
    });
    if (factsPresentation) commerceVerifiedPresentation = factsPresentation;
  }
  const compositionDiagnostic = (fields: Record<string, unknown>) => {
    try {
      logger.info("commerce.response.composition", {
        ...fields,
        purpose: "live",
        shopId: turn.shopId,
        conversationId: turn.conversationId,
        inboundVersion: turn.inboundVersion,
        recoveryId: recovery.id,
      });
    } catch {
      /* Diagnostics must never affect delivery. */
    }
  };
  if (envelope.answerKind === "ANSWER") {
    const details =
      envelope.details &&
      typeof envelope.details === "object" &&
      !Array.isArray(envelope.details)
        ? (envelope.details as Record<string, unknown>)
        : {};
    const selection = readRecommendationSelection(details);
    compositionDiagnostic({
      stage: "SELECTION_SHAPE",
      ...projectFinalSelectionShape(envelope),
      parsedShippingSelectionPresent: Boolean(
        selection?.shippingInformationSelection,
      ),
      parsedRecommendationCount: Math.min(
        selection?.productRecommendations?.length ?? 0,
        4,
      ),
    });
    compositionDiagnostic({
      stage: "RECOMMENDATION_SELECTION",
      answerKind: envelope.answerKind,
      selectionValid: selection !== null,
      disposition: selection?.responseDisposition ?? "STANDARD",
      proposals:
        selection?.productRecommendations?.map((p) => ({
          productId: p.productId,
          variantId: p.variantId,
          promotionKind: p.promotionKind,
          scope: p.scope,
        })) ?? [],
      reason: selection?.productRecommendations?.length
        ? null
        : "MODEL_SELECTED_NO_RECOMMENDATIONS",
      factsPresentation: factsPresentation !== null,
    });
    const ownsPresentation = [
      "productRecommendationVersion",
      "productRecommendations",
      "responseDisposition",
      "shippingInformationSelection",
    ].some((key) => Object.hasOwn(details, key));
    const observationsLatch =
      recommendationObservations.all("commerce_get_product").length > 0 ||
      recommendationObservations.all("commerce_search_products").length > 0 ||
      recommendationObservations.all("commerce_get_discount_options").length >
        0 ||
      recommendationObservations.all("commerce_get_discount_details").length >
        0 ||
      recommendationObservations
        .all("commerce_get_shipping_information")
        .some((item) => item.arguments.productId !== null);
    const controlled =
      ownsPresentation ||
      observationsLatch ||
      selection?.responseDisposition === "OUT_OF_SCOPE_REDIRECT" ||
      selection?.responseDisposition === "SHIPPING_INFORMATION_UNVERIFIED";
    if (controlled && (!factsPresentation || selection?.productRecommendations?.length || selection?.shippingInformationSelection)) {
      const verified = await verifyRecoveryRecommendations({
        ...verification,
        replyLocale,
        selection,
        usedCalls,
        maxRemoteCalls,
        verifiedFactProducts: imageProducts,
        hasVerifiedFacts: factsPresentation !== null,
        cheaperAlternatives,
        compositionDiagnostic,
      });
      commerceVerifiedPresentation = {
        ...verified.presentation,
        disposition: verified.presentation.disposition === "STANDARD" && factsPresentation
          ? factsPresentation.disposition
          : verified.presentation.disposition,
        productFacts: factsPresentation?.productFacts ?? [],
        optionFacts: factsPresentation?.optionFacts ?? [],
      };
      usedCalls = verified.usedCalls;
      presentedRecommendationPairs = verified.pairs;
      imageProducts.push(...verified.imageProducts);
      currentShippingPresentationVerified = verified.shippingVerified;
      if (verified.cheaperAlternativesUnverified) {
        envelope = {
          ...envelope,
          answerKind: "REFER_TO_STORE",
          referralReason: "UNVERIFIABLE_FACTS",
          evidenceIds: [],
          details: {},
        };
      }
    }
  }
  if (identityReceipt && envelope.answerKind === "ANSWER") {
    try {
      envelope = {
        ...envelope,
        replyText: renderRefreshedRecoveryIdentityDecision({
          receipt: identityReceipt,
          original: result.result,
          turn,
          responseContractHash,
          presentation: commerceVerifiedPresentation,
          currentProducts: imageProducts,
          digest,
        }),
      };
    } catch {
      throw new CommerceHostError(
        "INVALID_FINAL",
        false,
        hostDiagnostic("host.runner_result", "HOST_RUNNER_FAILURE"),
      );
    }
  }
  if (
    shouldReferAfterUngroundedDiscovery({
      attempted: currentDiscoveryAttempted,
      answerKind: envelope.answerKind,
      presentation: commerceVerifiedPresentation,
      shippingVerified: currentShippingPresentationVerified,
    })
  ) {
    envelope = {
      ...envelope,
      answerKind: "REFER_TO_STORE",
      referralReason: "UNVERIFIABLE_FACTS",
      evidenceIds: [],
      details: {},
    };
  }
  if (unsupportedShippingOmitted && envelope.answerKind === "ANSWER") {
    // Discard model prose that may repeat the unsupported shipping claim.
    const catalogueReply = composeCommerceWhatsAppPreview({
      envelope,
      presentation: commerceVerifiedPresentation,
      responseStyle: "LEGACY",
    });
    envelope =
      catalogueReply.kind === "ready" &&
      (commerceVerifiedPresentation.products.length ||
        commerceVerifiedPresentation.productFacts?.length ||
        commerceVerifiedPresentation.optionFacts.length)
        ? { ...envelope, replyText: catalogueReply.body }
        : {
            ...envelope,
            answerKind: "REFER_TO_STORE",
            referralReason: "UNVERIFIABLE_FACTS",
            evidenceIds: [],
            details: {},
          };
  }
  compositionDiagnostic({
    stage: "VERIFIED_PROJECTION",
    disposition: commerceVerifiedPresentation.disposition,
    productCount: commerceVerifiedPresentation.products.length,
    optionCount: commerceVerifiedPresentation.optionFacts.length,
    detailCount: commerceVerifiedPresentation.productFacts?.length ?? 0,
  });
  const fallbackReply = shouldUseRecoveryReplyFallback(envelope)
    ? prepareRecoveryReplyFallback({
        languageTag: replyLanguageTag,
        lineItems: recovery.lineItems,
        offers: confirmedRecoveryReplyOffers(recovery.outreachAttempts, turn.conversationId),
      })
    : null;
  const deliveredEnvelope =
    envelope.answerKind === "REFER_TO_STORE"
      ? {
          ...envelope,
          replyText: fallbackReply?.replyText ?? renderStoreReferral(
            recovery.shop.domain,
            replyLanguageTag,
            Boolean(
              namedRequest && envelope.referralReason === "UNVERIFIABLE_FACTS",
            ),
          ),
        }
      : envelope;
  const photoPairs = deliveredEnvelope.answerKind === "ANSWER"
    ? uniqueCommerceReplyProducts([
        ...(commerceVerifiedPresentation.productFacts ?? []),
        ...commerceVerifiedPresentation.optionFacts,
        ...presentedRecommendationPairs,
      ])
        .map(({ productId, variantId }) => ({ productId, variantId }))
        .slice(0, 3)
    : [];
  const verifiedProducts = {
    shopId: turn.shopId,
    platform: recommendationContext.provider,
    products: [...new Map(imageProducts.map((product) => [
      JSON.stringify([product.productId, product.variantId]), product,
    ])).values()].slice(0, 3),
  };
  const basketPhoto = await resolveRecoveryReplyBasketPhoto({
    hasPresentedProducts: chooseConversationProductRowSources({
      shopId: turn.shopId,
      platform: recommendationContext.provider,
      displayedPairs: photoPairs,
      verifiedProducts,
    }).length > 0,
    basket: Array.isArray(recovery.lineItems)
      ? recovery.lineItems
      : recommendationContext.basket?.lines ?? [],
    ...(recovery.updatedAt ? { savedAt: recovery.updatedAt.toISOString() } : {}),
    shopId: turn.shopId,
    shopDomain: recovery.shop.domain,
    platform: recommendationContext.provider,
    readProduct: async (pair) => {
      if (signal.aborted || usedCalls >= maxRemoteCalls) return undefined;
      const invocation = (await available()).get("commerce_get_product");
      if (!invocation) return undefined;
      await assertCurrent();
      const remaining = deadlineAt - Date.now() - 1000;
      if (remaining <= 0) return undefined;
      usedCalls += 1;
      const photoSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(remaining),
      ]);
      const fresh = await observeMcp(() =>
        client.call(invocation, pair, photoSignal),
      );
      if (fresh.status !== "OK") return null;
      const parsed = CommerceToolOutputs.commerce_get_product.safeParse(
        fresh.data,
      );
      return parsed.success ? parsed.data.product : null;
    },
  });
  if (basketPhoto) await assertCurrent();
  const deliveredProductObservations = productObservations();
  if (basketPhoto)
    deliveredProductObservations.push({
      toolName: "commerce_get_product",
      products: basketPhoto.verifiedProducts.products,
      observedAt: new Date().toISOString(),
    });
  // Custom details are intentionally not returned to the delivery adapter.
  return {
    answerKind: envelope.answerKind,
    referralReason: envelope.referralReason,
    evidenceIds: envelope.evidenceIds,
    replyText: deliveredEnvelope.replyText,
    commercePresentation: {
      envelope: deliveredEnvelope,
      verified: commerceVerifiedPresentation,
      resolvedReplyLanguageTag: replyLanguageTag,
      productPairs: basketPhoto?.displayedPairs ?? photoPairs,
      verifiedProducts: basketPhoto?.verifiedProducts ?? verifiedProducts,
      deadlineAt,
      signal,
    },
    ...(envelope.answerKind === "ANSWER" && deliveredProductObservations.length
      ? {
          productContextUpdate: mergeConversationProductContext(
            result.productContextUpdate ?? productContext,
            deliveredProductObservations,
            {
              shopId: turn.shopId,
              conversationId: turn.conversationId,
              platform: recommendationContext.provider,
              now: Date.now(),
            },
          ),
        }
      : {}),
    detectedLanguageTag: shopperLanguageDetection?.languageTag ?? envelope.detectedLanguageTag,
    detectedLanguageConfidence:
      shopperLanguageDetection?.confidence ?? envelope.detectedLanguageConfidence,
  };
}
