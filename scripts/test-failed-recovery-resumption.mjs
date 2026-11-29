import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";

// Resolve only this project's NodeNext domain imports for Node's TS runner.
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
const { canSupersedeFailedRecovery, matchesFailedRecoverySuccessor } =
  await import("../src/domain/failed-recovery-resumption.ts");
const { initialMarketingReconsiderationAt, evaluateRecipientRetryWindow } =
  await import("../src/domain/recovery-recipient-retry-window.ts");
hook.deregister();

const failedAt = new Date("2026-11-28T11:22:39Z");
const activity = new Date("2026-11-28T11:35:00Z");
const initialActivity = new Date("2026-11-28T11:07:28.423Z");
const day = 86_400_000;
const due = new Date(failedAt.getTime() + day);
const fixture = () => ({
  status: "MESSAGE_SENT",
  generation: 1,
  completedAt: null,
  expiredAt: null,
  lastExternalActivityAt: initialActivity,
  conversation: {
    id: "conversation",
    controlMode: "AI",
    inboundVersion: 0,
    lastInboundAt: null,
  },
  outreachAttempts: [
    {
      id: "attempt-1",
      sequence: 1,
      trigger: "INITIAL",
      status: "FAILED",
      initiatedBy: "AUTOMATION",
      customerRespondedAt: null,
      outboundMessage: {
        id: "message-1",
        conversationId: "conversation",
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "FAILED",
        providerMessageId: "wamid-accepted",
        providerFailureCode: "131049",
        failedAt,
        deliveredAt: null,
        readAt: null,
        providerDispatchKey: "permit",
        providerDispatchAdmittedAt: new Date(failedAt.getTime() - 1000),
        providerDispatchControlRevision: 0,
      },
      deliveryRetryIntent: {
        failedAttemptId: "attempt-1",
        failedMessageId: "message-1",
        policy: "PROVIDER_POLICY_HOLD",
        providerFailureCode: "131049",
        expectedGeneration: 1,
        expectedLastExternalActivityAt: initialActivity,
        notBeforeAt: due,
      },
    },
  ],
});

test("renewed basket activity supersedes a confirmed, settled marketing failure", () => {
  assert.equal(canSupersedeFailedRecovery(fixture(), activity), true);
});
test("a DETECTED recovery whose failure preceded finalization can also be superseded", () => {
  assert.equal(
    canSupersedeFailedRecovery({ ...fixture(), status: "DETECTED" }, activity),
    true,
  );
});
test("ordinary temporary failures remain eligible for a fresh generation", () => {
  const f = fixture();
  const a = f.outreachAttempts[0];
  a.outboundMessage.providerFailureCode = "131016";
  a.deliveryRetryIntent.providerFailureCode = "131016";
  a.deliveryRetryIntent.policy = "AFTER_COOLDOWN";
  assert.equal(canSupersedeFailedRecovery(f, activity), true);
});
for (const [name, mutate] of [
  [
    "completed checkout",
    (f) => {
      f.completedAt = activity;
    },
  ],
  [
    "engaged conversation",
    (f) => {
      f.status = "ENGAGED";
    },
  ],
  [
    "human control",
    (f) => {
      f.conversation.controlMode = "HUMAN";
    },
  ],
  [
    "customer response",
    (f) => {
      f.conversation.inboundVersion = 1;
    },
  ],
  [
    "positive receipt",
    (f) => {
      f.outreachAttempts[0].outboundMessage.deliveredAt = failedAt;
    },
  ],
  [
    "uncertain provider outcome",
    (f) => {
      f.outreachAttempts[0].outboundMessage.providerMessageId = null;
    },
  ],
  [
    "missing compensation/retry decision",
    (f) => {
      f.outreachAttempts[0].deliveryRetryIntent = null;
    },
  ],
  [
    "different generation",
    (f) => {
      f.outreachAttempts[0].deliveryRetryIntent.expectedGeneration = 2;
    },
  ],
  [
    "different message",
    (f) => {
      f.outreachAttempts[0].deliveryRetryIntent.failedMessageId = "other";
    },
  ],
  [
    "unresolved repair",
    (f) => {
      f.outreachAttempts[0].deliveryRetryIntent.policy = "REPAIR_REQUIRED";
    },
  ],
  [
    "permanent failure even with a mismatched timed policy",
    (f) => {
      f.outreachAttempts[0].deliveryRetryIntent.policy = "AFTER_COOLDOWN";
      f.outreachAttempts[0].deliveryRetryIntent.providerFailureCode = "131050";
      f.outreachAttempts[0].outboundMessage.providerFailureCode = "131050";
    },
  ],
  [
    "in-flight retry",
    (f) => {
      f.outreachAttempts.push({
        ...f.outreachAttempts[0],
        sequence: 3,
        status: "PENDING",
      });
    },
  ],
  [
    "later checkout watermark",
    (f) => {
      f.lastExternalActivityAt = new Date(activity.getTime() + 1);
    },
  ],
])
  test(`does not supersede ${name}`, () => {
    const f = fixture();
    mutate(f);
    assert.equal(canSupersedeFailedRecovery(f, activity), false);
  });
