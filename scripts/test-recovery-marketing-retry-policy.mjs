import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideRecoveryOutreachRetry,
  isTimedRecoveryRetryPolicy,
  timedRecoveryRetryDiscovery,
} from "../src/domain/recovery-outreach-retry-policy.ts";

const failure = new Date("2026-11-28T11:22:39.000Z");
const config = {
  recoveryDeliveryTemporaryRetryDelayMinutes: 5,
  recoveryDeliveryRateLimitRetryDelayMinutes: 15,
  recoveryDeliveryMarketingRetryDelayMinutes: 1440,
  recoveryDeliveryMaxRetries: 3,
};

for (const [ordinal, hours] of [
  [1, 24],
  [2, 48],
  [3, 96],
]) {
  test(`marketing retry ${ordinal} waits ${hours} hours from failure`, () => {
    assert.deepEqual(
      decideRecoveryOutreachRetry("131049", failure, config, ordinal),
      {
        policy: "PROVIDER_POLICY_HOLD",
        notBeforeAt: new Date(failure.getTime() + hours * 3_600_000),
      },
    );
  });
}
test("existing marketing hold is actionable without rewriting its enum", () => {
  assert.equal(
    isTimedRecoveryRetryPolicy("PROVIDER_POLICY_HOLD", "131049"),
    true,
  );
  for (const code of [null, "131050", "131016", "131049 "])
    assert.equal(
      isTimedRecoveryRetryPolicy("PROVIDER_POLICY_HOLD", code),
      false,
    );
  assert.equal(isTimedRecoveryRetryPolicy("AFTER_COOLDOWN", "131016"), true);
  assert.equal(isTimedRecoveryRetryPolicy("AFTER_COOLDOWN", "131049"), false);
  for (const policy of ["REVIEW_REQUIRED", "REPAIR_REQUIRED", "DO_NOT_RETRY"])
    assert.equal(isTimedRecoveryRetryPolicy(policy, "131049"), false);
  assert.deepEqual(timedRecoveryRetryDiscovery(), {
    AND: [
      {
        OR: [
          { policy: "AFTER_COOLDOWN" },
          { policy: "PROVIDER_POLICY_HOLD", providerFailureCode: "131049" },
        ],
      },
    ],
  });
});
test("invalid configuration or dates fail closed", () => {
  for (const settings of [
    null,
    { ...config, recoveryDeliveryMaxRetries: 0 },
    { ...config, recoveryDeliveryMarketingRetryDelayMinutes: 1439 },
  ]) {
    assert.deepEqual(decideRecoveryOutreachRetry("131049", failure, settings), {
      policy: "REVIEW_REQUIRED",
      notBeforeAt: null,
    });
  }
  for (const ordinal of [0, -1, 1.5, Infinity, 1000])
    assert.deepEqual(
      decideRecoveryOutreachRetry("131049", failure, config, ordinal),
      { policy: "REVIEW_REQUIRED", notBeforeAt: null },
    );
});
test("permanent, repair and review classification remains unchanged", () => {
  for (const code of ["131021", "131026", "131050"])
    assert.deepEqual(decideRecoveryOutreachRetry(code, failure, config), {
      policy: "DO_NOT_RETRY",
      notBeforeAt: null,
    });
  assert.equal(
    decideRecoveryOutreachRetry("190", failure, config).policy,
    "REPAIR_REQUIRED",
  );
  assert.equal(
    decideRecoveryOutreachRetry(null, failure, config).policy,
    "REVIEW_REQUIRED",
  );
});
