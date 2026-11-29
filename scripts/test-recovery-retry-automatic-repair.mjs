import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isAutomaticCredentialRepairEvidence,
  canAutomaticallyReconsiderCredentialFailure,
} from "../src/domain/recovery-retry-automatic-repair.ts";
import {
  isRecoveryRetryPolicyReady,
  reclassifiableRecoveryRetryCodes,
} from "../src/domain/recovery-outreach-retry-policy.ts";
const date = (s) => new Date(`2026-11-28T${s}Z`);
const failedAt = date("10:00:00"),
  changedAt = date("10:10:00"),
  admittedAt = date("10:11:00.100"),
  sentAt = date("10:11:00.700"),
  deliveredAt = date("10:11:00"),
  now = date("10:15:00");
const sender = {
  dispatchProviderAccountId: "account",
  dispatchProviderPhoneNumberId: "sender",
};
const failed = {
  id: "failed",
  providerMessageId: "wamid-failed",
  providerFailureCode: "190",
  ...sender,
  status: "FAILED",
  direction: "OUTBOUND",
  senderType: "AUTOMATION",
  failedAt,
  deliveredAt: null,
  readAt: null,
};
const configuration = { id: "configuration", version: 2, updatedAt: changedAt };
const message = {
  id: "positive",
  providerMessageId: "wamid-positive",
  ...sender,
  direction: "OUTBOUND",
  status: "DELIVERED",
  providerDispatchAdmittedAt: admittedAt,
  sentAt,
  deliveredAt,
  readAt: null,
  failedAt: null,
  providerFailureCode: null,
};
const receipt = {
  id: "receipt",
  providerMessageId: message.providerMessageId,
  providerAccountId: "account",
  providerPhoneNumberId: "sender",
  status: "DELIVERED",
  providerTimestamp: deliveredAt,
  receivedAt: date("10:11:01"),
  partId: null,
};
const evidence = { failed, configuration, message, receipt, now };
const config = {
  recoveryDeliveryTemporaryRetryDelayMinutes: 5,
  recoveryDeliveryRateLimitRetryDelayMinutes: 15,
  recoveryDeliveryMarketingRetryDelayMinutes: 1440,
  recoveryDeliveryMaxRetries: 3,
};
const policy = {
  policy: "REPAIR_REQUIRED",
  providerFailureCode: "190",
  notBeforeAt: now,
  failedAt,
  now,
  config,
  retryOrdinal: 1,
  repairResolution: null,
  automaticRepairResolvedAt: now,
};

test("later positive receipt from exact sender after credential revision is eligible evidence including second granularity", () => {
  assert.equal(isAutomaticCredentialRepairEvidence(evidence), true);
});
test("old or missing configuration and other codes are not automatic repair candidates", () => {
  for (const c of [
    { ...configuration, updatedAt: failedAt },
    { ...configuration, version: 0 },
    { ...configuration, updatedAt: now },
    { ...configuration, id: "" },
  ])
    assert.equal(
      canAutomaticallyReconsiderCredentialFailure(failed, c, now),
      false,
    );
  for (const code of [null, "131049", "131050", "132001", "999999"])
    assert.equal(
      isAutomaticCredentialRepairEvidence({
        ...evidence,
        failed: { ...failed, providerFailureCode: code },
      }),
      false,
    );
});
test("same message, wrong sender, accepted-only, old permit and conflicting evidence never release repair", () => {
  for (const changes of [
    { id: failed.id },
    { providerMessageId: failed.providerMessageId },
    { dispatchProviderAccountId: "other" },
    { dispatchProviderPhoneNumberId: "other" },
    { status: "SENT" },
    { deliveredAt: null },
    { failedAt: deliveredAt },
    { providerFailureCode: "190" },
    { providerDispatchAdmittedAt: changedAt },
    { sentAt: null },
    { direction: "INBOUND" },
  ])
    assert.equal(
      isAutomaticCredentialRepairEvidence({
        ...evidence,
        message: { ...message, ...changes },
      }),
      false,
      JSON.stringify(changes),
    );
});
test("a mismatched, multipart, failed, future or stale receipt is not positive proof", () => {
  for (const changes of [
    { providerMessageId: "other" },
    { providerPhoneNumberId: "other" },
    { providerAccountId: "other" },
    { partId: "part" },
    { status: "FAILED" },
    { providerTimestamp: changedAt },
    { receivedAt: changedAt },
    { providerTimestamp: date("10:16:00") },
    { receivedAt: date("10:16:00") },
  ])
    assert.equal(
      isAutomaticCredentialRepairEvidence({
        ...evidence,
        receipt: { ...receipt, ...changes },
      }),
      false,
      JSON.stringify(changes),
    );
});
test("final policy only accepts verified automatic evidence for exact 190 with all clocks and budgets intact", () => {
  assert.equal(isRecoveryRetryPolicyReady(policy), true);
  for (const changes of [
    { automaticRepairResolvedAt: null },
    { automaticRepairResolvedAt: date("10:16:00") },
    { notBeforeAt: null },
    { providerFailureCode: "132001" },
    { providerFailureCode: "131050" },
    { policy: "REVIEW_REQUIRED" },
    { retryOrdinal: 4 },
    { config: { ...config, recoveryDeliveryMaxRetries: 0 } },
    { config: { ...config, recoveryDeliveryTemporaryRetryDelayMinutes: 16 } },
  ])
    assert.equal(
      isRecoveryRetryPolicyReady({ ...policy, ...changes }),
      false,
      JSON.stringify(changes),
    );
});
test("explicit reviewed unknown temporary failure keeps original code and respects cooldown", () => {
  const review = {
    ...policy,
    policy: "REVIEW_REQUIRED",
    providerFailureCode: "999999",
    automaticRepairResolvedAt: null,
    repairResolution: {
      providerFailureCode: "999999",
      actorPlatformAdminId: "admin",
      evidenceReference: "provider-case",
      reason: "Verified transient failure",
      resolvedAt: now,
      disposition: "REVIEW_TEMPORARY",
    },
  };
  assert.equal(isRecoveryRetryPolicyReady(review), true);
  for (const code of [null, ...reclassifiableRecoveryRetryCodes])
    assert.equal(
      isRecoveryRetryPolicyReady({
        ...review,
        providerFailureCode: code,
        repairResolution: {
          ...review.repairResolution,
          providerFailureCode: code ?? "",
        },
      }),
      false,
    );
  for (const changes of [
    { repairResolution: null },
    {
      repairResolution: {
        ...review.repairResolution,
        disposition: "REVIEW_TERMINAL",
      },
    },
    {
      repairResolution: {
        ...review.repairResolution,
        providerFailureCode: "different",
      },
    },
    {
      repairResolution: {
        ...review.repairResolution,
        disposition: "REPAIR_VERIFIED",
      },
    },
    { policy: "DO_NOT_RETRY" },
    { notBeforeAt: failedAt },
    { config: { ...config, recoveryDeliveryTemporaryRetryDelayMinutes: 16 } },
  ])
    assert.equal(
      isRecoveryRetryPolicyReady({ ...review, ...changes }),
      false,
      JSON.stringify(changes),
    );
});
