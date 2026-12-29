import { MIN_RECOVERY_REPLY_DELIVERY_PARTS } from "@modainteract/moda-interact-shared/commerce";
import {
  buildCompactRecoveryReplyDeliveryPlan,
  buildRecoveryMultipartDeliveryPlan,
  recoveryReplyBodyParts,
  type RecoveryCompositeMultipartDeliveryPlanV2,
  type FindRecoveryReplyBasketPhoto,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import {
  resolveConversationLogo,
  type BrandMediaPolicyRef,
  type ConversationLogoResolver,
} from "../conversation-brand-media.js";
import { prepareConversationDelivery } from "../conversation-product-media.js";
import type { RenderConversationResponseInput } from "../conversation-wrappers/contracts.js";
import { prepareReplyProductMedia } from "./reply-product-media.js";
import type { CommonLayoutReceipt } from "./common-layout.js";
import {
  prepareCompositeReply,
  type CompositeDependencies,
  type CompositeReceipt,
} from "./composite.js";

type ProductMediaInput = Parameters<typeof prepareConversationDelivery>[0];

type ReplyDeliveryInput = Pick<
  RenderConversationResponseInput,
  "source" | "conversationId" | "messageIdentity"
> & {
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
  compositeReceipt?: CompositeReceipt;
  brandMediaPolicy?: BrandMediaPolicyRef;
  basketPhoto?: NonNullable<ProductMediaInput["verifiedProducts"]> | undefined;
};

export async function prepareRecoveryReplyDelivery(
  input: ReplyDeliveryInput,
  deps: ReplyDeliveryDependencies,
): Promise<PreparedReplyDelivery> {
  const {
    common,
    maxDeliveryParts,
    source,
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
    (verifiedProducts || findBasketPhoto) &&
    (source === "AI" || maxDeliveryParts > MIN_RECOVERY_REPLY_DELIVERY_PARTS)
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
          ...(source === "AI" && (displayedPairs.length || findBasketPhoto) && !signal?.aborted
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

  if (source === "AI") {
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

  const bodyParts = recoveryReplyBodyParts(
    boundaries,
    row?.plan,
    maxDeliveryParts,
  );
  const includeHeader =
    maxDeliveryParts >= 3 ||
    (maxDeliveryParts === 2 && row?.plan.kind !== "IMAGE");
  if (includeHeader) {
    const prepared = await prepareCompositeReply(
      {
        common,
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
    );
    if (prepared) {
      return {
        multipartPlan: prepared.plan,
        compositeReceipt: prepared.receipt,
        brandMediaPolicy: prepared.policy,
      };
    }
  }

  return {
    multipartPlan: buildRecoveryMultipartDeliveryPlan({
      parts: includeHeader
        ? [
            {
              role: "HEADER",
              plan: { schemaVersion: 1, kind: "TEXT", body: boundaries.header },
            },
            ...bodyParts,
          ]
        : bodyParts,
      checkoutUrl,
      checkoutFooter: "FINAL_PART",
    }),
  };
}
