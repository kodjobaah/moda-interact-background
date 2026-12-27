import {
  canonicalJson,
  CommerceToolOutputs,
  isCommerceShippingObservationForSelection,
  productBelongsToDomain,
} from "@modainteract/moda-interact-shared/commerce";
import type prisma from "../../lib/db.js";
import { hostDiagnostic } from "../host-diagnostics.js";
import { CommerceHostError, type CommerceMcpClient } from "../mcp-client.js";
import type { createRecoveryTools } from "../recovery-tools.js";
import {
  refreshRecommendationPolicy,
  type RecommendationContext,
} from "./context.js";
import type { TurnRecommendationObservations } from "./observations.js";
import type {
  VerifiedCatalogueProduct,
  VerifiedDiscountDetails,
  VerifiedDiscountOptions,
} from "./offer-terms.js";
import { selectShippingPresentation } from "./shipping.js";

export type RecoveryVerificationContext = Pick<
  ReturnType<typeof createRecoveryTools>,
  "available" | "descriptors" | "toolNotGranted"
> & {
  recovery: {
    id: string;
    lineItems?: unknown;
    updatedAt?: Date;
    outreachAttempts?: Parameters<typeof import("../recovery-reply-offers.js").confirmedRecoveryReplyOffers>[0];
    shop: { domain: string; brand?: { brandName: string | null } | null };
  };
  recommendationContext: RecommendationContext;
  recommendationObservations: TurnRecommendationObservations;
  assertCurrent: () => Promise<unknown>;
  client: CommerceMcpClient;
  signal: AbortSignal;
  db: typeof prisma;
  observeMcp: <T>(action: () => Promise<T>) => Promise<T>;
  retain: (failure: CommerceHostError) => CommerceHostError;
};

type VerificationCallBudget = { used: number; limit?: number };

