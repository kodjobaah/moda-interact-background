import type { ConversationTurnLease } from "../conversation-turn-lease.js";
import type { MessageSenderType } from "@prisma/client";
import type { DeliveryOutcome } from "./outbound-message-delivery/delivery-outcome.js";

export type OutboundAdmissionInput = {
  shopId: string;
  conversationId: string;
  idempotencyKey: string;
  senderType: Extract<MessageSenderType, "AGENT" | "AUTOMATION">;
  content?: string;
  turnLease?: ConversationTurnLease;
  recoveryCreditSourceKey?: string;
  initialOutreach?: InitialOutreachAdmissionScope;
  /** Only the authenticated current settled AI turn can request renewal. */
  continuation?: {
    expectedControlRevision: number;
    expectedInboundVersion: number;
  };
  clarification?: true;
};

export type OutboundAdmissionResult =
  | {
      kind: "admitted";
      shopId: string;
      messageId: string;
      conversationId: string;
      terminal: boolean;
      replayPreparedReply?: true;
      deliveryState?: "pending";
      executionScope?: "general" | "recovery";
      deliveryOutcome?: DeliveryOutcome;
    }
  | {
      kind: "suppressed";
      reason: OutboundSuppressionReason;
      deliveryOutcome?: DeliveryOutcome;
    };

export type OutboundSuppressionReason =
  | import("../../domain/recovery-recipient-retry-window.js").RecipientRetryDeferral
  | "allowance-capacity-reopened"
  | "allowance-funding-held"
  | "allowance-exhausted"
  | "paused"
  | "normal-cap-reached"
  | "terminal-already-used"
  | "duplicate"
  | "turn-lease-lost"
  | "conversation-invalid"
  | "shop-unavailable"
  | "contract-required"
  | "subscription-frozen"
  | import("../../domain/initial-preparation-deferral.js").OriginalInitialPreparationDeferralReason;

export type InitialOutreachAdmissionScope = Readonly<{
  shopId: string;
  recoveryId: string;
  outreachAttemptId: string;
}>;

export type InitialOutreachMessageEvidence = Readonly<{
  id: string;
  conversationId: string;
  status: import("@prisma/client").MessageStatus;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  providerMessageId: string | null;
  providerDispatchKey: string | null;
  providerDispatchAdmittedAt: Date | null;
  providerDispatchControlRevision: number | null;
  providerFailureCode: string | null;
}>;

export type InitialOutreachAdmissionLookup =
  | { kind: "absent" }
  | { kind: "prepared"; message: InitialOutreachMessageEvidence }
  | {
      kind: "confirmed";
      message: InitialOutreachMessageEvidence & { sentAt: Date };
    }
  | {
      kind: "failed";
      message: InitialOutreachMessageEvidence;
      disposition:
        "pre-permit-refused" | "provider-rejected" | "recipient-unreachable";
    }
  | {
      kind: "failed";
      message: InitialOutreachMessageEvidence;
      disposition: "confirmed-non-delivery";
      reconciliationRequired: boolean;
    }
  | { kind: "held"; reason: "provider-outcome-unknown" | "lineage-conflict" };

/** Server-owned empty reservation identity, private to Background cleanup. */
export const PENDING_AUTOMATED_WHATSAPP_CONTENT =
  "[Pending automated WhatsApp message]";
export type UntouchedReservationIdentity = Readonly<{
  shopId: string;
  conversationId: string;
  unpreparedOnly: true;
}>;
