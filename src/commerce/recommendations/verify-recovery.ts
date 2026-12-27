import {
  canonicalJson,
  CommerceToolOutputs,
  isCommerceShippingObservationForSelection,
} from "@modainteract/moda-interact-shared/commerce";
import { CommerceVerifiedPresentationSchema } from "@modainteract/moda-interact-shared/commerce/presentation";
import type { resolveModaConfigurationLocale } from "@modainteract/moda-interact-shared/internationalization";
import { CommerceHostError } from "../mcp-client.js";
import { hostDiagnostic } from "../host-diagnostics.js";
import {
  refreshRecommendationContext,
  refreshRecommendationPolicy,
} from "./context.js";
import { evaluateRecommendationDiscountInspection } from "./observations.js";
import type { RecommendationSelection } from "./disposition.js";
import type { RenderRecommendationProduct } from "./render.js";
import { planRecommendationRefreshes } from "./revalidation.js";
import { decimalToMinorUnits } from "./money.js";
import { selectFallbackRecommendation } from "./fallback-selection.js";
import {
  applyVerifiedOfferTerms,
  type RetainedRecommendation,
  type VerifiedDiscountOptions,
} from "./offer-terms.js";

import {
  createRecoveryProductRefresh,
  refreshRecoveryDiscountDetails,
  refreshRecoveryShipping,
  type RecoveryVerificationContext,
} from "./refresh-recovery-facts.js";

