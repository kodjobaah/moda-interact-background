import type { ConversationTurnLease } from "../../conversation-turn-lease.js";
import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import type { CommerceConversationProductContext } from "@modainteract/moda-interact-shared/commerce";
import type { ConversationMediaDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type {
  AgentTextReplayIdentity,
  ConversationDeliveryReceipt,
} from "../../conversation-delivery-plan.js";
import type { StoredRecoveryConsentSnapshot } from "../recovery-stored-consent.service.js";
import type { FinalTemplateIdentity } from "../../recovery-template-integration/final-template-registration.service.js";
import type {
  RecoveryContext,
  SqlTransaction,
} from "../recovery-conversation.sql.js";
import type { FollowUpRetryPermitCheck } from "../../recovery-delivery-retry/follow-up-permit.js";

export type DispatchActor = "HUMAN" | "AGENT" | "AUTOMATION";
export type DispatchPermit =
  | {
      kind: "admitted";
      messageId: string;
      dispatchKey: string;
      admittedAt: Date;
      sender: WhatsAppSenderIdentity;
      messageContent?: string;
      deliveryPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").RecoveryCompositeMultipartDeliveryPlanV2["parts"][number]["plan"];
    }
  | { kind: "suppressed"; reason: string };
export type RecoveryMarketingPermit = {
  consent: StoredRecoveryConsentSnapshot | null;
  verifiedCategory: "MARKETING";
  templateName: string;
  languageCode: string;
  templateRegistration?: FinalTemplateIdentity;
  templateParameters?: import("../../recovery-template-integration/final-template-registration.service.js").FinalTemplateParameters;
};
export type DispatchInput = {
  /** Server-only persisted child identity; never a model payload. */
  expectedSender?: WhatsAppSenderIdentity;
  multipartPartId?: string;
  multipartConsent?: StoredRecoveryConsentSnapshot | null;
  recoveryShopHeader?: import("../../recovery-multipart/common-layout.js").RecoveryLayoutReceipt;
  senderType: DispatchActor;
  conversationId: string;
  shopId: string;
  recoveryId: string;
  expectedControlRevision: number;
  expectedInboundVersion?: number;
  turnLease?: ConversationTurnLease;
  productContextUpdate?: CommerceConversationProductContext;
  expectedContent?: string;
  agentTextReplay?: AgentTextReplayIdentity;
  commandId?: string;
  leaseToken?: string;
  messageId?: string;
  recipient: string;
  now: Date;
  /** Provider-verified BEFORE this SQL transaction, never fetched inside it. */
  proactive?: RecoveryMarketingPermit;
  /** Explicitly distinguish approved Meta templates from automated free text. */
  deliveryKind?: "TEXT" | "IMAGE" | "TEMPLATE";
  deliveryPlan?: ConversationMediaDeliveryPlan;
  presentationReceipt?: ConversationDeliveryReceipt;
  /** Server-only scope for a funded physical follow-up retry. Legacy
   * automated and merchant follow-ups continue to use their sequence-two path. */
  followUpRetry?: {
    outreachAttemptId: string;
    idempotencyKey: string;
    recoveryCreditSourceKey: string;
    expectedContent: string;
  };
  /** Existing original scheduled sequence-two opener, never a physical retry. */
  scheduledFollowUp?: {
    attemptId: string;
    recoveryId: string;
    sourceKey: string;
  };
  initialOutreach?: {
    outreachAttemptId: string;
    idempotencyKey: string;
    recoveryCreditSourceKey: string;
    expectedContent: string;
  };
};

/** BG002 injects synchronous, database-only checks for shop entitlement, recovery
 * capacity and billing admission. It MUST NOT perform HTTP/Redis/provider I/O.
 * Without the checker this service fails closed; preflight alone is insufficient.
 */
export type DurableEligibility = (
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
) => Promise<null | string>;

export type SuppressedPermit = Extract<DispatchPermit, { kind: "suppressed" }>;
export type ReadyFollowUpPermit = Extract<
  FollowUpRetryPermitCheck,
  { kind: "ready" }
>;
export type FenceLogger = StructuredLogger;
export type FenceClock = () => Date;
export type ShopRestriction = { status: string; revision: number } | null;
export type LockedHumanCommand = {
  state: string;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  expectedControlRevision: number;
  kind: string;
  recipientSnapshot: string;
  textBody: string | null;
  preparedTextBody: string | null;
  preparedWrapperEvidence: unknown;
  preparedAt: Date | null;
  templateName: string | null;
  templateLanguageCode: string | null;
  followUpClaimKey: string | null;
  recoveryOutreachAttemptId: string | null;
  providerDispatchKey: string | null;
  outboundMessageId: string | null;
};
