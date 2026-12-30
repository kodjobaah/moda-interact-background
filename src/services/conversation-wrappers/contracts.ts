import type { BrandMediaPolicyRef } from "../conversation-brand-media.js";
import type { RecoveryShopHeaderReceipt } from "./recovery-shop-header.js";
export type { RecoveryShopHeaderReceipt };
/** ARCH-047-BG005: Background-only runtime seam. No Admin AST imports. */
import type {
  ConversationMediaDeliveryPlan,
  ConversationVerifiedProducts,
  FindRecoveryReplyBasketPhoto,
  RecoveryReplyBasketPhotoInput,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import type { CommerceConversationProductContext, CommerceFinalResponse } from "@modainteract/moda-interact-shared/commerce";
import type {
  CommerceVerifiedPresentation,
  WrapperSource,
  WrapperAudience,
  WrapperVariable,
  PreparedToken,
  PreparedWrapper,
  VerifiedWrapperContext as SharedVerifiedWrapperContext,
  WrapperDefinition,
  WrapperSlot,
  WrapperRefusal,
} from "@modainteract/moda-interact-shared/commerce/presentation";
export type {
  WrapperSource,
  WrapperAudience,
  WrapperVariable,
  PreparedToken,
  PreparedWrapper,
  WrapperDefinition,
  WrapperSlot,
  WrapperRefusal,
};
export type VerifiedWrapperContext = SharedVerifiedWrapperContext &
  Readonly<{
    recoveryShopHeader?: RecoveryShopHeaderReceipt;
    recoveryBasket?: RecoveryReplyBasketPhotoInput;
    customerOutreachLanguage?: {
      languageTag: string;
      languageSource: "SHOPIFY" | "CUSTOMER_EXPLICIT";
    };
  }>;
export type CommercePresentationInput = Readonly<{
  envelope: CommerceFinalResponse;
  verified: CommerceVerifiedPresentation;
  /** Background's language decision for the generated recovery reply. */
  resolvedReplyLanguageTag?: string;
  verifiedProducts?: ConversationVerifiedProducts;
  deadlineAt?: number;
  signal?: AbortSignal;
  findBasketPhoto?: FindRecoveryReplyBasketPhoto;
  priorProductContext?: CommerceConversationProductContext;
  productPairs?: readonly { productId: string; variantId: string | null }[];
}>;

export type WrapperReadPort = Readonly<{
  loadContext(
    conversationId: string,
    includeResumedWooCheckout?: boolean,
  ): Promise<VerifiedWrapperContext | "TENANT_MISMATCH" | null>;
  loadSlots(): Promise<readonly WrapperSlot[]>;
}>;

export type WrappedResult = Readonly<{
  kind: "rendered";
  body: string;
  wrapperDefinitionId: string;
  localeId: string;
  audience: WrapperAudience;
  slotEditVersion: number;
  languageTag: string;
  contentHash: string;
  messageIdentity: string;
  source: WrapperSource;
  /** Deterministic identity for caller-owned replay persistence; not a send admission. */
  applicationKey: string;
  responseDigest: string;
  replayed: boolean;
  compositeReceipt?: import("../recovery-multipart/composite.js").CompositeReceipt;
  commonLayout?: import("../recovery-multipart/common-layout.js").CommonLayoutReceipt;
  multipartPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").RecoveryCompositeMultipartDeliveryPlanV2;
  /** Trusted runtime augmentation, bound into application provenance. */
  recoveryCheckoutUrl?: string;
  recoveryShopHeader?: RecoveryShopHeaderReceipt;
  brandMediaPolicy?: BrandMediaPolicyRef;
  deliveryPlan?: ConversationMediaDeliveryPlan;
  basketPhoto?: ConversationVerifiedProducts;
  presentedPairs?: readonly { productId: string; variantId: string | null }[];
}>;

export type WrapperRenderResult =
  | WrappedResult
  | Readonly<{
      kind: "no-wrapper";
      body: string;
      reason: "NOT_CONFIGURED";
      recoveryCheckoutUrl?: string;
      recoveryShopHeader?: RecoveryShopHeaderReceipt;
      brandMediaPolicy?: BrandMediaPolicyRef;
      deliveryPlan?: ConversationMediaDeliveryPlan;
      presentedPairs?: readonly {
        productId: string;
        variantId: string | null;
      }[];
    }>
  | Readonly<{ kind: "unavailable" | "rejected"; reason: WrapperRefusal }>;

export type RenderConversationResponseInput = Readonly<{
  conversationId: string;
  source: WrapperSource;
  messageIdentity: string;
  responseBody: string;
  hostComposedReplyCandidates?: readonly string[];
  commercePresentation?: CommercePresentationInput;
  basketProduct?: ConversationVerifiedProducts;
  findBasketPhoto?: FindRecoveryReplyBasketPhoto;
  languageTag?: string | null;
  /** Trusted turn recipient used only for the AI recovery locale fallback. */
  recoveryLanguageFallbackRecipient?: string;
  /** Previously prepared outcome owned by the outbound caller for the same message. */
  previousApplication?: WrappedResult;
  /** Server-owned HUMAN freezer capability; never model/client supplied. */
  allowBrandImage?: boolean;
  mediaDeadlineAt?: number;
  mediaSignal?: AbortSignal;
}>;
