export const CHECKOUT_RECOVERY_DISABLED = "CHECKOUT_RECOVERY_DISABLED";
export const CHECKOUT_RECOVERY_RECHECK_EXHAUSTED =
  "CHECKOUT_RECOVERY_RECHECK_EXHAUSTED";

/** An expected pre-provider scheduling outcome, not a provider retry.
 * Only known recoverable preparation failures are eligible. Identity,
 * consent, checkout expiry and provider-outcome conflicts are not included.
 */
const INITIAL_TEMPLATE_PERMIT_REASONS = [
  "TEMPLATE_REGISTRATION_UNAVAILABLE",
  "INITIAL_OUTREACH_IMAGE_INVALID",
  "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
  "TEMPLATE_PROVIDER_STATUS_STALE",
  "sender-assignment-unavailable",
  "recipient-suppressed",
  "checkout-lifetime-policy-unavailable",
] as const;

const INITIAL_TEMPLATE_PERMIT_DEFERRALS = new Set<string>(
  INITIAL_TEMPLATE_PERMIT_REASONS,
);
const INITIAL_MODERATION_DEFERRAL = "MODERATION_ALLOWANCE_STALE";

export type OriginalInitialPreparationDeferralReason =
  | (typeof INITIAL_TEMPLATE_PERMIT_REASONS)[number]
  | typeof INITIAL_MODERATION_DEFERRAL;

function isOriginalAttemptId(attemptId: string | undefined): boolean {
  return (
    typeof attemptId === "string" &&
    /^[A-Za-z0-9_-]+$/.test(attemptId) &&
    !attemptId.startsWith("retry_")
  );
}

/** Scheduling hint for the original logical initial only. A fresh durable
 * admission inspection and all normal final checks are still required. */
export function isOriginalInitialTemplatePermitDeferral(
  reason: string,
  attemptId: string | undefined,
): reason is (typeof INITIAL_TEMPLATE_PERMIT_REASONS)[number] {
  return (
    isOriginalAttemptId(attemptId) &&
    INITIAL_TEMPLATE_PERMIT_DEFERRALS.has(reason)
  );
}

/** A stale moderation allowance is not an explicit BLOCK or REVIEW decision.
 * The next preparation must obtain current moderation approval. */
export function isOriginalInitialModerationDeferral(
  reason: string,
  attemptId: string | undefined,
): reason is typeof INITIAL_MODERATION_DEFERRAL {
  return (
    isOriginalAttemptId(attemptId) && reason === INITIAL_MODERATION_DEFERRAL
  );
}

/** Require the exact stage and reason, not a generic suppression or provider
 * failure. The caller must still inspect the persisted unadmitted message. */
export function isOriginalInitialPreparationOutcome(
  result: {
    reason: string;
    deliveryOutcome?: {
      stage: string;
      providerDispatchState: string;
      reasonCode: string;
    };
  },
  attemptId: string,
): boolean {
  return (
    result.deliveryOutcome?.providerDispatchState === "NOT_DISPATCHED" &&
    result.deliveryOutcome.reasonCode === result.reason &&
    ((result.deliveryOutcome.stage === "final_permit" &&
      isOriginalInitialTemplatePermitDeferral(result.reason, attemptId)) ||
      (result.deliveryOutcome.stage === "moderation" &&
        isOriginalInitialModerationDeferral(result.reason, attemptId)))
  );
}

const RECOVERABLE_PREPARATION_REASONS = new Set<string>([
  ...INITIAL_TEMPLATE_PERMIT_DEFERRALS,
  CHECKOUT_RECOVERY_DISABLED,
  INITIAL_MODERATION_DEFERRAL,
  "OFFER_SOURCE_CHANGED_BEFORE_PERMIT",
  "INITIAL_EVALUATION_MISSING",
  "OUTREACH_EVALUATION_PROVIDER_UNAVAILABLE",
  "OUTREACH_EVALUATION_DEADLINE",
  "OUTREACH_EVALUATION_BUDGET_EXHAUSTED",
  "OUTREACH_EVALUATION_CURRENT_FACTS_CHANGED",
  "CURRENT_FACTS_CHANGED",
  "INITIAL_OFFER_POLICY_CHANGED",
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
  "INITIAL_FALLBACK_TEMPLATE_UNAPPROVED",
  "INITIAL_FALLBACK_APPROVED_BINDING_UNAVAILABLE",
]);

export function isRecoverableInitialPreparation(reason: string): boolean {
  return RECOVERABLE_PREPARATION_REASONS.has(reason);
}

/** Re-read current checkout, eligibility, and approved template state after
 * the configured delay. The existing candidate/dispatch job owns this deferral. */
export class InitialPreparationDeferred extends Error {
  readonly dueAtMs: number;

  constructor(
    readonly reason: string,
    retryDelayMs: number,
    now: Date = new Date(),
  ) {
    super(`Initial outreach preparation deferred: ${reason}`);
    this.name = "InitialPreparationDeferred";
    if (!isRecoverableInitialPreparation(reason)) {
      throw new Error("Unsupported initial preparation deferral reason");
    }
    if (!Number.isFinite(now.getTime())) {
      throw new RangeError("Invalid preparation deferral clock");
    }
    if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs <= 0) {
      throw new RangeError("Invalid preparation retry delay");
    }
    this.dueAtMs = now.getTime() + retryDelayMs;
  }
}
