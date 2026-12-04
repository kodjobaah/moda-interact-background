/** Delivery recovery policy is independent of credit compensation. A returned
 * decision is never authorization to send; every retry needs a new permit.
 */
export type RecoveryOutreachRetryDecision =
  | { policy: "AFTER_COOLDOWN" | "PROVIDER_POLICY_HOLD"; notBeforeAt: Date }
  | {
      policy: "REPAIR_REQUIRED" | "REVIEW_REQUIRED" | "DO_NOT_RETRY";
      notBeforeAt: null;
    };

const MINUTE_MS = 60_000;
const POSTGRES_INT_MAX = 2_147_483_647;
// This is a conservative safety floor, not a provider guarantee. The actual
// marketing cooldown is configured; its expiry permits reconsideration only.
const MARKETING_MINIMUM_MINUTES = 24 * 60;

export type RecoveryDeliveryRetryConfig = {
  recoveryDeliveryTemporaryRetryDelayMinutes: number;
  recoveryDeliveryRateLimitRetryDelayMinutes: number;
  recoveryDeliveryMarketingRetryDelayMinutes: number;
  recoveryDeliveryMaxRetries: number;
};

export function isValidRecoveryDeliveryRetryConfig(
  config: unknown,
): config is RecoveryDeliveryRetryConfig {
  if (!config || typeof config !== "object") return false;
  const row = config as Record<string, unknown>;
  const valid = (key: keyof RecoveryDeliveryRetryConfig, minimum: number) => {
    const value = row[key];
    return (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= minimum &&
      value <= POSTGRES_INT_MAX
    );
  };
  return (
    valid("recoveryDeliveryTemporaryRetryDelayMinutes", 1) &&
    valid("recoveryDeliveryRateLimitRetryDelayMinutes", 1) &&
    valid(
      "recoveryDeliveryMarketingRetryDelayMinutes",
      MARKETING_MINIMUM_MINUTES,
    ) &&
    valid("recoveryDeliveryMaxRetries", 0)
  );
}

function cooldown(
  policy: "AFTER_COOLDOWN" | "PROVIDER_POLICY_HOLD",
  failedAt: Date,
  minutes: number,
): RecoveryOutreachRetryDecision {
  const notBeforeAt = new Date(failedAt.getTime() + minutes * MINUTE_MS);
  return Number.isFinite(notBeforeAt.getTime())
    ? { policy, notBeforeAt }
    : { policy: "REVIEW_REQUIRED", notBeforeAt: null };
}
const temporaryServiceCodes = new Set([
  "2",
  "131000",
  "131016",
  "131057",
  "133004",
]);
const rateLimitCodes = new Set(["4", "80007", "130429", "131056"]);
const repairCodes = new Set([
  "100",
  "190",
  "10",
  "200",
  "368",
  "131005",
  "131008",
  "131009",
  "131030",
  "131031",
  "131042",
  "131045",
  "131047",
  "131048",
  "131051",
  "131052",
  "131053",
  "132000",
  "132001",
  "132005",
  "132007",
  "132012",
  "132015",
  "132016",
  "133010",
]);
const noAutomaticRetryCodes = new Set(["131021", "131026", "131050"]);

/** Provider-code classification only. This does not grant a retry. */
export function classifyRecoveryOutreachProviderCode(
  providerCode: string | null,
) {
  if (providerCode && noAutomaticRetryCodes.has(providerCode))
    return "DO_NOT_RETRY";
  if (providerCode === "131049") return "MARKETING_HOLD";
  if (providerCode && temporaryServiceCodes.has(providerCode))
    return "TEMPORARY";
  if (providerCode && rateLimitCodes.has(providerCode)) return "RATE_LIMIT";
  if (providerCode && repairCodes.has(providerCode)) return "REPAIR";
  return "REVIEW";
}

/** The stored marketing policy is retained for existing rows and readers.
 * Only an exact 131049 hold becomes time-actionable; other holds stay closed.
 */
export function isTimedRecoveryRetryPolicy(
  policy: string,
  providerCode: string | null,
): boolean {
  return (
    (policy === "AFTER_COOLDOWN" && providerCode !== "131049") ||
    (policy === "PROVIDER_POLICY_HOLD" && providerCode === "131049")
  );
}

