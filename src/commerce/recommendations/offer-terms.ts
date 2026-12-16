import { CommerceToolOutputs } from "@modainteract/moda-interact-shared/commerce";
import type { RecommendationContext } from "./context.js";
import type { RecommendationSelection } from "./disposition.js";
import type { RenderRecommendationProduct } from "./render.js";
import {
  decimalToMinorUnits,
  isValidDecimal,
  minorUnitsToDecimal,
  sumPurchaseSubtotal,
} from "./money.js";
import {
  evaluatePurchaseDiscount,
  type DiscountEvaluationPurchase,
  type ObservedDiscount,
} from "./eligibility.js";
import { selectCompatibleOffers } from "./combinations.js";

export type VerifiedCatalogueProduct = NonNullable<
  ReturnType<typeof CommerceToolOutputs.commerce_get_product.parse>["product"]
>;
export type VerifiedDiscountOptions = Extract<
  ReturnType<typeof CommerceToolOutputs.commerce_get_discount_options.parse>,
  { mode: string }
>;
export type VerifiedDiscountDetails = Extract<
  ReturnType<typeof CommerceToolOutputs.commerce_get_discount_details.parse>,
  { details: unknown }
>;

function isPermittedNativeSale(
  product: VerifiedCatalogueProduct,
  policy: {
    mode: "NONE" | "FIXED" | "AI_BEST_APPLICABLE";
    authorisedDiscountIds: readonly string[];
  },
): boolean {
  if (
    policy.mode === "NONE" ||
    (policy.mode === "FIXED" && policy.authorisedDiscountIds.length === 0) ||
    !product.currency ||
    !product.unitPrice ||
    !product.saleEvidence?.regularPrice ||
    !product.saleEvidence.salePrice ||
    product.saleEvidence.salePrice !== product.unitPrice
  )
    return false;
  const regular = decimalToMinorUnits(
    product.saleEvidence.regularPrice,
    product.currency,
  );
  const sale = decimalToMinorUnits(
    product.saleEvidence.salePrice,
    product.currency,
  );
  const current = decimalToMinorUnits(product.unitPrice, product.currency);
  return (
    regular !== null &&
    sale !== null &&
    current !== null &&
    regular > sale &&
    sale === current
  );
}

export type RetainedRecommendation = {
  proposal: NonNullable<
    RecommendationSelection["productRecommendations"]
  >[number];
  product: VerifiedCatalogueProduct;
  renderFacts: RenderRecommendationProduct;
};

