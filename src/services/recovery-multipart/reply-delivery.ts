import {
  buildCompactRecoveryReplyDeliveryPlan,
  type RecoveryCompositeMultipartDeliveryPlanV2,
  type FindRecoveryReplyBasketPhoto,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import {
  resolveConversationLogo,
  type ConversationLogoResolver,
} from "../conversation-brand-media.js";
import { prepareConversationDelivery } from "../conversation-product-media.js";
import { prepareReplyProductMedia } from "./reply-product-media.js";
import type { CommonLayoutReceipt } from "./common-layout.js";
import type { CompositeDependencies } from "./composite.js";

type ProductMediaInput = Parameters<typeof prepareConversationDelivery>[0];

type ReplyDeliveryInput = {
  common: CommonLayoutReceipt;
  maxDeliveryParts: number;
  deadlineAt: number;
  signal: AbortSignal | undefined;
  displayedPairs: ProductMediaInput["displayedPairs"];
  verifiedProducts: ProductMediaInput["verifiedProducts"] | undefined;
  findBasketPhoto?: FindRecoveryReplyBasketPhoto | undefined;
};

export type ReplyDeliveryDependencies = {
  logoResolver?: ConversationLogoResolver;
  logger?: StructuredLogger;
  mediaDependencies?: Parameters<typeof prepareConversationDelivery>[1];
  compositeDependencies?: CompositeDependencies;
};

type PreparedReplyDelivery = {
  multipartPlan: RecoveryCompositeMultipartDeliveryPlanV2;
  basketPhoto?: NonNullable<ProductMediaInput["verifiedProducts"]> | undefined;
};

export async function prepareRecoveryReplyDelivery(
  input: ReplyDeliveryInput,
  deps: ReplyDeliveryDependencies,
): Promise<PreparedReplyDelivery> {
  const {
    common,
    maxDeliveryParts,
    deadlineAt,
    signal,
    displayedPairs,
    verifiedProducts,
    findBasketPhoto,
  } = input;
  const { shopId, variables, boundaries, commonRef } = common;
  const shopName = variables["shop.name"];
  const checkoutUrl = variables["checkout.url"];
  const prepareMedia =
    deps.compositeDependencies?.product ??
    ((mediaInput) =>
      prepareConversationDelivery(mediaInput, deps.mediaDependencies));
  const { row, basketPhoto } =
    verifiedProducts || findBasketPhoto
      ? await prepareReplyProductMedia({
          body: shopName,
          binding: {
            variable: "response.productImage",
            placement: "BEFORE_BODY",
            optional: true,
          },
          shopId,
          displayedPairs,
          verifiedProducts,
          deadlineAt,
          signal,
          productRow: true,
          ...((displayedPairs.length || findBasketPhoto) && !signal?.aborted
            ? {
                branding: {
                  shopName,
                  logo:
                    (
                      await (deps.logoResolver ?? resolveConversationLogo)(
                        shopId,
                      ).catch(() => null)
                    )?.image ?? null,
                },
              }
            : {}),
        }, prepareMedia, findBasketPhoto)
      : {};

  return {
    ...(basketPhoto ? { basketPhoto } : {}),
    multipartPlan: buildCompactRecoveryReplyDeliveryPlan({
      answer: boundaries.body,
      shopName,
      shopUrl: variables["shop.websiteUrl"],
      checkoutUrl,
      locale: commonRef.languageTag,
      image: row?.plan.kind === "IMAGE" ? row.plan.image : undefined,
      maxDeliveryParts,
    }),
  };
}