/** Shared discovery predicate. Keep cursor OR clauses separate from this OR. */
export function timedRecoveryRetryDiscovery() {
  return {
    AND: [
      {
        OR: [
          { policy: "AFTER_COOLDOWN" as const },
          {
            policy: "PROVIDER_POLICY_HOLD" as const,
            providerFailureCode: "131049",
          },
        ],
      },
    ],
  };
}

/** Base the cooldown on durable failure time and the verified physical retry
 * ordinal, not webhook replay time or the globally allocated sequence number.
 * Expiry is permission to reconsider, not a guarantee of provider acceptance.
 * Unknown and code-less failures never silently become retryable sends.
 */
export function decideRecoveryOutreachRetry(
  providerCode: string | null,
  failedAt: Date,
  config: RecoveryDeliveryRetryConfig | null,
  retryOrdinal = 1,
): RecoveryOutreachRetryDecision {
  if (!Number.isFinite(failedAt.getTime()))
    return { policy: "REVIEW_REQUIRED", notBeforeAt: null };
  const category = classifyRecoveryOutreachProviderCode(providerCode);
  if (category === "DO_NOT_RETRY")
    return { policy: "DO_NOT_RETRY", notBeforeAt: null };
  // Missing, invalid or disabled recycling never creates an eligible retry.
  // This decision does not gate the caller's credit compensation.
  if (
    !isValidRecoveryDeliveryRetryConfig(config) ||
    config.recoveryDeliveryMaxRetries === 0
  ) {
    return { policy: "REVIEW_REQUIRED", notBeforeAt: null };
  }
  if (category === "MARKETING_HOLD") {
    if (!Number.isSafeInteger(retryOrdinal) || retryOrdinal < 1)
      return { policy: "REVIEW_REQUIRED", notBeforeAt: null };
    return cooldown(
      "PROVIDER_POLICY_HOLD",
      failedAt,
      config.recoveryDeliveryMarketingRetryDelayMinutes *
        2 ** (retryOrdinal - 1),
    );
  }
  if (category === "TEMPORARY")
    return cooldown(
      "AFTER_COOLDOWN",
      failedAt,
      config.recoveryDeliveryTemporaryRetryDelayMinutes,
    );
  if (category === "RATE_LIMIT")
    return cooldown(
      "AFTER_COOLDOWN",
      failedAt,
      config.recoveryDeliveryRateLimitRetryDelayMinutes,
    );
  if (category === "REPAIR")
    return { policy: "REPAIR_REQUIRED", notBeforeAt: null };
  return { policy: "REVIEW_REQUIRED", notBeforeAt: null };
}

/** Discovery is deliberately weaker than the shared final policy gate. An
 * operator resolution does not rewrite the immutable provider classification.
 */
export function actionableRecoveryRetryDiscovery() {
  return {
    AND: [
      {
        OR: [
          ...timedRecoveryRetryDiscovery().AND[0]!.OR,
          {
            policy: "REPAIR_REQUIRED" as const,
            repairResolution: { isNot: null },
          },
          {
            policy: "REPAIR_REQUIRED" as const,
            providerFailureCode: "190",
            automaticRepairEvidence: { some: {} },
          },
          {
            policy: "REVIEW_REQUIRED" as const,
            repairResolution: { is: { disposition: "REVIEW_TEMPORARY" } },
          },
        ],
      },
    ],
  };
}

export type RetryRepairEvidence = {
  providerFailureCode: string;
  actorPlatformAdminId: string;
  evidenceReference: string;
  reason: string;
  resolvedAt: Date;
  disposition: string;
};

/** All initial and follow-up claim/funding/final permits use this decision.
 * A repair attestation acknowledges verified remediation, not Meta delivery.
 * Recheck the current classification, original code, clocks and retry budget.
 * A terminal failure is never overridden. Unknown codes need a distinct
 * explicitly reviewed disposition, not a repair attestation.
 */
