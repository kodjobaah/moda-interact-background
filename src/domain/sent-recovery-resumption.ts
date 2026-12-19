type InitialMessage = {
  direction: string;
  status: string;
  conversationId: string;
  sentAt: Date | null;
  providerMessageId: string | null;
  failedAt: Date | null;
};

type SentRecovery = {
  status: string;
  messageSentAt: Date | null;
  lastExternalActivityAt: Date;
  completedAt: Date | null;
  expiredAt: Date | null;
  conversation: { id: string; controlMode: string } | null;
  outreachAttempts: {
    sequence: number;
    trigger: string;
    outboundMessage: InitialMessage | null;
  }[];
};

export const SHOPIFY_CHECKOUT_RESUMPTION_REASON = "CHECKOUT_RESUMED";

/** Only authenticated checkout activity after the recorded outreach can reopen
 * an automated cycle. The caller also owns the checkout and conversation locks. */
export function canSupersedeSentRecovery(
  recovery: SentRecovery,
  activityAt: Date,
) {
  const when = activityAt.getTime();
  if (
    !Number.isFinite(when) ||
    !["MESSAGE_SENT", "ENGAGED"].includes(recovery.status) ||
    recovery.completedAt ||
    recovery.expiredAt ||
    !recovery.messageSentAt ||
    !(when > recovery.messageSentAt.getTime()) ||
    !(when > recovery.lastExternalActivityAt.getTime()) ||
    recovery.conversation?.controlMode !== "AI"
  )
    return false;
  return recovery.outreachAttempts.some(
    ({ sequence, trigger, outboundMessage: message }) =>
      (sequence === 1 || sequence >= 3) &&
      trigger === "INITIAL" &&
      message?.direction === "OUTBOUND" &&
      message.conversationId === recovery.conversation?.id &&
      ["SENT", "DELIVERED", "READ"].includes(message.status) &&
      Boolean(
        message.providerMessageId &&
        !message.failedAt &&
        message.sentAt &&
        message.sentAt < activityAt,
      ),
  );
}
