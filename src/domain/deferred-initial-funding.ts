/** Only explicit pre-provider release or an expired, unused reservation can
 * enter the locked re-funding path. This is a scheduling hint, not a permit. */
export function isResumableInitialFundingHold(reason: string): boolean {
  return (
    reason === "marketing-funding-deferred" || reason === "reservation-expired"
  );
}

/** Original, unprepared sequence-one funding only. The billing owner must
 * prove absence of historical send evidence before any reactivation. */
export function isResumableUnpreparedInitialFundingHold(
  reason: string,
): boolean {
  return (
    reason === "unprepared-funding-released" ||
    isResumableInitialFundingHold(reason)
  );
}

export function isUnusedInitialFunding(source: {
  status: string;
  releaseReason: string | null;
  committedUsageEventId: string | null;
  compensationUsageEventId: string | null;
  compensationReason: string | null;
  compensationDisposition: string | null;
  compensatedAt: Date | null;
}): boolean {
  return (
    (source.status === "RESERVED" || source.status === "RELEASED") &&
    !source.releaseReason &&
    !source.committedUsageEventId &&
    !source.compensationUsageEventId &&
    !source.compensationReason &&
    !source.compensationDisposition &&
    !source.compensatedAt
  );
}

export function isUnsubmittedInitialMessage(message: {
  status: string;
  direction: string;
  senderType: string;
  providerDispatchKey: string | null;
  providerDispatchAdmittedAt: Date | null;
  providerDispatchControlRevision: number | null;
  providerMessageId: string | null;
  dispatchProviderAccountId: string | null;
  dispatchProviderPhoneNumberId: string | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  providerFailureCode: string | null;
  allowanceBlockId: string | null;
  deliveryPartCount: number;
}): boolean {
  return (
    message.status === "PENDING" &&
    message.direction === "OUTBOUND" &&
    message.senderType === "AUTOMATION" &&
    message.providerDispatchKey === null &&
    message.providerDispatchAdmittedAt === null &&
    message.providerDispatchControlRevision === null &&
    message.providerMessageId === null &&
    message.dispatchProviderAccountId === null &&
    message.dispatchProviderPhoneNumberId === null &&
    message.sentAt === null &&
    message.deliveredAt === null &&
    message.readAt === null &&
    message.failedAt === null &&
    message.providerFailureCode === null &&
    message.allowanceBlockId === null &&
    message.deliveryPartCount === 0
  );
}