export function applyVerifiedOfferTerms({
  retained,
  recommendationContext,
  currentBasket,
  optionsById,
  refreshedDetails,
  getRefreshedProduct,
}: {
  retained: RetainedRecommendation[];
  recommendationContext: RecommendationContext;
  currentBasket: RecommendationContext["basket"];
  optionsById: ReadonlyMap<string, VerifiedDiscountOptions["offers"][number]>;
  refreshedDetails: ReadonlyMap<string, VerifiedDiscountDetails["details"]>;
  getRefreshedProduct(
    productId: string,
    variantId: string | null,
  ): VerifiedCatalogueProduct | null;
}) {
  for (const item of retained) {
    const proposal = item.proposal;
    const productCurrency = item.product.currency;
    const isSale = (product: VerifiedCatalogueProduct | null): boolean => {
      if (
        !product ||
        !product.currency ||
        product.currency !== productCurrency ||
        !product.unitPrice ||
        !product.saleEvidence?.regularPrice ||
        !product.saleEvidence.salePrice ||
        product.saleEvidence.salePrice !== product.unitPrice
      )
        return false;
      const regular = decimalToMinorUnits(
        product.saleEvidence.regularPrice,
        product.currency,
      );
      const sale = decimalToMinorUnits(
        product.saleEvidence.salePrice,
        product.currency,
      );
      return regular !== null && sale !== null && regular > sale;
    };
    type PurchaseLine = {
      lineKey: string;
      productId: string | null;
      variantId: string | null;
      quantity: number | null;
      categoryIds: readonly string[] | null;
      collectionIds: readonly string[] | null;
      isSaleItem: boolean | null;
      product: VerifiedCatalogueProduct | null;
    };
    const productLine: PurchaseLine = {
      lineKey: `proposal-${proposal.productId}`,
      productId: item.product.productId,
      variantId: item.product.variantId,
      quantity: proposal.quantity,
      categoryIds: item.product.categoryIds ?? null,
      collectionIds:
        recommendationContext.provider === "SHOPIFY" &&
        (item.product.collectionIds?.length ?? 0) >= 20
          ? null
          : (item.product.collectionIds ?? null),
      isSaleItem: isSale(item.product) ? true : null,
      product: item.product,
    };
    const purchaseLines: PurchaseLine[] =
      proposal.scope === "PRODUCT_ONLY"
        ? [productLine]
        : (currentBasket?.lines ?? [])
            .filter(
              (line) =>
                proposal.scope !== "REPLACE_BASKET_LINE" ||
                line.lineKey !== proposal.basketLineId,
            )
            .map((line) => {
              const product = line.productId
                ? getRefreshedProduct(line.productId, line.variantId)
                : null;
              return {
                lineKey: line.lineKey,
                productId: product?.productId ?? null,
                variantId: product?.variantId ?? null,
                quantity: line.quantity,
                categoryIds: product?.categoryIds ?? null,
                collectionIds:
                  recommendationContext.provider === "SHOPIFY" &&
                  (product?.collectionIds?.length ?? 0) >= 20
                    ? null
                    : (product?.collectionIds ?? null),
                isSaleItem: isSale(product) ? true : null,
                product,
              };
            });
    if (proposal.scope !== "PRODUCT_ONLY") purchaseLines.push(productLine);
    const lineProducts = purchaseLines.map((line) => line.product);
    const allPriced =
      lineProducts.every(
        (product) =>
          product &&
          product.unitPrice &&
          product.currency &&
          product.currency === productCurrency,
      ) &&
      (proposal.scope === "PRODUCT_ONLY" ||
        currentBasket?.currency === productCurrency) &&
      purchaseLines.every(
        (line) => Number.isSafeInteger(line.quantity) && line.quantity !== null,
      );
    const subtotalMinor =
      allPriced && productCurrency
        ? sumPurchaseSubtotal(
            purchaseLines.map((line, index) => ({
              amountDecimal: lineProducts[index]!.unitPrice!,
              quantity: line.quantity!,
            })),
            productCurrency,
          )
        : null;
    const subtotal =
      allPriced && productCurrency && subtotalMinor !== null
        ? minorUnitsToDecimal(subtotalMinor, productCurrency)
        : null;
    const purchase: DiscountEvaluationPurchase = {
      provider: recommendationContext.provider,
      mode: recommendationContext.policy.mode,
      authorisedDiscountIds: recommendationContext.policy.authorisedDiscountIds,
      currency: allPriced ? productCurrency : null,
      lines: purchaseLines.map(({ product: _product, ...line }) => line),
      currentMerchandiseSubtotal:
        subtotal !== null && productCurrency
          ? { amountDecimal: subtotal, currency: productCurrency }
          : null,
    };
    const candidateDiscounts: ObservedDiscount[] = [];
    for (const offerId of proposal.offerIds) {
      const offer = optionsById.get(offerId);
      const discountDetails = refreshedDetails.get(offerId) ?? null;
      if (!offer || !discountDetails) continue;
      const eligibility = evaluatePurchaseDiscount({
        purchase,
        offerFromOptions: offer,
        details: discountDetails,
        evaluatedAt: new Date(),
      });
      candidateDiscounts.push({
        offer,
        details: discountDetails,
        eligibility,
      });
    }
    const combination =
      proposal.promotionKind === "DISCOUNT" && candidateDiscounts.length
        ? selectCompatibleOffers({
            candidates: candidateDiscounts,
            proposedOfferIds: proposal.offerIds,
          })
        : null;
    const terms: NonNullable<
      RenderRecommendationProduct["offerTerms"]
    >[number][] = [];
    if (combination?.verdict === "SUPPORTED")
      for (const id of combination.offerIds) {
        const candidate = candidateDiscounts.find(
          (discount) => discount.offer.offerId === id,
        );
        if (!candidate) continue;
        const facts = candidate.details.facts;
        const code =
          candidate.offer.method === "CODE" ? candidate.offer.code : null;
        if (
          candidate.offer.method === "CODE" &&
          (!code || !code.trim() || /[\r\n]/.test(code))
        )
          continue;
        if (
          facts.discountKind === "PERCENTAGE" &&
          facts.discountValue &&
          isValidDecimal(facts.discountValue)
        ) {
          const value = Number(facts.discountValue);
          if (Number.isFinite(value) && value > 0 && value <= 100)
            terms.push({
              kind: "percent",
              value: facts.discountValue,
              code,
              automatic: candidate.offer.method === "AUTOMATIC",
            });
          continue;
        }
        if (
          facts.discountKind === "FIXED_AMOUNT" &&
          facts.discountValue &&
          facts.discountCurrency &&
          isValidDecimal(facts.discountValue) &&
          decimalToMinorUnits(facts.discountValue, facts.discountCurrency) !==
            null &&
          decimalToMinorUnits(facts.discountValue, facts.discountCurrency)! > 0n
        )
          terms.push({
            kind: "amount",
            value: facts.discountValue,
            currency: facts.discountCurrency,
            code,
            automatic: candidate.offer.method === "AUTOMATIC",
          });
        if (facts.discountKind === "FREE_SHIPPING")
          terms.push({
            kind: "free-shipping",
            code,
            automatic: candidate.offer.method === "AUTOMATIC",
          });
      }
    if (terms.length > 0)
      item.renderFacts = { ...item.renderFacts, offerTerms: terms };
    if (
      isPermittedNativeSale(item.product, recommendationContext.policy) &&
      proposal.promotionKind === "NATIVE_SALE"
    )
      item.renderFacts = {
        ...item.renderFacts,
        regularPrice: item.product.saleEvidence!.regularPrice!,
      };
  }
}
