import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateRecipientRetryWindow,
  isRecipientRetryDeferral,
  InitialMarketingDeferred,
} from "../src/domain/recovery-recipient-retry-window.ts";

const config = {
  recoveryDeliveryTemporaryRetryDelayMinutes: 5,
  recoveryDeliveryRateLimitRetryDelayMinutes: 15,
  recoveryDeliveryMarketingRetryDelayMinutes: 1440,
  recoveryDeliveryMaxRetries: 3,
};
const now = new Date("2026-11-28T12:00:00.000Z");
const day = 86_400_000;
const date = (offset) => new Date(now.getTime() + offset);
const empty = {
  providerFailureCode: "131016",
  lastMarketingFailureAt: null,
  storedMarketingNotBeforeAt: null,
  lastRetryAdmittedAt: null,
  lastMarketingRetryAdmittedAt: null,
  lastInitialAdmittedAt: null,
};
const run = (history, settings = config, at = now) =>
  evaluateRecipientRetryWindow({ ...empty, ...history }, settings, at);
const held = (offset) => ({
  kind: "held",
  reason: "recipient-retry-cooldown",
  notBeforeAt: date(offset),
});

test("no recipient history, no additional delay", () =>
  assert.deepEqual(run({}), { kind: "ready" }));
test("a recent marketing failure holds even a different checkout's temporary retry", () => {
  assert.deepEqual(
    run({ lastMarketingFailureAt: date(-day / 2) }),
    held(day / 2),
  );
});
test("a committed marketing permit holds even without an HTTP receipt", () => {
  assert.deepEqual(run({ lastMarketingRetryAdmittedAt: now }), held(day));
});
test("a marketing retry waits after another recovery's ordinary retry admission", () => {
  assert.deepEqual(
    run({ providerFailureCode: "131049", lastRetryAdmittedAt: now }),
    held(day),
  );
});
test("unrelated ordinary retries retain their own timing", () => {
  assert.deepEqual(run({ lastRetryAdmittedAt: now }), { kind: "ready" });
});
test("stored progressive backoff is not shortened by the base delay", () => {
  assert.deepEqual(
    run({
      lastMarketingFailureAt: now,
      storedMarketingNotBeforeAt: date(4 * day),
    }),
    held(4 * day),
  );
});
test("increased configuration delay is respected even for historical failures", () => {
  assert.deepEqual(
    run(
      { lastMarketingFailureAt: date(-day), storedMarketingNotBeforeAt: now },
      { ...config, recoveryDeliveryMarketingRetryDelayMinutes: 2880 },
    ),
    held(day),
  );
});
test("exact deadline is eligible, one millisecond earlier is not", () => {
  assert.deepEqual(run({ lastMarketingFailureAt: date(-day) }), {
    kind: "ready",
  });
  assert.deepEqual(
    run({ lastMarketingFailureAt: date(-day) }, config, date(-1)),
    held(0),
  );
});
test("invalid evidence and below-floor configuration fail closed", () => {
  for (const result of [
    run({ lastMarketingFailureAt: new Date(NaN) }),
    run({}, { ...config, recoveryDeliveryMarketingRetryDelayMinutes: 1439 }),
    run({}, config, new Date(NaN)),
  ])
    assert.deepEqual(result, {
      kind: "held",
      reason: "recipient-retry-evidence-unavailable",
    });
});
test("only recipient deferrals preserve prepared work", () => {
  for (const reason of [
    "recipient-retry-busy",
    "recipient-retry-cooldown",
    "recipient-retry-evidence-unavailable",
  ])
    assert.equal(isRecipientRetryDeferral(reason), true);
  for (const reason of [
    "consent-denied",
    "checkout-completed",
    "sender-assignment-unavailable",
    "duplicate",
  ])
    assert.equal(isRecipientRetryDeferral(reason), false);
});

test("ordinary original outreach has no marketing history spacing", () => {
  assert.deepEqual(
    run({ providerFailureCode: null, lastInitialAdmittedAt: now }),
    { kind: "ready" },
  );
});
test("a previous initial permit extends the recipient restriction for another initial", () => {
  assert.deepEqual(
    run({
      providerFailureCode: null,
      lastMarketingFailureAt: date(-2 * day),
      lastInitialAdmittedAt: now,
    }),
    held(day),
  );
});
test("marketing retry waits after an initial permit from another merchant", () => {
  assert.deepEqual(
    run({ providerFailureCode: "131049", lastInitialAdmittedAt: now }),
    held(day),
  );
});
test("an initial can follow a historical restriction exactly at the latest permit deadline", () => {
  assert.deepEqual(
    run({
      providerFailureCode: null,
      lastMarketingFailureAt: date(-2 * day),
      lastInitialAdmittedAt: date(-day),
    }),
    { kind: "ready" },
  );
  assert.deepEqual(
    run({
      providerFailureCode: null,
      lastMarketingFailureAt: date(-2 * day),
      lastInitialAdmittedAt: date(-day + 1),
    }),
    held(1),
  );
});
test("late refusals carry a bounded next reconsideration time, not a delivery failure", () => {
  assert.equal(
    new InitialMarketingDeferred(
      { kind: "held", reason: "recipient-retry-busy" },
      now,
    ).dueAtMs,
    now.getTime() + 60_000,
  );
  assert.equal(
    new InitialMarketingDeferred(held(4 * day), now).dueAtMs,
    now.getTime() + day,
  );
  assert.equal(
    new InitialMarketingDeferred(held(5_000), now).dueAtMs,
    now.getTime() + 5_000,
  );
});
