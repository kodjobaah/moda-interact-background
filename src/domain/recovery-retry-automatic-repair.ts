/** Automatic evidence is intentionally narrow: a new credential configuration
 * plus a different, positively delivered message from the same frozen sender.
 * It is a basis for reconsideration, never a guarantee of future delivery.
 */
export type FailedRepairMessage = {
  id: string;
  providerMessageId: string | null;
  providerFailureCode: string | null;
  dispatchProviderAccountId: string | null;
  dispatchProviderPhoneNumberId: string | null;
  status: string;
  direction: string;
  senderType: string;
  failedAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
};
export type RepairConfiguration = {
  id: string;
  version: number;
  updatedAt: Date;
};
export type PositiveRepairMessage = {
  id: string;
  providerMessageId: string | null;
  dispatchProviderAccountId: string | null;
  dispatchProviderPhoneNumberId: string | null;
  direction: string;
  status: string;
  providerDispatchAdmittedAt: Date | null;
  sentAt: Date | null;
  deliveredAt: Date | null;
  readAt: Date | null;
  failedAt: Date | null;
  providerFailureCode: string | null;
};
export type PositiveRepairReceipt = {
  id: string;
  providerMessageId: string;
  providerAccountId: string;
  providerPhoneNumberId: string;
  status: string;
  providerTimestamp: Date;
  receivedAt: Date;
  partId: string | null;
};
const valid = (d: Date | null): d is Date =>
  d instanceof Date && Number.isFinite(d.getTime());
const providerSecond = (d: Date) => Math.floor(d.getTime() / 1000) * 1000;
export function canAutomaticallyReconsiderCredentialFailure(
  failed: FailedRepairMessage,
  configuration: RepairConfiguration,
  now: Date,
): boolean {
  return (
    failed.status === "FAILED" &&
    failed.direction === "OUTBOUND" &&
    failed.senderType === "AUTOMATION" &&
    failed.providerFailureCode === "190" &&
    !!failed.providerMessageId &&
    !!failed.dispatchProviderAccountId &&
    !!failed.dispatchProviderPhoneNumberId &&
    valid(failed.failedAt) &&
    !failed.deliveredAt &&
    !failed.readAt &&
    !!configuration.id &&
    Number.isSafeInteger(configuration.version) &&
    configuration.version > 0 &&
    valid(configuration.updatedAt) &&
    valid(now) &&
    configuration.updatedAt > failed.failedAt &&
    configuration.updatedAt < now
  );
}
export function isAutomaticCredentialRepairEvidence(input: {
  failed: FailedRepairMessage;
  configuration: RepairConfiguration;
  message: PositiveRepairMessage;
  receipt: PositiveRepairReceipt;
  now: Date;
}): boolean {
  const { failed, configuration, message, receipt, now } = input;
  const positiveAt = message.deliveredAt ?? message.readAt;
  return (
    canAutomaticallyReconsiderCredentialFailure(failed, configuration, now) &&
    message.id !== failed.id &&
    !!message.providerMessageId &&
    message.providerMessageId !== failed.providerMessageId &&
    message.dispatchProviderAccountId === failed.dispatchProviderAccountId &&
    message.dispatchProviderPhoneNumberId ===
      failed.dispatchProviderPhoneNumberId &&
    message.direction === "OUTBOUND" &&
    ["DELIVERED", "READ"].includes(message.status) &&
    !message.failedAt &&
    !message.providerFailureCode &&
    valid(message.providerDispatchAdmittedAt) &&
    message.providerDispatchAdmittedAt > configuration.updatedAt &&
    valid(message.sentAt) &&
    message.sentAt >= message.providerDispatchAdmittedAt &&
    valid(positiveAt) &&
    positiveAt.getTime() >= providerSecond(message.sentAt) &&
    positiveAt <= now &&
    receipt.providerMessageId === message.providerMessageId &&
    receipt.providerAccountId === message.dispatchProviderAccountId &&
    receipt.providerPhoneNumberId === message.dispatchProviderPhoneNumberId &&
    receipt.partId === null &&
    ["DELIVERED", "READ"].includes(receipt.status) &&
    valid(receipt.providerTimestamp) &&
    receipt.providerTimestamp.getTime() >= providerSecond(message.sentAt) &&
    receipt.providerTimestamp <= now &&
    valid(receipt.receivedAt) &&
    receipt.receivedAt >= message.providerDispatchAdmittedAt &&
    receipt.receivedAt <= now
  );
}
