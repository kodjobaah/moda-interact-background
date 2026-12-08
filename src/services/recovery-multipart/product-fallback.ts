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
  const { body, footer } = common.boundaries;
  const answer = body + footer;
  const captionLimit = 1024;
  let caption = answer;
  let continuation = "";
  if (Array.from(answer).length > captionLimit) {
    // Split the authored answer at whitespace, leaving the complete footer on
    // the last message and keeping each URL intact.
    const prefix = Array.from(body).slice(0, captionLimit).join("");
    const split = prefix.search(/\s+\S*$/u);
    if (split <= 0 || !body.slice(0, split).trim()) return null;
    caption = body.slice(0, split);
    continuation = body.slice(split) + footer;
  }
  return buildRecoveryMultipartDeliveryPlan({
    checkoutUrl: common.variables["checkout.url"],
    checkoutFooter: "FINAL_PART",
    parts: [
      {
        role: "HEADER",
        plan: {
          schemaVersion: 1,
          kind: "TEXT",
          body: common.variables["shop.name"],
        },
      },
      {
        role: "PRODUCT",
        plan: { ...productPlan, body: caption },
      },
      ...(continuation
        ? [
            {
              role: "ANSWER" as const,
              plan: {
                schemaVersion: 1 as const,
                kind: "TEXT" as const,
                body: continuation,
              },
            },
          ]
        : []),
    ],
  });
}
