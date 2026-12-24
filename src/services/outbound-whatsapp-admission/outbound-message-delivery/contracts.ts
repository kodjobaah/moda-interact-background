import type { ConversationTurnLease } from "../../conversation-turn-lease.js";
import type {
  WhatsAppSenderIdentity,
  SendTemplateInput,
} from "../../../integration/whatsapp/types.js";
import type { RecoveryLayoutReceipt } from "../../recovery-multipart/common-layout.js";
import type { ConversationMediaDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import type { ConversationDeliveryReceipt } from "../../conversation-delivery-plan.js";
import type { CommerceConversationProductContext } from "@modainteract/moda-interact-shared/commerce";
import type { PrismaClient } from "@prisma/client";
import type { prepareAutomatedTemplateInput } from "../../conversation-moderation/automated-template-input.js";
import type {
  InitialOutreachAdmissionScope,
  OutboundAdmissionResult,
} from "../outbound-whatsapp-admission.types.js";
import type { DispatchInput } from "../../recovery-conversation/outbound-send-fence.service.js";
import type { WooInitialFinalPermitInput } from "../../woocommerce-recovery/woo-initial-send-fence.service.js";

export const TERMINAL_MESSAGE =
  "I am unable to continue this conversation right now. Please try again later.";

export class OutboundPreparationRetryError extends Error {
  constructor(
    readonly assessmentId: string,
    readonly retryAt: Date,
  ) {
    super("Initial template moderation requires retry");
    this.name = "OutboundPreparationRetryError";
  }
}

export type DeliveryDatabase = Pick<
  PrismaClient,
  | "$transaction"
  | "$queryRawUnsafe"
  | "conversation"
  | "conversationMessage"
  | "usageEvent"
>;

export type AdmittedOutbound = Extract<
  OutboundAdmissionResult,
  { kind: "admitted" }
>;

export type PreparedTemplateInput = Omit<SendTemplateInput, "to"> & {
  to: string;
  expectedControlRevision?: number;
  initialOutreach?: InitialOutreachAdmissionScope;
  /** Original scheduled sequence-two prepared message only. */
  scheduledFollowUp?: {
    attemptId: string;
    recoveryId: string;
    sourceKey: string;
  };
  recoveryCreditSourceKey?: string;
};

export type PreparedTextInput = AdmittedOutbound & {
  to: string;
  text: string;
  previewUrl?: boolean;
  replyToProviderMessageId?: string;
  prepareRecoveryFooter?: true;
  recoveryShopHeader?: RecoveryLayoutReceipt;
  expectedControlRevision?: number;
  expectedInboundVersion?: number;
  turnLease?: ConversationTurnLease;
  productContextUpdate?: CommerceConversationProductContext;
  agentTextReplay?: import("../../conversation-delivery-plan.js").AgentTextReplayIdentity;
};

export type PreparedConversationInput = PreparedTextInput & {
  compositeReceipt?: import("../../recovery-multipart/composite.js").CompositeReceipt;
  commonLayout?: import("../../recovery-multipart/common-layout.js").CommonLayoutReceipt;
  multipartPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").RecoveryCompositeMultipartDeliveryPlanV2;
  brandMediaPolicy?: import("../../conversation-brand-media.js").BrandMediaPolicyRef;
  deliveryPlan?: ConversationMediaDeliveryPlan;
  presentationReceipt?: ConversationDeliveryReceipt;
};

export type WooInitialScope = Omit<
  WooInitialFinalPermitInput,
  | "shopId"
  | "conversationId"
  | "messageId"
  | "recipient"
  | "expectedContent"
  | "templateName"
  | "languageCode"
  | "verifiedCategory"
  | "templateRegistration"
>;

export type FenceProviderInput = {
  shopId: string;
  conversationId: string;
  messageId: string;
  to: string;
  expectedContent: string;
  recoveryShopHeader?: RecoveryLayoutReceipt;
  expectedControlRevision?: number;
  expectedInboundVersion?: number;
  turnLease?: ConversationTurnLease;
  executionScope?: "general" | "recovery";
  productContextUpdate?: CommerceConversationProductContext;
  template?: {
    name: string;
    languageCode: string;
    parameters?: import("../../recovery-template-integration/final-template-registration.service.js").FinalTemplateParameters;
    registration?: import("../../recovery-template-integration/final-template-registration.service.js").FinalTemplateIdentity;
  };
  deliveryKind: "TEXT" | "IMAGE" | "TEMPLATE";
  agentTextReplay?: import("../../conversation-delivery-plan.js").AgentTextReplayIdentity;
  brandMediaPolicy?: import("../../conversation-brand-media.js").BrandMediaPolicyRef;
  deliveryPlan?: ConversationMediaDeliveryPlan;
  presentationReceipt?: ConversationDeliveryReceipt;
  scheduledFollowUp?: PreparedTemplateInput["scheduledFollowUp"];
  initialOutreach?: NonNullable<DispatchInput["initialOutreach"]> & {
    recoveryId: string;
  };
};

export type SuppressedOutbound = Extract<
  OutboundAdmissionResult,
  { kind: "suppressed" }
>;

export type SenderPermit =
  SuppressedOutbound | { kind: "sender"; sender: WhatsAppSenderIdentity };

export type TemplateDispatchIdentity = {
  shopId: string;
  conversationId: string;
  messageId: string;
  recoveryId: string | undefined;
  attemptId: string | undefined;
};

export type TemplateRetryDiagnostic = {
  shopId: string;
  checkoutRecoveryId: string | undefined;
  conversationId: string;
  outreachAttemptId: string;
  retryIntentId: string;
  outboundMessageId: string;
};

export type TemplateDispatchState = {
  admission: AdmittedOutbound;
  input: PreparedTemplateInput;
  wooScope: WooInitialScope | undefined;
  initial: boolean;
  identity: TemplateDispatchIdentity;
  retry: TemplateRetryDiagnostic | null;
  prepared: ReturnType<typeof prepareAutomatedTemplateInput> | null;
  outboundText: string;
  recoveryShopHeader: RecoveryLayoutReceipt | undefined;
  noticePlan: ConversationMediaDeliveryPlan | undefined;
  noticeReceipt: ConversationDeliveryReceipt | undefined;
};
