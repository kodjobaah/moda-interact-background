import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isRecoveryRetryPolicyReady,
  actionableRecoveryRetryDiscovery,
} from "../src/domain/recovery-outreach-retry-policy.ts";

const failedAt = new Date("2026-11-28T10:00:00Z");
const resolvedAt = new Date("2026-11-28T10:01:00Z");
const now = new Date("2026-11-28T10:05:00Z");
const config = {
  recoveryDeliveryTemporaryRetryDelayMinutes: 5,
  recoveryDeliveryRateLimitRetryDelayMinutes: 15,
  recoveryDeliveryMarketingRetryDelayMinutes: 1440,
  recoveryDeliveryMaxRetries: 3,
};
const repairResolution = {
  providerFailureCode: "190",
  actorPlatformAdminId: "admin",
  evidenceReference: "incident-1",
  reason: "Replacement credentials validated",
  resolvedAt,
  disposition: "REPAIR_VERIFIED",
};
const input = {
  policy: "REPAIR_REQUIRED",
  providerFailureCode: "190",
  notBeforeAt: resolvedAt,
  repairResolution,
  failedAt,
  now,
  config,
  retryOrdinal: 1,
};

test("repair release requires matching durable evidence and current cooldown", () => {
  assert.equal(isRecoveryRetryPolicyReady(input), true);
  for (const changes of [
    { repairResolution: null },
    { notBeforeAt: null },
    { providerFailureCode: "132001" },
    { now: new Date(now.getTime() - 1) },
    { notBeforeAt: failedAt },
    { repairResolution: { ...repairResolution, reason: " " } },
    {
      repairResolution: {
        ...repairResolution,
        resolvedAt: new Date(failedAt.getTime() - 1),
      },
    },
  ])
    assert.equal(isRecoveryRetryPolicyReady({ ...input, ...changes }), false);
});
test("repair evidence cannot override permanent, unknown, or marketing failures", () => {
  for (const code of [
    "131021",
    "131026",
    "131050",
    "131049",
    "999999",
    "131016",
    null,
  ]) {
    assert.equal(
      isRecoveryRetryPolicyReady({
        ...input,
        providerFailureCode: code,
        repairResolution: {
          ...repairResolution,
          providerFailureCode: code ?? "",
        },
      }),
      false,
    );
  }
  for (const policy of [
    "REVIEW_REQUIRED",
    "DO_NOT_RETRY",
    "AFTER_COOLDOWN",
    "PROVIDER_POLICY_HOLD",
  ])
    assert.equal(isRecoveryRetryPolicyReady({ ...input, policy }), false);
});
test("repair release cannot override runtime limits or an extended cooldown", () => {
  for (const changes of [
    { config: null },
    { config: { ...config, recoveryDeliveryMaxRetries: 0 } },
    { retryOrdinal: 4 },
    { retryOrdinal: 0 },
    { config: { ...config, recoveryDeliveryTemporaryRetryDelayMinutes: 6 } },
  ])
    assert.equal(isRecoveryRetryPolicyReady({ ...input, ...changes }), false);
});
test("existing timed decisions retain their delay and marketing retry ordinal", () => {
  const timed = {
    ...input,
    policy: "AFTER_COOLDOWN",
    providerFailureCode: "131016",
    repairResolution: null,
    notBeforeAt: now,
  };
  assert.equal(isRecoveryRetryPolicyReady(timed), true);
  const marketing = {
    ...timed,
    policy: "PROVIDER_POLICY_HOLD",
    providerFailureCode: "131049",
    retryOrdinal: 2,
    notBeforeAt: new Date(failedAt.getTime() + 24 * 3600_000),
    now: new Date(failedAt.getTime() + 48 * 3600_000),
  };
  assert.equal(isRecoveryRetryPolicyReady(marketing), true);
  assert.equal(
    isRecoveryRetryPolicyReady({
      ...marketing,
      now: new Date(marketing.now.getTime() - 1),
    }),
    false,
  );
});
test("discovery only admits existing timed policies and audited repair intents", () => {
  assert.deepEqual(actionableRecoveryRetryDiscovery(), {
    AND: [
      {
        OR: [
          { policy: "AFTER_COOLDOWN" },
          { policy: "PROVIDER_POLICY_HOLD", providerFailureCode: "131049" },
          { policy: "REPAIR_REQUIRED", repairResolution: { isNot: null } },
          {
            policy: "REPAIR_REQUIRED",
            providerFailureCode: "190",
            automaticRepairEvidence: { some: {} },
          },
          {
            policy: "REVIEW_REQUIRED",
            repairResolution: { is: { disposition: "REVIEW_TEMPORARY" } },
          },
        ],
      },
    ],
  });
});
