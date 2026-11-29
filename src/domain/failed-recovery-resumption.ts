import { isConfirmedInitialNonDelivery } from "./whatsapp-recipient-failure.js";
import {
  decideRecoveryOutreachRetry,
  isTimedRecoveryRetryPolicy,
} from "./recovery-outreach-retry-policy.js";

type FailedMessage = Parameters<typeof isConfirmedInitialNonDelivery>[0] & {
  id: string;
  direction: string;
  senderType: string;
  conversationId: string;
  providerFailureCode: string | null;
};
type FailedAttempt = {
  id: string;
  sequence: number;
  trigger: string;
  status: string;
  initiatedBy: string | null;
  customerRespondedAt: Date | null;
  outboundMessage: FailedMessage | null;
  deliveryRetryIntent: {
    failedAttemptId: string;
    failedMessageId: string;
    providerFailureCode: string | null;
    policy: string;
    notBeforeAt: Date | null;
    expectedGeneration: number;
    expectedLastExternalActivityAt: Date;
  } | null;
};
type Recovery = {
  status: string;
  generation: number;
  completedAt: Date | null;
  expiredAt: Date | null;
  lastExternalActivityAt: Date;
  conversation: {
    id: string;
    controlMode: string;
    inboundVersion: number;
    lastInboundAt: Date | null;
  } | null;
  outreachAttempts: FailedAttempt[];
};

/** A new customer activity event may supersede a fully settled, failed automated
 * generation. Never turn a pending/uncertain permit, successful conversation,
 * permanent provider failure or customer reply into permission for a new send.
 * The caller owns the checkout lock and the transaction's Shop lock. */
export function canSupersedeFailedRecovery(
  recovery: Recovery,
  activityAt: Date,
): boolean {
  const activity = activityAt.getTime();
  const watermark = recovery.lastExternalActivityAt.getTime();
  if (
    !Number.isFinite(activity) ||
    !Number.isFinite(watermark) ||
    activity < watermark ||
    !["DETECTED", "MESSAGE_SENT"].includes(recovery.status) ||
    recovery.completedAt ||
    recovery.expiredAt ||
    !recovery.conversation ||
    recovery.conversation.controlMode !== "AI" ||
    recovery.conversation.inboundVersion !== 0 ||
    recovery.conversation.lastInboundAt ||
    !recovery.outreachAttempts.length ||
    !recovery.outreachAttempts.some(
      (a) => a.sequence === 1 && a.trigger === "INITIAL",
    )
  )
    return false;
  return recovery.outreachAttempts.every((a) => {
    const m = a.outboundMessage;
    const i = a.deliveryRetryIntent;
    return (
      a.status === "FAILED" &&
      a.initiatedBy !== "HUMAN" &&
      !a.customerRespondedAt &&
      !!m &&
      !!i &&
      m.direction === "OUTBOUND" &&
      m.senderType === "AUTOMATION" &&
      m.conversationId === recovery.conversation!.id &&
      isConfirmedInitialNonDelivery(m) &&
      Number.isFinite(m.failedAt!.getTime()) &&
      m.failedAt!.getTime() < activity &&
      i.failedAttemptId === a.id &&
      i.failedMessageId === m.id &&
      !!i.providerFailureCode &&
      i.providerFailureCode === m.providerFailureCode &&
      !!i.notBeforeAt &&
      Number.isFinite(i.notBeforeAt.getTime()) &&
      i.notBeforeAt >= m.failedAt! &&
      decideRecoveryOutreachRetry(i.providerFailureCode, m.failedAt!, null)
        .policy !== "DO_NOT_RETRY" &&
      i.expectedGeneration === recovery.generation &&
      Number.isFinite(i.expectedLastExternalActivityAt.getTime()) &&
      i.expectedLastExternalActivityAt.getTime() < activity &&
      isTimedRecoveryRetryPolicy(i.policy, i.providerFailureCode)
    );
  });
}

export const SHOPIFY_FAILED_RESUMPTION_REASON =
  "FAILED_OUTREACH_CHECKOUT_RESUMED";
export const SHOPIFY_FAILED_RESUMPTION_SOURCE = "shopify.checkout";

export function matchesFailedRecoverySuccessor(
  input: {
    status: string;
    generation: number;
    lastExternalActivityAt: Date;
  },
  requestedGeneration: number,
  activityAt: Date,
  metadata: unknown,
): boolean {
  return (
    input.status === "CANCELLED" &&
    Number.isSafeInteger(requestedGeneration) &&
    requestedGeneration === input.generation + 1 &&
    Number.isFinite(activityAt.getTime()) &&
    Number.isFinite(input.lastExternalActivityAt.getTime()) &&
    activityAt >= input.lastExternalActivityAt &&
    !!metadata &&
    typeof metadata === "object" &&
    !Array.isArray(metadata) &&
    "nextGeneration" in metadata &&
    metadata.nextGeneration === requestedGeneration
  );
}
