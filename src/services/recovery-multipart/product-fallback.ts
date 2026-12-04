import {
  buildRecoveryMultipartDeliveryPlan,
  chooseConversationProductImageSource,
  type ConversationDeliveryPlan,
  type ConversationVerifiedProducts,
  type RecoveryMultipartDeliveryPlan,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import type { CommonLayoutReceipt } from "./common-layout.js";

/** Preserve the verified product as a separate media part, never as the
 * merchant header. The existing multipart reader validates the exact same
 * decomposition and selected product identity before dispatch. */
export function buildVerifiedProductFallback(input: {
  common: CommonLayoutReceipt;
  productPlan: ConversationDeliveryPlan;
  presentedPairs: { productId: string; variantId: string | null }[];
  verifiedProducts: ConversationVerifiedProducts | undefined;
}): RecoveryMultipartDeliveryPlan | null {
  const { common, productPlan, verifiedProducts, presentedPairs } = input;
  const first = presentedPairs[0];
  if (
    !first ||
    !verifiedProducts ||
    productPlan.kind !== "IMAGE" ||
    productPlan.image.shopId !== common.shopId ||
    productPlan.image.productId !== first.productId ||
    productPlan.image.variantId !== first.variantId ||
    chooseConversationProductImageSource({
      shopId: common.shopId,
      platform: verifiedProducts.platform,
      displayedPairs: presentedPairs,
      verifiedProducts,
    }).kind !== "SOURCE"
  )
    return null;
  const { header, body, footer } = common.boundaries;
  const answer = body + footer;
  const captionFits = Array.from(answer).length <= 1024;
  return buildRecoveryMultipartDeliveryPlan({
    checkoutUrl: common.variables["checkout.url"],
    parts: [
      {
        role: "HEADER",
        plan: { schemaVersion: 1, kind: "TEXT", body: header + footer },
      },
      {
        role: "PRODUCT",
        plan: { ...productPlan, body: captionFits ? answer : footer },
      },
      ...(captionFits
        ? []
        : [
            {
              role: "ANSWER" as const,
              plan: {
                schemaVersion: 1 as const,
                kind: "TEXT" as const,
                body: answer,
              },
            },
          ]),
    ],
  });
}