export function createRecoveryProductRefresh(
  {
    assertCurrent,
    available,
    toolNotGranted,
    observeMcp,
    client,
    signal,
    recommendationObservations,
    descriptors,
    recovery,
  }: RecoveryVerificationContext,
  initialProductObservations: ReturnType<TurnRecommendationObservations["all"]>,
  calls: VerificationCallBudget,
  verifiedFactProducts: readonly VerifiedCatalogueProduct[] = [],
) {
  const refreshedProducts = new Map<string, VerifiedCatalogueProduct | null>();
  const productKey = (productId: string | null, variantId: string | null) =>
    canonicalJson({ productId, variantId });
  const factProducts = new Map(verifiedFactProducts.map((product) => [
    productKey(product.productId, product.variantId), product,
  ]));
  const refreshProduct = async (
    productId: string,
    variantId: string | null,
    requireInitialObservation: boolean,
  ): Promise<VerifiedCatalogueProduct | null> => {
    const key = productKey(productId, variantId);
    if (
      requireInitialObservation &&
      !initialProductObservations.some((observation) => {
        if (
          observation.arguments.productId === productId &&
          observation.arguments.variantId === variantId
        )
          return true;
        const output = observation.output as {
          products?: VerifiedCatalogueProduct[];
          product?: VerifiedCatalogueProduct | null;
        };
        return (
          (output.product?.productId === productId &&
            output.product.variantId === variantId) ||
          output.products?.some(
            (item) =>
              item.productId === productId && item.variantId === variantId,
          ) === true
        );
      })
    )
      return null;
    await assertCurrent();
    if (refreshedProducts.has(key)) return refreshedProducts.get(key) ?? null;
    const verifiedFact = factProducts.get(key);
    if (verifiedFact) {
      const safe = verifiedFact.available === true &&
        productBelongsToDomain(verifiedFact, recovery.shop.domain) &&
        !/[\u0000-\u001f\u007f]/.test(verifiedFact.title)
        ? verifiedFact : null;
      refreshedProducts.set(key, safe);
      return safe;
    }
    const invocation = (await available()).get("commerce_get_product");
    if (!invocation) throw toolNotGranted();
    if (calls.used >= (calls.limit ?? 10)) return null;
    calls.used += 1;
    const args = { productId, variantId };
    const fresh = await observeMcp(() => client.call(invocation, args, signal));
    await assertCurrent();
    if (fresh.status !== "OK")
      throw new CommerceHostError(
        fresh.code,
        fresh.retryable,
        hostDiagnostic("host.runner_result", "HOST_RUNNER_FAILURE"),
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
    if (
      parsed.data.product &&
      (parsed.data.product.productId !== productId ||
        parsed.data.product.variantId !== variantId)
    )
      throw new CommerceHostError(
        "INCOMPATIBLE_VERSION",
        false,
        hostDiagnostic("mcp.tool_result", "MCP_TOOL_RESULT_SCHEMA_INVALID"),
      );
    recommendationObservations.record({
      toolName: "commerce_get_product",
      descriptorIdentity: canonicalJson(
        descriptors.find(
          (descriptor) => descriptor.name === "commerce_get_product",
        ),
      ),
      arguments: args,
      output: parsed.data,
    });
    const product = parsed.data.product;
    const safe =
      product?.available === true &&
      productBelongsToDomain(product, recovery.shop.domain) &&
      // Product titles are untrusted catalogue text; control characters are not rendered.
      // eslint-disable-next-line no-control-regex
      !/[\u0000-\u001f\u007f]/.test(product.title)
        ? product
        : null;
    refreshedProducts.set(key, safe);
    return safe;
  };
  return {
    refreshProduct,
    getRefreshedProduct: (productId: string, variantId: string | null) =>
      refreshedProducts.get(productKey(productId, variantId)) ?? null,
  };
}

export async function refreshRecoveryDiscountDetails(
  {
    available,
    toolNotGranted,
    recommendationContext,
    db,
    signal,
    assertCurrent,
    retain,
    observeMcp,
    client,
    recommendationObservations,
    descriptors,
  }: RecoveryVerificationContext,
  plannedOfferIds: readonly string[],
  optionsById: ReadonlyMap<string, VerifiedDiscountOptions["offers"][number]>,
  calls: VerificationCallBudget,
) {
  const refreshedDetails = new Map<
    string,
    VerifiedDiscountDetails["details"]
  >();
  for (const offerId of plannedOfferIds) {
    if (!optionsById.has(offerId)) continue;
    const invocation = (await available()).get("commerce_get_discount_details");
    if (!invocation) throw toolNotGranted();
    await refreshRecommendationPolicy({
      context: recommendationContext,
      db,
      signal,
      assertCurrent,
    });
    if (
      recommendationContext.policy.mode === "FIXED" &&
      !recommendationContext.policy.authorisedDiscountIds.includes(offerId)
    )
      throw retain(
        new CommerceHostError(
          "DENIED",
          false,
          hostDiagnostic("host.authorization", "HOST_TOOL_NOT_GRANTED"),
        ),
      );
    if (calls.used >= (calls.limit ?? 10)) continue;
    calls.used += 1;
    const refreshed = await observeMcp(() =>
      client.call(invocation, { offerId }, signal),
    );
    await refreshRecommendationPolicy({
      context: recommendationContext,
      db,
      signal,
      assertCurrent,
    });
    if (refreshed.status !== "OK")
      throw new CommerceHostError(
        refreshed.code,
        refreshed.retryable,
        hostDiagnostic("host.runner_result", "HOST_RUNNER_FAILURE"),
      );
    const output = CommerceToolOutputs.commerce_get_discount_details.safeParse(
      refreshed.data,
    );
    if (!output.success)
      throw new CommerceHostError(
        "INCOMPATIBLE_VERSION",
        false,
        hostDiagnostic("mcp.tool_result", "MCP_TOOL_RESULT_SCHEMA_INVALID"),
        output.error,
      );
    if ("outcome" in output.data) {
      if (output.data.reasonCode !== "TEMPORARY_UNAVAILABLE")
        throw new CommerceHostError(
          "INCOMPATIBLE_VERSION",
          false,
          hostDiagnostic("mcp.tool_result", "MCP_TOOL_RESULT_SCHEMA_INVALID"),
        );
    } else if (
      output.data.details &&
      output.data.details.offer.offerId !== offerId
    ) {
      throw new CommerceHostError(
        "INCOMPATIBLE_VERSION",
        false,
        hostDiagnostic("mcp.tool_result", "MCP_TOOL_RESULT_SCHEMA_INVALID"),
      );
    }
    recommendationObservations.record({
      toolName: "commerce_get_discount_details",
      descriptorIdentity: canonicalJson(
        descriptors.find(
          (descriptor) => descriptor.name === "commerce_get_discount_details",
        ),
      ),
      arguments: { offerId },
      output: output.data,
    });
    refreshedDetails.set(
      offerId,
      "outcome" in output.data ? null : output.data.details,
    );
  }
  return refreshedDetails;
}

type ShippingIdentity = { productId: string | null; variantId: string | null };

export async function refreshRecoveryShipping(
  {
    recommendationObservations,
    recommendationContext,
    available,
    assertCurrent,
    observeMcp,
    client,
    signal,
    descriptors,
  }: RecoveryVerificationContext,
  shippingSelection: ShippingIdentity | null | undefined,
  shippingArgs: ShippingIdentity | null,
  shippingPlanned: boolean,
  calls: VerificationCallBudget,
) {
  let shippingPresentation:
    ReturnType<typeof selectShippingPresentation> | undefined;
  if (shippingSelection && shippingArgs) {
    const args = shippingArgs;
    const observed = recommendationObservations.latest(
      "commerce_get_shipping_information",
      args,
    );
    const shippingInvocation =
      shippingPlanned &&
      observed &&
      isCommerceShippingObservationForSelection({
        selection: shippingSelection,
        observation: observed.output,
        provider: recommendationContext.provider,
      }) &&
      calls.used < (calls.limit ?? 10) &&
      (await available()).get("commerce_get_shipping_information");
    if (shippingInvocation) {
      await assertCurrent();
      calls.used += 1;
      const refreshed = await observeMcp(() =>
        client.call(shippingInvocation, args, signal),
      );
      await assertCurrent();
      if (refreshed.status !== "OK")
        throw new CommerceHostError(
          refreshed.code,
          refreshed.retryable,
          hostDiagnostic("host.runner_result", "HOST_RUNNER_FAILURE"),
        );
      const output =
        CommerceToolOutputs.commerce_get_shipping_information.safeParse(
          refreshed.data,
        );
      if (!output.success)
        throw new CommerceHostError(
          "INCOMPATIBLE_VERSION",
          false,
          hostDiagnostic("mcp.tool_result", "MCP_TOOL_RESULT_SCHEMA_INVALID"),
          output.error,
        );
      recommendationObservations.record({
        toolName: "commerce_get_shipping_information",
        descriptorIdentity: canonicalJson(
          descriptors.find(
            (descriptor) =>
              descriptor.name === "commerce_get_shipping_information",
          ),
        ),
        arguments: args,
        output: output.data,
      });
      if (
        "product" in output.data &&
        isCommerceShippingObservationForSelection({
          selection: shippingSelection,
          observation: output.data,
          provider: recommendationContext.provider,
        })
      )
        shippingPresentation = selectShippingPresentation({
          selection: shippingSelection,
          observation: observed.output as ReturnType<
            typeof CommerceToolOutputs.commerce_get_shipping_information.parse
          >,
          refreshed: output.data as ReturnType<
            typeof CommerceToolOutputs.commerce_get_shipping_information.parse
          >,
        });
    }
  }
  return shippingPresentation;
}