export async function verifyRecoveryRecommendations({
  recovery,
  recommendationContext,
  recommendationObservations,
  assertCurrent,
  signal,
  db,
  replyLocale,
  selection,
  usedCalls,
  maxRemoteCalls = 10,
  verifiedFactProducts = [],
  hasVerifiedFacts = false,
  cheaperAlternatives,
  compositionDiagnostic,
  ...toolAccess
}: RecoveryVerificationContext & {
  replyLocale: ReturnType<typeof resolveModaConfigurationLocale>;
  selection: RecommendationSelection | null;
  usedCalls: number;
  maxRemoteCalls?: number;
  verifiedFactProducts?: readonly NonNullable<ReturnType<typeof CommerceToolOutputs.commerce_get_product.parse>["product"]>[];
  hasVerifiedFacts?: boolean;
  cheaperAlternatives: boolean;
  compositionDiagnostic: (fields: Record<string, unknown>) => void;
}) {
  const verification = {
    ...toolAccess,
    recovery,
    recommendationContext,
    recommendationObservations,
    assertCurrent,
    signal,
    db,
  };
  const calls = { used: usedCalls, limit: maxRemoteCalls };
  await assertCurrent();
  await refreshRecommendationPolicy({
    context: recommendationContext,
    db,
    signal,
    assertCurrent,
  });
  const inspection = evaluateRecommendationDiscountInspection(
    recommendationObservations,
    recommendationContext.policy,
  );
  compositionDiagnostic({ stage: "DISCOUNT_INSPECTION", inspection });
  const proposed =
    inspection === "NOT_REQUIRED" || inspection === "SATISFIED"
      ? (selection?.productRecommendations ?? [])
      : [];
  type ProductProposal = NonNullable<typeof proposed>[number];
  type Product = NonNullable<
    ReturnType<typeof CommerceToolOutputs.commerce_get_product.parse>["product"]
  >;
  const retained: RetainedRecommendation[] = [];
  const initialProductObservations = [
    ...recommendationObservations.all("commerce_get_product"),
    ...recommendationObservations.all("commerce_search_products"),
  ];
  const hasInitialProduct = (proposal: ProductProposal) =>
    initialProductObservations.some((observation) => {
      if (
        observation.arguments.productId === proposal.productId &&
        observation.arguments.variantId === proposal.variantId
      )
        return true;
      const output = observation.output as {
        products?: Product[];
        product?: Product | null;
      };
      return (
        (output.product?.productId === proposal.productId &&
          output.product.variantId === proposal.variantId) ||
        output.products?.some(
          (product) =>
            product.productId === proposal.productId &&
            product.variantId === proposal.variantId,
        ) === true
      );
    });
  let currentBasket = recommendationContext.basket;
  const seenProposalKeys = new Set<string>();
  const rejectProposal = (proposal: ProductProposal, reason: string) => {
    compositionDiagnostic({
      stage: "SELECTION_REJECTED",
      productId: proposal.productId,
      variantId: proposal.variantId,
      reason,
    });
    return false;
  };
  const budgetedCandidates = proposed.filter((proposal) => {
    if (
      !hasInitialProduct(proposal) ||
      (recommendationContext.provider === "SHOPIFY" &&
        proposal.variantId === null)
    )
      return rejectProposal(proposal, "UNOBSERVED_OR_INCOMPLETE_IDENTITY");
    if (
      (proposal.scope === "PRODUCT_ONLY" ||
        proposal.scope === "ADD_TO_BASKET") &&
      proposal.basketLineId !== null
    )
      return rejectProposal(proposal, "UNEXPECTED_BASKET_LINE");
    if (
      proposal.scope === "REPLACE_BASKET_LINE" &&
      (!currentBasket ||
        !proposal.basketLineId ||
        !currentBasket.lines.some(
          (line) => line.lineKey === proposal.basketLineId,
        ))
    )
      return rejectProposal(proposal, "BASKET_LINE_NOT_FOUND");
    if (
      proposal.scope !== "PRODUCT_ONLY" &&
      (!currentBasket ||
        currentBasket.lines.some(
          (line) =>
            !line.productId ||
            !line.quantity ||
            (recommendationContext.provider === "SHOPIFY" && !line.variantId),
        ))
    )
      return rejectProposal(proposal, "BASKET_CONTEXT_INCOMPLETE");
    if (
      (proposal.promotionKind !== "DISCOUNT" && proposal.offerIds.length > 0) ||
      (proposal.promotionKind === "DISCOUNT" &&
        (proposal.offerIds.length < 1 || proposal.offerIds.length > 3))
    )
      return rejectProposal(proposal, "INVALID_PROMOTION_SELECTION");
    const key = canonicalJson({
      productId: proposal.productId,
      variantId: proposal.variantId,
      scope: proposal.scope,
      basketLineId: proposal.basketLineId,
    });
    if (seenProposalKeys.has(key))
      return rejectProposal(proposal, "DUPLICATE_SELECTION");
    seenProposalKeys.add(key);
    return true;
  });
  compositionDiagnostic({
    stage: "RECOMMENDATION_FILTER",
    proposedCount: proposed.length,
    validCount: budgetedCandidates.length,
    rejectedCount: proposed.length - budgetedCandidates.length,
  });
  const softDisposition =
    selection?.responseDisposition === "OUT_OF_SCOPE_REDIRECT" ||
    selection?.responseDisposition === "SHIPPING_INFORMATION_UNVERIFIED";
  const currentContextProductIds = new Set(
    initialProductObservations
      .filter(
        (observation) =>
          observation.toolName === "commerce_get_product" ||
          observation.arguments.browse !== true,
      )
      .flatMap((observation) => {
        const output = observation.output as {
          product?: Product | null;
          products?: Product[];
        };
        return [
          output.product?.productId,
          ...(output.products ?? []).map((product) => product.productId),
        ].filter((productId): productId is string => Boolean(productId));
      }),
  );
  const basketProductIdentities = new Set(
    (currentBasket?.lines ?? [])
      .filter((line) => line.productId !== null)
      .map((line) =>
        canonicalJson({
          productId: line.productId,
          variantId: line.variantId,
        }),
      ),
  );
  const fallbackProposal = softDisposition
    ? selectFallbackRecommendation({
        selection: budgetedCandidates,
        observations: recommendationObservations,
        // A shipping limitation can accompany a verified product without a product page link.
        allowUnlinkedProductOnly:
          selection?.responseDisposition === "SHIPPING_INFORMATION_UNVERIFIED",
        currentProductIds: currentContextProductIds,
        basketProductIdentities,
      })
    : null;
  const proposalsToRefresh = softDisposition
    ? fallbackProposal
      ? [fallbackProposal]
      : []
    : budgetedCandidates;
  const availableOptions = new Map<
    string,
    VerifiedDiscountOptions["offers"][number]
  >();
  for (const observation of recommendationObservations.all(
    "commerce_get_discount_options",
  )) {
    const output = observation.output as ReturnType<
      typeof CommerceToolOutputs.commerce_get_discount_options.parse
    >;
    if (
      "outcome" in output ||
      output.mode !== recommendationContext.policy.mode
    )
      continue;
    for (const offer of output.offers) {
      if (
        recommendationContext.policy.mode !== "FIXED" ||
        recommendationContext.policy.authorisedDiscountIds.includes(
          offer.offerId,
        )
      )
        availableOptions.set(offer.offerId, offer);
    }
  }
  const genericPolicySelection = { productId: null, variantId: null };
  const observedGenericPolicy = recommendationObservations.latest(
    "commerce_get_shipping_information",
    genericPolicySelection,
  );
  const shippingSelection =
    selection?.shippingInformationSelection ??
    (selection?.responseDisposition === "SHIPPING_INFORMATION_UNVERIFIED" &&
    observedGenericPolicy &&
    isCommerceShippingObservationForSelection({
      selection: genericPolicySelection,
      observation: observedGenericPolicy.output,
      provider: recommendationContext.provider,
    })
      ? genericPolicySelection
      : undefined);
  const shippingArgs = shippingSelection
    ? {
        productId: shippingSelection.productId,
        variantId: shippingSelection.variantId,
      }
    : null;
  const shippingObserved =
    shippingArgs &&
    recommendationObservations.latest(
      "commerce_get_shipping_information",
      shippingArgs,
    );
  const planRefreshes = (
    proposals: readonly ProductProposal[],
    shippingCallKey: string | null,
  ) =>
    planRecommendationRefreshes({
      proposals: proposals.map((proposal) => ({
        proposal,
        productCallKey: canonicalJson({
          name: "commerce_get_product",
          arguments: {
            productId: proposal.productId,
            variantId: proposal.variantId,
          },
        }),
        basketCallKeys:
          proposal.scope === "PRODUCT_ONLY"
            ? []
            : (currentBasket?.lines ?? []).map((line) =>
                canonicalJson({
                  name: "commerce_get_product",
                  arguments: {
                    productId: line.productId,
                    variantId: line.variantId,
                  },
                }),
              ),
        offerIds:
          proposal.promotionKind === "DISCOUNT"
            ? proposal.offerIds.filter((id) => availableOptions.has(id))
            : [],
      })),
      ...(shippingCallKey
        ? { shippingCallKey }
        : shippingObserved && shippingArgs
          ? {
              shippingCallKey: canonicalJson({
                name: "commerce_get_shipping_information",
                arguments: shippingArgs,
              }),
            }
          : {}),
      availableCalls: Math.max(
        0,
        calls.limit - calls.used - Number(cheaperAlternatives),
      ),
      satisfiedCallKeys: verifiedFactProducts.map(({ productId, variantId }) =>
        canonicalJson({ name: "commerce_get_product", arguments: { productId, variantId } }),
      ),
    });
  let refreshPlan = planRefreshes(proposalsToRefresh, null);
  if (
    refreshPlan.proposals.some((item) => item.proposal.scope !== "PRODUCT_ONLY")
  ) {
    const refreshedBasket = await refreshRecommendationContext({
      context: recommendationContext,
      recoveryId: recovery.id,
      db,
      signal,
      assertCurrent,
    });
    if (refreshedBasket.basketChanged) {
      currentBasket = null;
      refreshPlan = planRecommendationRefreshes({
        proposals: refreshPlan.proposals.filter(
          (item) => item.proposal.scope === "PRODUCT_ONLY",
        ),
        ...(refreshPlan.shippingCallKey
          ? { shippingCallKey: refreshPlan.shippingCallKey }
          : {}),
        availableCalls: Math.max(
          0,
          10 - calls.used - Number(cheaperAlternatives),
        ),
      });
    } else currentBasket = refreshedBasket.basket;
  }
  const budgeted = refreshPlan.proposals.map((item) => ({
    ...item.proposal,
    offerIds: [...item.offerIds],
    promotionKind:
      item.proposal.promotionKind === "DISCOUNT" && item.offerIds.length === 0
        ? ("NONE" as const)
        : item.proposal.promotionKind,
  }));
  compositionDiagnostic({
    stage: "REFRESH_PLAN",
    selectedCount: proposalsToRefresh.length,
    plannedCount: budgeted.length,
    reason:
      budgeted.length < proposalsToRefresh.length
        ? "REFRESH_BUDGET_OR_BASKET_CHANGED"
        : null,
  });
  const shippingPlanned = refreshPlan.shippingCallKey !== null;
  const { refreshProduct, getRefreshedProduct } = createRecoveryProductRefresh(
    verification,
    initialProductObservations,
    calls,
    verifiedFactProducts,
  );
  const comparisonLine =
    cheaperAlternatives && currentBasket?.lines.length === 1
      ? currentBasket.lines[0]
      : null;
  const comparisonProduct =
    comparisonLine?.productId && budgeted.length > 0
      ? await refreshProduct(
          comparisonLine.productId,
          comparisonLine.variantId,
          false,
        )
      : null;
  const comparisonPrice =
    comparisonProduct?.currency && comparisonProduct.unitPrice
      ? decimalToMinorUnits(
          comparisonProduct.unitPrice,
          comparisonProduct.currency,
        )
      : null;
  for (const proposal of budgeted) {
    const product = await refreshProduct(
      proposal.productId,
      proposal.variantId,
      true,
    );
    if (!product) {
      compositionDiagnostic({
        stage: "PRODUCT_REFRESH",
        productId: proposal.productId,
        variantId: proposal.variantId,
        outcome: "REJECTED",
        reason: "PRODUCT_REFRESH_NOT_VERIFIED",
      });
      continue;
    }
    if (cheaperAlternatives) {
      const price =
        product.currency && product.unitPrice
          ? decimalToMinorUnits(product.unitPrice, product.currency)
          : null;
      if (
        price === null ||
        comparisonPrice === null ||
        product.currency !== comparisonProduct?.currency ||
        price >= comparisonPrice
      ) {
        rejectProposal(proposal, "CHEAPER_PRICE_UNVERIFIED");
        continue;
      }
    }
    // Missing storefront links permit catalogue discovery only, never basket actions.
    const facts = {
      title: product.title,
      quantity: proposal.quantity,
      currentPrice: product.unitPrice,
      currency: product.currency,
    };
    let renderFacts: RenderRecommendationProduct;
    if (proposal.scope === "PRODUCT_ONLY") {
      renderFacts = { ...facts, scope: proposal.scope, url: product.url };
    } else {
      if (product.url === null) {
        compositionDiagnostic({
          stage: "PRODUCT_REFRESH",
          productId: proposal.productId,
          variantId: proposal.variantId,
          outcome: "REJECTED",
          reason: "PRODUCT_REFRESH_NOT_VERIFIED",
        });
        continue;
      }
      renderFacts = { ...facts, scope: proposal.scope, url: product.url };
    }
    compositionDiagnostic({
      stage: "PRODUCT_REFRESH",
      productId: proposal.productId,
      variantId: proposal.variantId,
      outcome: "ACCEPTED",
    });
    retained.push({ proposal, product, renderFacts });
  }
  if (
    currentBasket &&
    retained.some(({ proposal }) => proposal.scope !== "PRODUCT_ONLY")
  ) {
    const basketLines = [...currentBasket.lines].sort((a, b) =>
      a.lineKey.localeCompare(b.lineKey),
    );
    for (const line of basketLines) {
      if (
        !line.productId ||
        !line.quantity ||
        (recommendationContext.provider === "SHOPIFY" && !line.variantId)
      )
        continue;
      await refreshProduct(line.productId, line.variantId, false);
    }
  }
  const optionsById = availableOptions;
  const retainedOfferIds = new Set(
    retained.flatMap(({ proposal }) => proposal.offerIds),
  );
  const plannedOfferIds = [
    ...new Set(
      refreshPlan.proposals
        .flatMap((item) => item.offerIds)
        .filter((offerId) => retainedOfferIds.has(offerId)),
    ),
  ];
  const refreshedDetails = await refreshRecoveryDiscountDetails(
    verification,
    plannedOfferIds,
    optionsById,
    calls,
  );
  applyVerifiedOfferTerms({
    retained,
    recommendationContext,
    currentBasket,
    optionsById,
    refreshedDetails,
    getRefreshedProduct,
  });
  await refreshRecommendationPolicy({
    context: recommendationContext,
    db,
    signal,
    assertCurrent,
  });
  const shippingPresentation = await refreshRecoveryShipping(
    verification,
    shippingSelection,
    shippingArgs,
    shippingPlanned,
    calls,
  );
  await refreshRecommendationPolicy({
    context: recommendationContext,
    db,
    signal,
    assertCurrent,
  });
  const locale = replyLocale;
  const disposition = selection?.responseDisposition ?? "STANDARD";
  const renderedProducts: RenderRecommendationProduct[] = retained.map(
    ({ renderFacts }) => renderFacts,
  );
  compositionDiagnostic({
    stage: "SHIPPING_SELECTION_EVIDENCE",
    selected: Boolean(shippingSelection),
    verified: Boolean(shippingPresentation),
  });
  const hasObservedProducts = initialProductObservations.some((observation) => {
    const output = observation.output as {
      products?: Product[];
      product?: Product | null;
    };
    return Boolean(output.product) || Boolean(output.products?.length);
  });
  if (
    hasObservedProducts &&
    !hasVerifiedFacts &&
    !cheaperAlternatives &&
    !shippingPresentation &&
    (disposition === "SHIPPING_INFORMATION_UNVERIFIED" ||
      (disposition === "STANDARD" && renderedProducts.length === 0))
  ) {
    compositionDiagnostic({
      stage: "RESULT",
      outcome: "REFUSED",
      reason: "MISSING_VERIFIED_PRODUCT_SELECTION",
    });
    throw new CommerceHostError(
      "INVALID_FINAL",
      false,
      hostDiagnostic("host.runner_result", "HOST_RUNNER_FAILURE"),
    );
  }
  const includeNoVerifiedOffer =
    inspection === "SATISFIED" &&
    recommendationObservations.all("commerce_get_discount_options").length >
      0 &&
    retained.length > 0 &&
    retained.some((item) => item.proposal.promotionKind === "DISCOUNT") &&
    retained.every((item) => !item.renderFacts.offerTerms?.length);
  const presentation = CommerceVerifiedPresentationSchema.parse({
    schemaVersion: 1,
    brandName: recovery.shop.brand?.brandName ?? null,
    locale,
    disposition,
    storeUrl: recommendationContext.storeUrl,
    products: renderedProducts,
    recommendationPairs: retained.map(({ product }) => ({ productId: product.productId, variantId: product.variantId })),
    optionFacts: [],
    productFacts: [],
    includeNoVerifiedOffer,
    requiresShipping: shippingPresentation?.requiresShipping ?? null,
    policyUrl: shippingPresentation?.policyUrl ?? null,
  });
  return {
    presentation,
    usedCalls: calls.used,
    shippingVerified: Boolean(shippingPresentation),
    imageProducts: retained.map(({ product }) => product),
    pairs: retained.map(({ proposal }) => ({
      productId: proposal.productId,
      variantId: proposal.variantId,
    })),
    cheaperAlternativesUnverified:
      cheaperAlternatives && renderedProducts.length === 0,
  };
}