test("old activity and same failure timestamp are not fresh abandonment", () => {
  assert.equal(canSupersedeFailedRecovery(fixture(), failedAt), false);
  assert.equal(canSupersedeFailedRecovery(fixture(), initialActivity), false);
});
test("only the recorded next generation can resume a cancelled recovery", () => {
  const closed = {
    status: "CANCELLED",
    generation: 1,
    lastExternalActivityAt: activity,
  };
  assert.equal(
    matchesFailedRecoverySuccessor(closed, 2, activity, { nextGeneration: 2 }),
    true,
  );
  assert.equal(
    matchesFailedRecoverySuccessor(closed, 2, initialActivity, {
      nextGeneration: 2,
    }),
    false,
  );
  assert.equal(
    matchesFailedRecoverySuccessor(closed, 3, activity, { nextGeneration: 3 }),
    false,
  );
  assert.equal(
    matchesFailedRecoverySuccessor(closed, 2, activity, null),
    false,
  );
});
test("new initial outreach cannot shorten the previous marketing failure window", () => {
  const history = {
    providerFailureCode: null,
    lastMarketingFailureAt: failedAt,
    storedMarketingNotBeforeAt: due,
    lastRetryAdmittedAt: null,
    lastMarketingRetryAdmittedAt: null,
    lastInitialAdmittedAt: null,
  };
  const config = {
    recoveryDeliveryMarketingRetryDelayMinutes: 1440,
    recoveryDeliveryTemporaryRetryDelayMinutes: 5,
    recoveryDeliveryRateLimitRetryDelayMinutes: 15,
    recoveryDeliveryMaxRetries: 3,
  };
  const held = evaluateRecipientRetryWindow(history, config, activity);
  assert.deepEqual(held, {
    kind: "held",
    reason: "recipient-retry-cooldown",
    notBeforeAt: due,
  });
  assert.equal(
    initialMarketingReconsiderationAt(held, activity),
    due.getTime(),
  );
  assert.deepEqual(evaluateRecipientRetryWindow(history, config, due), {
    kind: "ready",
  });
});
test("unresolved evidence is reconsidered without consuming a provider retry", () => {
  assert.equal(
    initialMarketingReconsiderationAt(
      { kind: "held", reason: "recipient-retry-evidence-unavailable" },
      activity,
    ),
    activity.getTime() + 60_000,
  );
});
test("long cooldowns trigger daily lifecycle rechecks without shortening the provider hold", () => {
  assert.equal(
    initialMarketingReconsiderationAt(
      {
        kind: "held",
        reason: "recipient-retry-cooldown",
        notBeforeAt: new Date(activity.getTime() + 4 * day),
      },
      activity,
    ),
    activity.getTime() + day,
  );
});
