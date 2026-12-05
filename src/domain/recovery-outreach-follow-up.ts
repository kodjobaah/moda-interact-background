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

/** Only pre-funding preparation failures and definitive capacity denials are
 * eligible here. Never use this scheduling hint for a provider retry, an
 * unknown dispatch outcome, or a reservation already in flight. */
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

export type FollowUpDeferral = {
  kind: "follow-up-deferred";
  stage: "preparation" | "capacity" | "funding";
  reason: string;
  dueAtMs: number;
};

export function scheduledFollowUpDeferral(
  stage: FollowUpDeferral["stage"],
  reason: string,
  nowMs = Date.now(),
): FollowUpDeferral | null {
  const allowed =
    stage === "preparation"
      ? FOLLOW_UP_PREPARATION_DEFERRALS
      : stage === "funding"
        ? FOLLOW_UP_FUNDING_DEFERRALS
        : FOLLOW_UP_CAPACITY_DEFERRALS;
  if (!allowed.has(reason)) return null;
  if (!Number.isFinite(nowMs)) throw new RangeError("Invalid follow-up clock");
  // Exceeds the existing two-minute follow-up funding work lease.
  return {
    kind: "follow-up-deferred",
    stage,
    reason,
    dueAtMs: nowMs + 5 * 60_000,
  };
}
