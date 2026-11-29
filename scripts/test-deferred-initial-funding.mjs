import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isResumableInitialFundingHold,
  isUnusedInitialFunding,
  isUnsubmittedInitialMessage,
} from "../src/domain/deferred-initial-funding.ts";
import {
  InitialMarketingDeferred,
  isRecipientRetryDeferral,
} from "../src/domain/recovery-recipient-retry-window.ts";

const reservation = {
  status: "RESERVED",
  releaseReason: null,
  committedUsageEventId: null,
  compensationUsageEventId: null,
  compensationReason: null,
  compensationDisposition: null,
  compensatedAt: null,
};
const message = {
  status: "PENDING",
  direction: "OUTBOUND",
  senderType: "AUTOMATION",
  providerDispatchKey: null,
  providerDispatchAdmittedAt: null,
  providerDispatchControlRevision: null,
  providerMessageId: null,
  dispatchProviderAccountId: null,
  dispatchProviderPhoneNumberId: null,
  sentAt: null,
  deliveredAt: null,
  readAt: null,
  failedAt: null,
  providerFailureCode: null,
  allowanceBlockId: null,
  deliveryPartCount: 0,
};
const now = new Date("2026-11-28T12:00:00Z");
test("only explicit funding deferral or expiration permits locked re-funding", () => {
  for (const reason of ["marketing-funding-deferred", "reservation-expired"])
    assert.equal(isResumableInitialFundingHold(reason), true);
  for (const reason of [
    "lineage-conflict",
    "reservation-not-reserved",
    "message-not-pre-permit",
    "source-policy-mismatch",
    "paid-period-not-current",
  ])
    assert.equal(isResumableInitialFundingHold(reason), false);
});
test("unused reservation proof accepts reserved or released but not committed or ambiguous", () => {
  assert.ok(isUnusedInitialFunding(reservation));
  assert.ok(isUnusedInitialFunding({ ...reservation, status: "RELEASED" }));
  for (const status of ["COMMITTED", "AMBIGUOUS", "UNKNOWN"])
    assert.equal(isUnusedInitialFunding({ ...reservation, status }), false);
});
for (const field of [
  "releaseReason",
  "committedUsageEventId",
  "compensationUsageEventId",
  "compensationReason",
  "compensationDisposition",
  "compensatedAt",
]) {
  test(`financial evidence ${field} prevents release or reactivation`, () =>
    assert.equal(
      isUnusedInitialFunding({ ...reservation, [field]: "recorded" }),
      false,
    ));
}
test("clean pending outbound automation is pre-provider", () =>
  assert.ok(isUnsubmittedInitialMessage(message)));
for (const [field, value] of Object.entries({
  providerDispatchKey: "permit",
  providerDispatchAdmittedAt: now,
  providerDispatchControlRevision: 0,
  providerMessageId: "wamid",
  dispatchProviderAccountId: "account",
  dispatchProviderPhoneNumberId: "sender",
  sentAt: now,
  deliveredAt: now,
  readAt: now,
  failedAt: now,
  providerFailureCode: "131049",
  allowanceBlockId: "allowance",
  deliveryPartCount: 1,
  status: "FAILED",
  direction: "INBOUND",
  senderType: "HUMAN",
})) {
  test(`message evidence ${field} prevents unused-funding transition`, () =>
    assert.equal(
      isUnsubmittedInitialMessage({ ...message, [field]: value }),
      false,
    ));
}
test("late funding deferral is a resumable scheduling outcome", () => {
  assert.equal(isRecipientRetryDeferral("initial-funding-deferred"), true);
  const defer = new InitialMarketingDeferred(
    { kind: "held", reason: "initial-funding-deferred" },
    now,
  );
  assert.equal(defer.dueAtMs, now.getTime() + 60_000);
});
