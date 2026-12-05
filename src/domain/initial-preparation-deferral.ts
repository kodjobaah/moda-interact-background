/** An expected pre-provider scheduling outcome, not a provider retry.
 * Only known recoverable preparation failures are eligible. Identity,
 * consent, checkout expiry and provider-outcome conflicts are not included.
 */
const INITIAL_TEMPLATE_PERMIT_DEFERRALS = new Set<string>([
  "TEMPLATE_REGISTRATION_UNAVAILABLE",
  "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
  "TEMPLATE_PROVIDER_STATUS_STALE",
]);

/** Scheduling hint for the original logical initial only. A fresh durable
 * admission inspection and all normal final checks are still required. */
export function isOriginalInitialTemplatePermitDeferral(
  reason: string,
  attemptId: string | undefined,
): boolean {
  return (
    typeof attemptId === "string" &&
    /^[A-Za-z0-9_-]+$/.test(attemptId) &&
    !attemptId.startsWith("retry_") &&
    INITIAL_TEMPLATE_PERMIT_DEFERRALS.has(reason)
  );
}

/** Require the precise final-permit evidence, not a generic suppression or
 * a provider failure that happens to have a similar reason. */
export function isOriginalInitialTemplatePermitOutcome(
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
    result.deliveryOutcome?.stage === "final_permit" &&
    result.deliveryOutcome.providerDispatchState === "NOT_DISPATCHED" &&
    result.deliveryOutcome.reasonCode === result.reason &&
    isOriginalInitialTemplatePermitDeferral(result.reason, attemptId)
  );
}

const RECOVERABLE_PREPARATION_REASONS = new Set<string>([
  ...INITIAL_TEMPLATE_PERMIT_DEFERRALS,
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
 * five minutes. The existing candidate/dispatch job owns this deferral. */
export class InitialPreparationDeferred extends Error {
  readonly dueAtMs: number;

  constructor(
    readonly reason: string,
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
    this.dueAtMs = now.getTime() + 5 * 60_000;
  }
}
