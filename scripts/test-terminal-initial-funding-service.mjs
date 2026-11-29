import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Execute the real orchestration with isolated, deterministic database-owner
// adapters. The disposable PostgreSQL suites exercise the actual adapters.
const src = new URL("../src/", import.meta.url).href;
const service = new URL(
  "../src/services/recovery-billing/terminal-initial-funding.ts",
  import.meta.url,
).href;
const stubs = {
  "@prisma/client": `export const Prisma={TransactionIsolationLevel:{Serializable:"Serializable"}};`,
  "../recovery-conversation/recovery-conversation.sql.js": `export async function lockRecoveryContext(tx,id,scope){ return tx.owner.id===id&&tx.owner.shopId===scope.shopId&&tx.owner.recoveryId===scope.recoveryId?tx.owner:null; }`,
  "../recovery-delivery-compensation/lineage.js": `export async function findExactRecoveryReservationSource(tx){ return tx.source; }`,
  "../recovery-delivery-compensation/automated-usage.js": `export async function removeExactAutomatedUsage(tx,shopId,messageId,usage){ if(usage)await tx.removeUsage(usage.id); }`,
  "../recovery-delivery-compensation/reserved.js": `export async function releaseReservedSource(tx){ await tx.release(); }`,
  "./initial-outreach-credit-evidence.js": `export async function readInitialAttempt(tx){return {...tx.attempt,checkoutRecovery:{conversation:{id:tx.owner.id}}};} export async function readInitialMessage(tx){return tx.message;} export async function validateInitialMessageIdentity(tx,scope,attempt,message,requireUsage){if(requireUsage&&!tx.usage)throw new Error("usage missing");return tx.usage;}`,
  "../recovery-delivery-retry/transaction-resilience.js": `export function transactionFailureDetails(){return {};}`,
};
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === service && Object.hasOwn(stubs, specifier))
      return nextResolve(
        `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
        context,
      );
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
const { reconcileTerminalInitialFunding, TerminalInitialFundingCleanup } =
  await import(service);
hook.deregister();

const now = new Date("2026-11-29T00:00:00Z");
const scope = {
  shopId: "shop",
  recoveryId: "recovery",
  conversationId: "conversation",
  outreachAttemptId: "attempt",
};
function fixture({
  deferred = false,
  permit = false,
  terminal = true,
  linked = false,
  noMessage = false,
} = {}) {
  const state = {
    owner: {
      id: scope.conversationId,
      shopId: scope.shopId,
      recoveryId: scope.recoveryId,
    },
    recovery: {
      shopId: scope.shopId,
      status: terminal ? "CANCELLED" : "DETECTED",
      completedAt: null,
      expiredAt: null,
      shop: { platform: "SHOPIFY" },
    },
    attempt: {
      id: scope.outreachAttemptId,
      checkoutRecoveryId: scope.recoveryId,
      sequence: 1,
      trigger: "INITIAL",
      initiatedBy: null,
      status: linked ? "FAILED" : "PENDING",
      sentAt: null,
      outboundMessageId: linked ? "message" : null,
      failureCode: linked ? "PRE_PROVIDER_REFUSED" : null,
      closedAt: linked ? now : null,
      customerRespondedAt: null,
      followUpDueAt: null,
      deliveryRetryIntent: null,
    },
    source: {
      kind: "free",
      reservation: {
        id: "credit",
        status: deferred ? "RELEASED" : "RESERVED",
        marketingDeferredAt: deferred ? now : null,
        releaseReason: null,
        committedUsageEventId: null,
        compensationUsageEventId: null,
        compensationReason: null,
        compensationDisposition: null,
        compensatedAt: null,
      },
    },
    message: noMessage
      ? null
      : {
          id: "message",
          conversationId: scope.conversationId,
          status: linked ? "FAILED" : "PENDING",
          direction: "OUTBOUND",
          senderType: "AUTOMATION",
          providerDispatchKey: permit ? "permit" : null,
          providerDispatchAdmittedAt: permit ? now : null,
          providerDispatchControlRevision: permit ? 0 : null,
          providerMessageId: null,
          dispatchProviderAccountId: null,
          dispatchProviderPhoneNumberId: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          providerFailureCode: null,
          allowanceBlockId: null,
          deliveryRetryIntent: null,
          _count: { deliveryParts: 0 },
        },
    usage:
      noMessage || linked
        ? null
        : {
            id: "usage",
            shopId: scope.shopId,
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
          },
    writes: [],
    releases: 0,
  };
  const database = {
    $transaction: async (work, options) => {
      assert.equal(options.isolationLevel, "Serializable");
      const draft = structuredClone(state);
      const tx = {
        get owner() {
          return draft.owner;
        },
        get source() {
          return draft.source;
        },
        get attempt() {
          return draft.attempt;
        },
        get message() {
          return draft.message;
        },
        get usage() {
          return draft.usage;
        },
        $queryRaw: async () => [{ id: "locked" }],
        checkoutRecovery: { findUniqueOrThrow: async () => draft.recovery },
        recoveryOutreachAttempt: {
          findUnique: async () => draft.attempt,
          updateMany: async ({ data }) => {
            draft.writes.push("attempt");
            Object.assign(draft.attempt, data);
            return { count: 1 };
          },
        },
        merchantConversationSendCommand: { findFirst: async () => null },
        conversationAllowanceBlock: { count: async () => 0 },
        recoveryOutreachRetryIntent: {
          count: async () => 0,
          updateMany: async () => ({ count: 1 }),
        },
        usageEvent: { findUnique: async () => draft.usage },
        conversationMessage: {
          findUnique: async ({ where }) => (where.id ? draft.message : null),
          findFirst: async () =>
            draft.message && !draft.attempt.outboundMessageId
              ? { id: draft.message.id }
              : null,
          update: async ({ data }) => {
            draft.writes.push("message");
            Object.assign(draft.message, data);
          },
        },
        usageReservation: {
          updateMany: async ({ data }) => {
            draft.writes.push("marker");
            Object.assign(draft.source.reservation, data);
            return { count: 1 };
          },
        },
        async release() {
          draft.releases++;
          draft.writes.push("release");
          draft.source.reservation.status = "RELEASED";
        },
        async removeUsage(id) {
          assert.equal(draft.usage.id, id);
          draft.writes.push("usage");
          draft.usage = null;
        },
      };
      const result = await work(tx);
      Object.assign(state, draft);
      return result;
    },
  };
  return {
    state,
    database,
    run: () => reconcileTerminalInitialFunding(database, scope, now),
  };
}

test("terminal prepared funding closes the exact attempt and replays without another release", async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), {
    kind: "cancelled",
    reason: "checkout-cancelled",
    reservationId: "credit",
    released: true,
  });
  assert.deepEqual(f.state.writes, ["message", "usage", "release", "attempt"]);
  assert.equal(f.state.attempt.outboundMessageId, "message");
  assert.equal(f.state.attempt.failureCode, "PRE_PROVIDER_REFUSED");
  assert.equal(f.state.message.failedAt, null);
  assert.equal(f.state.source.reservation.status, "RELEASED");
  assert.deepEqual(await f.run(), {
    kind: "unchanged",
    reason: "already-settled",
  });
  assert.equal(f.state.releases, 1);
});
test("previously released funding clears its marker without restoring capacity again", async () => {
  const f = fixture({ deferred: true });
  assert.equal((await f.run()).released, false);
  assert.deepEqual(f.state.writes, ["message", "usage", "marker", "attempt"]);
  assert.equal(f.state.source.reservation.marketingDeferredAt, null);
  assert.equal(f.state.releases, 0);
});
for (const [name, options, reason] of [
  ["live checkout", { terminal: false }, "recovery-not-terminal"],
  [
    "unknown provider outcome",
    { permit: true },
    "provider-outcome-not-proven-unsent",
  ],
]) {
  test(`${name} never changes message, ledger or reservation`, async () => {
    const f = fixture(options);
    assert.deepEqual(await f.run(), { kind: "held", reason });
    assert.deepEqual(f.state.writes, []);
  });
}
test("missing canonical usage with an unlinked outbound does not prove non-dispatch", async () => {
  const f = fixture();
  f.state.usage = null;
  assert.deepEqual(await f.run(), {
    kind: "held",
    reason: "unlinked-outbound-exists",
  });
  assert.deepEqual(f.state.writes, []);
});
test("a clean unfired claim can be closed without manufacturing a message", async () => {
  const f = fixture({ noMessage: true });
  assert.equal((await f.run()).kind, "cancelled");
  assert.equal(f.state.attempt.status, "CANCELLED");
  assert.deepEqual(f.state.writes, ["release", "attempt"]);
});
test("a previously closed refusal with a stale deferral marker is reconciled", async () => {
  const f = fixture({ linked: true, deferred: true });
  assert.equal((await f.run()).kind, "cancelled");
  assert.equal(f.state.releases, 0);
  assert.deepEqual(f.state.writes, ["marker", "attempt"]);
});
test("bounded scan advances past a failed row and logs the original error", async () => {
  const log = [];
  const queries = [];
  let calls = 0;
  const row = {
    id: "attempt",
    checkoutRecovery: {
      id: scope.recoveryId,
      shopId: scope.shopId,
      conversation: { id: scope.conversationId },
    },
  };
  const db = {
    recoveryOutreachAttempt: {
      findMany: async (query) => {
        queries.push(query);
        return calls++ === 0 ? [row] : [];
      },
    },
    $transaction: async () => {
      throw new Error("database unavailable");
    },
  };
  const service = new TerminalInitialFundingCleanup(db, {
    info() {},
    debug() {},
    error(event, data) {
      log.push({ event, data });
    },
  });
  assert.deepEqual(await service.runPage(1, now), {
    scanned: 1,
    cancelled: 0,
    held: 0,
    unchanged: 0,
    errors: 1,
  });
  assert.equal(log[0].data.sourceError.message, "database unavailable");
  await service.runPage(1, now);
  assert.deepEqual(queries[1].where.id, { gt: "attempt" });
  await service.runPage(1, now);
  assert.equal(queries[2].where.id, undefined);
});
