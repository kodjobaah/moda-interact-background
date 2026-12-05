export const RECOVERY_OUTREACH_FOLLOW_UP_QUEUE = "recovery-outreach-follow-up";
export const RECOVERY_OUTREACH_FOLLOW_UP_JOB = "recovery-outreach-follow-up";

export type RecoveryOutreachFollowUpJob = {
  checkoutRecoveryId: string;
  sequence: 2;
};

export function createRecoveryOutreachFollowUpJobId(
  input: RecoveryOutreachFollowUpJob,
  dueAt?: Date,
): string {
  const baseId = `recovery-outreach-follow-up:${input.checkoutRecoveryId}:${input.sequence}`;
  return dueAt ? `${baseId}--${dueAt.getTime()}` : baseId;
}

/** Preparation and capacity denials are scheduling hints, not dispatch
 * authority. The prepared stage additionally requires exact persisted proof.
 * Never use these hints for provider retries or unknown provider outcomes. */
const FOLLOW_UP_PREPARATION_DEFERRALS = new Set<string>([
  "NO_APPROVED_ASSIGNMENT",
  "LEGACY_ASSIGNMENT",
  "AMBIGUOUS_ASSIGNMENT",
  "REGISTRATION_UNAVAILABLE",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_DRIFT",
  "DEFINITION_UNAVAILABLE",
  "LOCALE_UNAVAILABLE",
  "MEDIA_NOT_READY",
  "MESSAGE_TOO_LARGE",
  "BINDING_VALUE_UNAVAILABLE",
  "SENDER_UNAVAILABLE",
]);
const FOLLOW_UP_CAPACITY_DEFERRALS = new Set<string>([
  "capacity-exhausted",
  "billing-period-closing",
  "billing-period-reconciliation",
]);

// Funding stage is limited to a live lease conflict or a denial after a
// successful admission but before message creation. Do not use it for provider
// exceptions or generic reservation-in-flight results from initial admission.
const FOLLOW_UP_FUNDING_DEFERRALS = new Set<string>([
  ...FOLLOW_UP_CAPACITY_DEFERRALS,
  "follow-up-funding-leased",
  "reservation-in-flight",
  "paused",
  "subscription-frozen",
  "contract-required",
  "feature-unavailable",
]);

// Only an exact persisted original follow-up opener may use this allowlist.
// A refusal is not evidence of non-dispatch; the owner must inspect the message again.
const PREPARED_FOLLOW_UP_DEFERRALS = new Set<string>([
  "TEMPLATE_REGISTRATION_UNAVAILABLE",
  "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
  "TEMPLATE_PROVIDER_STATUS_STALE",
  "sender-assignment-unavailable",
  "recipient-suppressed",
  "recipient-retry-busy",
  "recipient-retry-cooldown",
  "recipient-retry-evidence-unavailable",
  "MODERATION_RETRY",
  "MODERATION_ALLOWANCE_STALE",
  "moderation_content_stale",
]);

export function isPreparedFollowUpDeferral(reason: string): boolean {
  return PREPARED_FOLLOW_UP_DEFERRALS.has(reason);
}

export type FollowUpDeferral = {
  kind: "follow-up-deferred";
  stage: "preparation" | "capacity" | "funding" | "prepared";
  reason: string;
  dueAtMs: number;
};

export function isScheduledFollowUpDeferralReason(
  stage: FollowUpDeferral["stage"],
  reason: string,
): boolean {
  const allowed =
    stage === "preparation"
      ? FOLLOW_UP_PREPARATION_DEFERRALS
      : stage === "funding"
        ? FOLLOW_UP_FUNDING_DEFERRALS
        : stage === "prepared"
          ? PREPARED_FOLLOW_UP_DEFERRALS
          : FOLLOW_UP_CAPACITY_DEFERRALS;
  return allowed.has(reason);
}

export function scheduledFollowUpDeferral(
  stage: FollowUpDeferral["stage"],
  reason: string,
  retryDelayMs: number,
  nowMs = Date.now(),
): FollowUpDeferral | null {
  if (!isScheduledFollowUpDeferralReason(stage, reason)) return null;
  if (!Number.isFinite(nowMs)) throw new RangeError("Invalid follow-up clock");
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs <= 0)
    throw new RangeError("Invalid follow-up retry delay");
  return {
    kind: "follow-up-deferred",
    stage,
    reason,
    dueAtMs: nowMs + retryDelayMs,
  };
}
