import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const domain = new URL("../src/domain/", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith(domain) &&
      specifier.startsWith("./") &&
      specifier.endsWith(".js")
    ) {
      const target = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
      if (target.href.startsWith(domain) && existsSync(fileURLToPath(target)))
        return nextResolve(target.href, context);
    }
    return nextResolve(specifier, context);
  },
});
const {
  terminalInitialClaimKind,
  terminalInitialFundingReason,
  isUnusedTerminalInitialFunding,
  isProvisionalInitialUsage,
} = await import("../src/domain/terminal-initial-funding.ts");
hook.deregister();

const now = new Date("2026-11-29T00:00:00Z");
const recovery = { status: "DETECTED", completedAt: null, expiredAt: null };
const attempt = {
  id: "attempt",
  sequence: 1,
  trigger: "INITIAL",
  initiatedBy: null,
  status: "PENDING",
  sentAt: null,
  outboundMessageId: null,
  failureCode: null,
  closedAt: null,
  customerRespondedAt: null,
  followUpDueAt: null,
};
const reservation = {
  status: "RESERVED",
  releaseReason: null,
  committedUsageEventId: null,
  compensationUsageEventId: null,
  compensationReason: null,
  compensationDisposition: null,
  compensatedAt: null,
};

test("only terminal recovery status or durable terminal timestamps allow cleanup", () => {
  for (const [status, reason] of [
    ["COMPLETED", "checkout-completed"],
    ["EXPIRED", "checkout-expired"],
    ["CANCELLED", "checkout-cancelled"],
  ])
    assert.equal(terminalInitialFundingReason({ ...recovery, status }), reason);
  for (const status of ["DETECTED", "MESSAGE_SENT", "ENGAGED"])
    assert.equal(terminalInitialFundingReason({ ...recovery, status }), null);
  assert.equal(
    terminalInitialFundingReason({ ...recovery, completedAt: now }),
    "checkout-completed",
  );
  assert.equal(
    terminalInitialFundingReason({ ...recovery, expiredAt: now }),
    "checkout-expired",
  );
});
test("original and physical initial retry claims may be reclaimed", () => {
  for (const status of ["PENDING", "CAPACITY_BLOCKED", "CANCELLED"]) {
    const row = {
      ...attempt,
      status,
      closedAt: status === "CANCELLED" ? now : null,
    };
    assert.equal(terminalInitialClaimKind(row), "unlinked");
    assert.equal(
      terminalInitialClaimKind({
        ...row,
        id: "retry_intent",
        sequence: 3,
        initiatedBy: "AUTOMATION",
      }),
      "unlinked",
    );
  }
});
for (const [field, value] of Object.entries({
  sentAt: now,
  customerRespondedAt: now,
  followUpDueAt: now,
  closedAt: now,
  initiatedBy: "HUMAN",
  failureCode: "WHATSAPP_DELIVERY_FAILED:131049",
  outboundMessageId: "other",
  sequence: 2,
  trigger: "NO_RESPONSE_FOLLOW_UP",
  status: "WAITING_FOR_RESPONSE",
  id: "retry_intent",
})) {
  test(`claim progress ${field} prevents terminal initial cleanup`, () =>
    assert.equal(
      terminalInitialClaimKind({ ...attempt, [field]: value }),
      null,
    ));
}
test("agent and follow-up attempts are not handled by the initial funding owner", () => {
  assert.equal(
    terminalInitialClaimKind({ ...attempt, initiatedBy: "AGENT" }),
    null,
  );
  assert.equal(
    terminalInitialClaimKind({
      ...attempt,
      id: "retry_intent",
      sequence: 4,
      trigger: "NO_RESPONSE_FOLLOW_UP",
    }),
    null,
  );
});
test("a linked refusal is eligible for idempotent reconciliation only with explicit pre-provider evidence", () => {
  const row = {
    ...attempt,
    status: "FAILED",
    outboundMessageId: "message",
    failureCode: "PRE_PROVIDER_REFUSED",
    closedAt: now,
  };
  assert.equal(terminalInitialClaimKind(row), "refused");
  assert.equal(
    terminalInitialClaimKind({ ...row, status: "CANCELLED" }),
    "refused",
  );
  for (const change of [
    { failureCode: "PROVIDER_REJECTED" },
    { closedAt: null },
    { sentAt: now },
    { outboundMessageId: null },
  ])
    assert.equal(terminalInitialClaimKind({ ...row, ...change }), null);
});
test("historical period-close release is recognized but must never be counted as a second release", () => {
  assert.ok(isUnusedTerminalInitialFunding(reservation));
  assert.ok(
    isUnusedTerminalInitialFunding({ ...reservation, status: "RELEASED" }),
  );
  assert.ok(
    isUnusedTerminalInitialFunding({
      ...reservation,
      status: "RELEASED",
      releaseReason: "PERIOD_CLOSED",
    }),
  );
  assert.equal(
    isUnusedTerminalInitialFunding({
      ...reservation,
      releaseReason: "PERIOD_CLOSED",
    }),
    false,
  );
  for (const status of ["COMMITTED", "AMBIGUOUS"])
    assert.equal(
      isUnusedTerminalInitialFunding({ ...reservation, status }),
      false,
    );
});
for (const field of [
  "committedUsageEventId",
  "compensationUsageEventId",
  "compensationReason",
  "compensationDisposition",
  "compensatedAt",
]) {
  test(`financial evidence ${field} prevents cleanup of every source state`, () => {
    assert.equal(
      isUnusedTerminalInitialFunding({ ...reservation, [field]: "recorded" }),
      false,
    );
    assert.equal(
      isUnusedTerminalInitialFunding({
        ...reservation,
        status: "RELEASED",
        releaseReason: "PERIOD_CLOSED",
        [field]: "recorded",
      }),
      false,
    );
  });
}

const usage = {
  shopId: "shop",
  sourceId: "message",
  metric: "OUTBOUND_AUTOMATED_MESSAGE",
  sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
  quantity: 1,
  committedReservation: null,
  compensatedReservation: null,
  correctionOfUsageEventId: null,
  _count: { corrections: 0 },
  shopifyReportState: "NOT_APPLICABLE",
  shopifyIdempotencyKey: null,
};
test("only exact provisional message usage can be removed", () =>
  assert.ok(isProvisionalInitialUsage(usage, "shop")));
for (const [field, value] of Object.entries({
  shopId: "foreign",
  sourceId: null,
  metric: "RECOVERY_CONVERSATION",
  sourceType: "OUTBOUND_AUTOMATED_TERMINAL",
  quantity: 2,
  committedReservation: { id: "credit" },
  compensatedReservation: { id: "credit" },
  correctionOfUsageEventId: "debit",
  _count: { corrections: 1 },
  shopifyReportState: "REPORTED",
  shopifyIdempotencyKey: "submitted",
})) {
  test(`usage evidence ${field} prevents removal`, () =>
    assert.equal(
      isProvisionalInitialUsage({ ...usage, [field]: value }, "shop"),
      false,
    ));
}