export function isRecoveryRetryPolicyReady(input: {
  policy: string;
  providerFailureCode: string | null;
  notBeforeAt: Date | null;
  repairResolution: RetryRepairEvidence | null;
  // Supplied only by the shared SQL gate after current evidence verification.
  automaticRepairResolvedAt?: Date | null;
  failedAt: Date;
  now: Date;
  config: RecoveryDeliveryRetryConfig | null;
  retryOrdinal: number;
}): boolean {
  const {
    policy,
    providerFailureCode,
    notBeforeAt,
    repairResolution,
    failedAt,
    now,
    config,
    retryOrdinal,
  } = input;
  if (
    !isValidRecoveryDeliveryRetryConfig(config) ||
    !Number.isSafeInteger(retryOrdinal) ||
    retryOrdinal < 1 ||
    retryOrdinal > config.recoveryDeliveryMaxRetries ||
    !notBeforeAt ||
    ![notBeforeAt, failedAt, now].every((date) =>
      Number.isFinite(date.getTime()),
    ) ||
    notBeforeAt < failedAt
  )
    return false;
  const current = decideRecoveryOutreachRetry(
    providerFailureCode,
    failedAt,
    config,
    retryOrdinal,
  );
  if (isTimedRecoveryRetryPolicy(policy, providerFailureCode)) {
    return (
      current.policy === policy &&
      current.notBeforeAt !== null &&
      Math.max(notBeforeAt.getTime(), current.notBeforeAt.getTime()) <=
        now.getTime()
    );
  }
  if (policy === "REVIEW_REQUIRED") {
    // Explicitly reviewed unknown codes only. Missing codes and known
    // permanent, marketing, temporary or repair codes cannot be overridden.
    return (
      current.policy === "REVIEW_REQUIRED" &&
      !!providerFailureCode &&
      !reclassifiableRecoveryRetryCodes.includes(providerFailureCode) &&
      !!repairResolution &&
      repairResolution.disposition === "REVIEW_TEMPORARY" &&
      validResolution(
        repairResolution,
        providerFailureCode,
        failedAt,
        notBeforeAt,
      ) &&
      Math.max(
        notBeforeAt.getTime(),
        failedAt.getTime() +
          config.recoveryDeliveryTemporaryRetryDelayMinutes * MINUTE_MS,
      ) <= now.getTime()
    );
  }
  if (policy !== "REPAIR_REQUIRED" || current.policy !== "REPAIR_REQUIRED")
    return false;
  if (!repairResolution) {
    const verifiedAt = input.automaticRepairResolvedAt;
    return (
      providerFailureCode === "190" &&
      !!verifiedAt &&
      Number.isFinite(verifiedAt.getTime()) &&
      verifiedAt >= failedAt &&
      verifiedAt <= now &&
      notBeforeAt >= verifiedAt &&
      Math.max(
        notBeforeAt.getTime(),
        failedAt.getTime() +
          config.recoveryDeliveryTemporaryRetryDelayMinutes * MINUTE_MS,
      ) <= now.getTime()
    );
  }
  if (
    repairResolution.disposition !== "REPAIR_VERIFIED" ||
    !validResolution(
      repairResolution,
      providerFailureCode,
      failedAt,
      notBeforeAt,
    )
  )
    return false;
  return (
    Math.max(
      notBeforeAt.getTime(),
      failedAt.getTime() +
        config.recoveryDeliveryTemporaryRetryDelayMinutes * MINUTE_MS,
    ) <= now.getTime()
  );
}

function validResolution(
  resolution: RetryRepairEvidence,
  code: string | null,
  failedAt: Date,
  notBeforeAt: Date,
): boolean {
  return (
    resolution.providerFailureCode === code &&
    !!resolution.actorPlatformAdminId.trim() &&
    !!resolution.evidenceReference.trim() &&
    !!resolution.reason.trim() &&
    Number.isFinite(resolution.resolvedAt.getTime()) &&
    resolution.resolvedAt >= failedAt &&
    notBeforeAt >= resolution.resolvedAt
  );
}

/** Only known provider codes can be automatically reclassified when a review
 * intent was originally written with invalid/missing/disabled configuration.
 * Unknown and code-less failures remain in review until authoritative evidence
 * or an explicit authenticated review supplies a safe classification.
 */
export const reclassifiableRecoveryRetryCodes = [
  ...temporaryServiceCodes,
  ...rateLimitCodes,
  ...repairCodes,
  ...noAutomaticRetryCodes,
  "131049",
];
