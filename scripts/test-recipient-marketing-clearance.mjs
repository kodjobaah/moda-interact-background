import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const src = new URL("../src/", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith(src) &&
      specifier.startsWith(".") &&
      specifier.endsWith(".js")
    ) {
      const target = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
      if (target.href.startsWith(src) && existsSync(fileURLToPath(target)))
        return nextResolve(target.href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { readRecipientRetryWindow, lockRecipientRetryWindow } =
  await import("../src/services/recovery-delivery-retry/recipient-window.ts");
hook.deregister();

const now = new Date("2026-11-29T01:00:00Z");
const day = 86_400_000;
const scope = { recipient: "+447400123456", intentId: null, now };
const empty = {
  providerFailureCode: null,
  lastMarketingFailureAt: null,
  storedMarketingNotBeforeAt: null,
  lastRetryAdmittedAt: null,
  lastMarketingRetryAdmittedAt: null,
  lastInitialAdmittedAt: null,
  recoveryDeliveryTemporaryRetryDelayMinutes: 5,
  recoveryDeliveryRateLimitRetryDelayMinutes: 15,
  recoveryDeliveryMarketingRetryDelayMinutes: 1440,
  recoveryDeliveryMaxRetries: 3,
  missingFailureClock: false,
  clearanceEvidenceMessageId: null,
  clearanceEvidenceUsageEventId: null,
  clearanceEvidenceAdmittedAt: null,
  clearanceEvidenceDeliveredAt: null,
  clearanceFailedMessageIds: [],
};
const proven = {
  ...empty,
  lastInitialAdmittedAt: new Date(now.getTime() - 60_000),
  clearanceEvidenceMessageId: "positive",
  clearanceEvidenceUsageEventId: "positive-usage",
  clearanceEvidenceAdmittedAt: new Date(now.getTime() - 60_000),
  clearanceEvidenceDeliveredAt: new Date(now.getTime() - 30_000),
  clearanceFailedMessageIds: ["failed-a", "failed-b"],
};
const open = {
  ...empty,
  lastMarketingFailureAt: new Date(now.getTime() - 60_000),
  storedMarketingNotBeforeAt: new Date(now.getTime() + day - 60_000),
};
const held = (reason) => ({ kind: "held", reason });
function harness(
  rows,
  {
    locked = true,
    isolation = "read committed",
    lockedIds = ["failed-a", "failed-b"],
    inserts = lockedIds,
  } = {},
) {
  let reads = 0;
  const calls = [];
  const db = {
    async $queryRawUnsafe(sql, ...args) {
      if (sql.includes("pg_try_advisory_xact_lock")) {
        calls.push(["lock", args]);
        return [{ locked, isolation }];
      }
      if (sql.includes("WITH candidate AS")) {
        calls.push(["read", args]);
        return [rows[Math.min(reads++, rows.length - 1)]];
      }
      if (sql.includes("FOR KEY SHARE SKIP LOCKED")) {
        calls.push(["targets", args]);
        return lockedIds.map((id) => ({ id }));
      }
      if (
        sql.includes(
          'INSERT INTO whatsapp."RecoveryRecipientMarketingClearance"',
        )
      ) {
        calls.push(["insert", args]);
        return inserts.map((failedMessageId) => ({ failedMessageId }));
      }
      throw new Error("Unexpected statement");
    },
  };
  return { db, calls };
}
test("preflight never persists a proposed clearance", async () => {
  const { db, calls } = harness([proven]);
  assert.deepEqual(await readRecipientRetryWindow(db, scope), {
    kind: "ready",
  });
  assert.deepEqual(calls, [["read", ["447400123456", null, now]]]);
});
test("final permit persists exactly covered failure IDs after a locked reread", async () => {
  const { db, calls } = harness([proven, proven]);
  assert.deepEqual(await lockRecipientRetryWindow(db, scope), {
    kind: "ready",
  });
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["lock", "read", "targets", "read", "insert"],
  );
  assert.deepEqual(calls.at(-1)[1], [
    JSON.stringify(proven.clearanceFailedMessageIds),
    "positive",
    "positive-usage",
    proven.clearanceEvidenceAdmittedAt,
    proven.clearanceEvidenceDeliveredAt,
    now,
  ]);
});
test("no new writes for already closed or never-restricted recipients", async () => {
  const { db, calls } = harness([empty]);
  assert.deepEqual(await lockRecipientRetryWindow(db, scope), {
    kind: "ready",
  });
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["lock", "read"],
  );
});
test("new failure appearing on reread defeats old proof", async () => {
  const { db, calls } = harness([proven, open]);
  assert.deepEqual(await lockRecipientRetryWindow(db, scope), {
    ...held("recipient-retry-cooldown"),
    notBeforeAt: open.storedMarketingNotBeforeAt,
  });
  assert.equal(
    calls.some((c) => c[0] === "insert"),
    false,
  );
});
test("changed proof or failure set requires a new evaluation", async () => {
  for (const changed of [
    { clearanceEvidenceMessageId: "other" },
    { clearanceEvidenceUsageEventId: "other-usage" },
    { clearanceFailedMessageIds: ["failed-a"] },
  ]) {
    const { db, calls } = harness([proven, { ...proven, ...changed }]);
    assert.deepEqual(
      await lockRecipientRetryWindow(db, scope),
      held("recipient-retry-busy"),
    );
    assert.equal(
      calls.some((c) => c[0] === "insert"),
      false,
    );
  }
});
test("contention on another merchant's failure row is a deferral, not a write", async () => {
  const { db, calls } = harness([proven], { lockedIds: ["failed-a"] });
  assert.deepEqual(
    await lockRecipientRetryWindow(db, scope),
    held("recipient-retry-busy"),
  );
  assert.deepEqual(
    calls.map((c) => c[0]),
    ["lock", "read", "targets"],
  );
});
test("advisory contention or incorrect isolation prevents any history evaluation", async () => {
  for (const [options, reason] of [
    [{ locked: false }, "recipient-retry-busy"],
    [{ isolation: "serializable" }, "recipient-retry-evidence-unavailable"],
  ]) {
    const { db, calls } = harness([proven], options);
    assert.deepEqual(await lockRecipientRetryWindow(db, scope), held(reason));
    assert.deepEqual(
      calls.map((c) => c[0]),
      ["lock"],
    );
  }
});
test("missing clocks, malformed proof and self-clearance fail closed", async () => {
  for (const changes of [
    { missingFailureClock: true },
    { clearanceEvidenceDeliveredAt: null },
    { clearanceEvidenceAdmittedAt: new Date(NaN) },
    { clearanceFailedMessageIds: ["positive"] },
    { clearanceFailedMessageIds: ["failed-a", "failed-a"] },
    { clearanceEvidenceUsageEventId: "" },
    { clearanceEvidenceDeliveredAt: new Date(now.getTime() + 1) },
  ]) {
    const { db, calls } = harness([{ ...proven, ...changes }]);
    assert.deepEqual(
      await lockRecipientRetryWindow(db, scope),
      held("recipient-retry-evidence-unavailable"),
    );
    assert.equal(
      calls.some((c) => c[0] === "insert"),
      false,
    );
  }
});
test("retry budget/config remains independent of recipient clearance", async () => {
  const { db, calls } = harness([{ ...proven, recoveryDeliveryMaxRetries: 0 }]);
  assert.deepEqual(
    await lockRecipientRetryWindow(db, { ...scope, intentId: "retry-intent" }),
    held("recipient-retry-evidence-unavailable"),
  );
  assert.equal(
    calls.some((c) => c[0] === "insert"),
    false,
  );
});
test("partial clearance write is an invariant failure, not an admitted send", async () => {
  const { db } = harness([proven, proven], { inserts: ["failed-a"] });
  await assert.rejects(
    () => lockRecipientRetryWindow(db, scope),
    /clearance evidence changed/,
  );
});
