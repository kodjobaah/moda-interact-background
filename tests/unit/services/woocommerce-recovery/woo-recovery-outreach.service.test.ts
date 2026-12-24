import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(
  "../../../../src/services/platform-configuration/consumers.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../../src/services/platform-configuration/consumers.js")
      >();
    const { DELIVERY_CONTINUITY_DEFAULTS } =
      await import("../../../../src/services/platform-configuration/delivery-continuity-policy.js");
    const { RECOVERY_EXECUTION_DEFAULTS } =
      await import("../../../../src/services/platform-configuration/contracts.js");
    return {
      ...actual,
      readDeliveryContinuityPolicy: vi.fn(
        async () => DELIVERY_CONTINUITY_DEFAULTS,
      ),
      readRecoveryExecutionPolicy: vi.fn(
        async () => RECOVERY_EXECUTION_DEFAULTS,
      ),
    };
  },
);
import { OutboundPreparationRetryError } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/contracts.js";
import { classifyRefusal } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/delivery-outcome.js";
import * as approval from "../../../../src/services/manual-recovery-approval.service.js";
import { readFileSync } from "node:fs";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import type { RecoveryBillingAdmission } from "../../../../src/services/recovery-billing.service.js";
import type { RecoveryPolicySnapshot } from "../../../../src/services/recovery-policy.service.js";
import type { WooRecoveryConsentSnapshot } from "../../../../src/services/woocommerce-recovery-consent.service.js";
import {
  WooRecoveryOutreachService,
  type WooInitialAttempt,
  type WooOutreachDependencies,
  type WooOutreachRecovery,
} from "../../../../src/services/woocommerce-recovery/woo-recovery-outreach.service.js";

const snapshot: WooRecoveryConsentSnapshot = {
  shopId: "woo-shop",
  installationId: "installation",
  credentialVersion: 1,
  customerId: "customer",
  customerPhoneId: "phone-id",
  canonicalRecipient: "447000111222",
  consentRevision: 3n,
  consentDecisionSequence: 3n,
  noContactRevision: 0n,
};
const policy = {
  recoveryDelayMinutes: 30,
  recoveryOfferMode: "NONE",
  authorisedDiscountIds: [],
  fixedDiscountId: null,
  offerSnapshot: null,
  followUpEnabled: true,
  followUpDelayMinutes: 15,
  source: "MERCHANT",
} as RecoveryPolicySnapshot;
const template = {
  name: "woo_checkout_recovery",
  languageCode: "en_GB",
  canonicalLanguageTag: "en-GB",
  verifiedCategory: "MARKETING" as const,
  admissionToken: {
    shopId: "woo-shop",
    checkoutRecoveryId: "recovery",
    outreachAttemptId: "attempt-1",
    generation: 1,
    fingerprint: "fingerprint",
    mode: "NONE" as const,
    authorisedDiscountIds: [],
    priceReconciliation: null,
    sourceFence: null,
  },
};

function makeFixture() {
  let recovery: WooOutreachRecovery = {
    id: "recovery",
    shopId: "woo-shop",
    checkoutToken: "exact-checkout-key",
    customerId: "customer",
    status: "DETECTED",
    completedAt: null,
    shop: { platform: "WOOCOMMERCE", status: "ACTIVE" },
  };
  let attempt: WooInitialAttempt | null = null;
  let initialCreates = 0;
  let recipient = "+447000111222";
  let terminal: Awaited<ReturnType<WooOutreachDependencies["orders"]["read"]>> =
    { kind: "none-observed" };
  const messages = new Map<
    string,
    {
      id: string;
      status: string;
      conversationId: string;
      sentAt: Date | null;
      providerFailureCode?: string;
    }
  >();
  const logs: Array<{
    level: string;
    event: string;
    data: Record<string, unknown>;
  }> = [];
  let tail: Promise<unknown> = Promise.resolve();
  const admission = {
    kind: "purchased",
    sourceKey: "woo-reservation-1",
    policy: { shopId: "woo-shop" },
  } as RecoveryBillingAdmission;
  const release = vi.fn(async () => undefined);
  const compensate = vi.fn(async () => undefined);
  const committed = vi.fn(async () => undefined);
  let settlementOutcome: import("../../../../src/services/woocommerce-recovery/woo-resumed-outreach-settlement.adapter.js").WooResumedAttemptSettlement =
    { kind: "cancelled" };
  const hasResumedHistory = vi.fn(async () => true);
  const findSettleableAttempts = vi.fn(async () => (attempt ? [attempt] : []));
  const cancelIfPrePermit = vi.fn(async () => settlementOutcome);
  const releaseReservedCredit = vi.fn(async () => undefined);
  const reconcileRecorded = vi.fn(async () => undefined);
  const reconcileInitialNonDelivery = vi.fn(async () => undefined);
  const inspectInitialOutreachAdmission = vi
    .fn()
    .mockResolvedValue({ kind: "absent" });
  const admit = vi.fn(async () => ({ kind: "admitted" as const, admission }));
  const revalidateBeforeProvider = vi.fn(async () => ({
    kind: "admitted" as const,
    admission,
  }));
  const enqueue = vi.fn(async () => undefined);
  const existing = vi.fn(async (key: string) => messages.get(key) ?? null);
  const send = vi.fn(async (input: { idempotencyKey: string }) => {
    messages.set(input.idempotencyKey, {
      id: "message",
      conversationId: "conversation",
      status: "SENT",
      sentAt: new Date("2026-10-24T01:00:00Z"),
    });
    return { kind: "admitted" as const };
  });
  const finalize = vi.fn(async () => {
    attempt = {
      ...attempt!,
      status: "WAITING_FOR_RESPONSE",
      sentAt: new Date("2026-10-24T01:00:00Z"),
      outboundMessageId: "message",
      followUpDueAt: null,
    };
    recovery = { ...recovery, status: "MESSAGE_SENT" };
    return {
      kind: "finalized" as const,
      outboundMessageId: "message",
      sentAt: new Date("2026-10-24T01:00:00Z"),
    };
  });
  const markFailed = vi.fn(async () => {
    attempt = { ...attempt!, status: "FAILED" };
  });
  const consent = vi.fn(
    async (input: { expected?: WooRecoveryConsentSnapshot }) => ({
      status: "ALLOWED" as const,
      snapshot: input.expected ?? snapshot,
      customerPhoneId: snapshot.customerPhoneId,
      canonicalRecipient: snapshot.canonicalRecipient,
      consentRevision: snapshot.consentRevision,
      noContactRevision: snapshot.noContactRevision,
    }),
  );
  const select = vi.fn(async () => ({ kind: "selected" as const, template }));
  const validateAdmission = vi.fn(async () => true);
  const deps: WooOutreachDependencies = {
    admitInitialOutreach: vi.fn().mockResolvedValue("admitted"),
    logger: {
      child: () => ({
        info: (event: string, data: Record<string, unknown>) =>
          logs.push({ level: "info", event, data }),
        warn: (event: string, data: Record<string, unknown>) =>
          logs.push({ level: "warn", event, data }),
        error: (event: string, data: Record<string, unknown>) =>
          logs.push({ level: "error", event, data }),
      }),
    } as unknown as WooOutreachDependencies["logger"],
    coordinator: {
      withCheckoutLock: async <T>(
        _ref: unknown,
        run: () => Promise<T>,
      ): Promise<T> => {
        // A fenced checkout lock: the factory never asserts that the old 10s
        // lease is sufficient. Even here provider admission is idempotent.
        const operation = tail.then(run, run);
        tail = operation.then(
          () => undefined,
          () => undefined,
        );
        return operation;
      },
    },
    orders: { read: async () => terminal },
    recoveries: {
      get: async () => recovery,
      currentRecipient: async () => recipient,
    },
    attempts: {
      findInitial: async () => attempt,
      getOrCreateInitial: async ({ recipient: to }) => {
        if (!attempt) {
          initialCreates += 1;
          attempt = {
            id: "attempt-1",
            sequence: 1,
            status: "PENDING",
            recipient: to,
            sentAt: null,
            outboundMessageId: null,
            followUpDueAt: null,
          };
        }
        return attempt;
      },
      markFailed,
      setCapacityBlocked: vi.fn(async (_attemptId, blocked) => {
        if (attempt) {
          attempt.status = blocked ? "CAPACITY_BLOCKED" : "PENDING";
        }
      }),
    },
    consent: {
      evaluateStoredRecipient: consent,
    } as unknown as WooOutreachDependencies["consent"],
    policies: { resolve: async () => policy },
    templates: { select, validateAdmission },
    conversations: { getOrCreate: async () => ({ id: "conversation" }) },
    senders: { allocate: vi.fn(async () => ({ kind: "assigned" as const })) },
    billing: {
      revalidateExistingInitialOutreach: vi
        .fn()
        .mockResolvedValue({ kind: "absent" }),
      resumePreparedInitialOutreach: vi.fn().mockResolvedValue({
        kind: "blocked",
        reason: "reservation-in-flight",
      }),
      resumeUnpreparedInitialOutreach: vi.fn().mockResolvedValue({
        kind: "blocked",
        reason: "reservation-in-flight",
      }),
      admit,
      revalidateBeforeProvider,
      releaseBeforeProvider: release,
      commitSuccessfulInitiation: committed,
    } as unknown as WooOutreachDependencies["billing"],
    providerFailure: {
      compensate,
      reconcileRecorded,
      reconcileInitialNonDelivery,
    },
    resumedSettlement: {
      hasResumedHistory,
      findSettleableAttempts,
      cancelIfPrePermit,
      releaseReservedCredit,
    },
    sender: {
      sendInitial:
        send as unknown as WooOutreachDependencies["sender"]["sendInitial"],
      findExistingAdmission: existing,
      inspectInitialOutreachAdmission,
    },
    finalize: {
      confirmed: finalize,
      ensureScheduledFollowUp: vi.fn(async () => {}),
    },
    enqueue: { initial: enqueue },
  };
  return {
    service: new WooRecoveryOutreachService(deps),
    deps,
    logs,
    admission,
    send,
    admit,
    revalidateBeforeProvider,
    release,
    compensate,
    committed,
    finalize,
    consent,
    select,
    enqueue,
    existing,
    markFailed,
    messages,
    validateAdmission,
    inspectInitialOutreachAdmission,
    reconcileInitialNonDelivery,
    hasResumedHistory,
    findSettleableAttempts,
    cancelIfPrePermit,
    releaseReservedCredit,
    reconcileRecorded,
    setSettlementOutcome(value: typeof settlementOutcome) {
      settlementOutcome = value;
    },
    get attempt() {
      return attempt;
    },
    get initialCreates() {
      return initialCreates;
    },
    setRecipient(value: string) {
      recipient = value;
    },
    setRecovery(value: Partial<WooOutreachRecovery>) {
      recovery = { ...recovery, ...value };
    },
    setTerminal(value: typeof terminal) {
      terminal = value;
    },
    setAttempt(value: WooInitialAttempt) {
      attempt = value;
    },
  };
}

function sharedLogger(f: ReturnType<typeof makeFixture>) {
  const records: unknown[] = [];
  const logger = createLogger({
    serviceName: "moda-recovery-worker",
    environment: "test",
    sink: (record) => records.push(JSON.parse(JSON.stringify(record))),
  });
  return {
    records,
    service: new WooRecoveryOutreachService({ ...f.deps, logger }),
  };
}

it("holds a queued recovery before offer preparation and resumes after approval", async () => {
  const f = makeFixture();
  vi.mocked(f.deps.admitInitialOutreach)
    .mockResolvedValueOnce("awaiting-approval")
    .mockResolvedValueOnce("admitted");
  await f.service.enqueueInitial("recovery-1");
  expect(f.deps.enqueue.initial).toHaveBeenCalledOnce();
  expect(f.deps.admitInitialOutreach).not.toHaveBeenCalled();

  await expect(f.service.processInitial("recovery-1")).resolves.toEqual({
    kind: "suppressed",
    reason: "awaiting-manual-approval",
  });
  expect(f.deps.templates.select).not.toHaveBeenCalled();
  expect(f.deps.billing.admit).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();

  await expect(f.service.processInitial("recovery-1")).resolves.toMatchObject({
    kind: "sent",
  });
  expect(f.deps.templates.select).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledOnce();
});

describe("ARCH-048-BACKGROUND-004 WooRecoveryOutreachService", () => {
  it("holds at the lifetime cap, rechecks after approval, and can retry with purchased funding", async () => {
    const held = vi
      .spyOn(approval, "holdForLifetimeDailyCap")
      .mockResolvedValue();
    const f = makeFixture();
    vi.mocked(f.deps.billing.admit)
      .mockResolvedValueOnce({
        kind: "blocked",
        reason: "daily-lifetime-cap-reached",
      })
      .mockResolvedValueOnce({
        kind: "blocked",
        reason: "daily-lifetime-cap-reached",
      });

    await expect(f.service.processInitial("recovery-1")).resolves.toMatchObject(
      {
        kind: "deferred",
        reason: "daily-lifetime-cap-reached",
      },
    );
    expect(held).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();

    vi.mocked(f.deps.admitInitialOutreach).mockResolvedValueOnce(
      "awaiting-approval",
    );
    await expect(f.service.processInitial("recovery-1")).resolves.toMatchObject(
      {
        kind: "suppressed",
        reason: "awaiting-manual-approval",
      },
    );
    expect(f.deps.billing.admit).toHaveBeenCalledOnce();

    await expect(f.service.processInitial("recovery-1")).resolves.toMatchObject(
      {
        kind: "deferred",
        reason: "daily-lifetime-cap-reached",
      },
    );
    expect(held).toHaveBeenCalledTimes(2);
    expect(f.send).not.toHaveBeenCalled();

    await expect(f.service.processInitial("recovery-1")).resolves.toMatchObject(
      { kind: "sent" },
    );
    expect(f.deps.billing.admit).toHaveBeenCalledTimes(3);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it("records credit exhaustion and clears the block when credit can be reserved", async () => {
    const f = makeFixture();
    vi.mocked(f.deps.billing.admit).mockResolvedValueOnce({
      kind: "blocked",
      reason: "capacity-exhausted",
    });

    await expect(f.service.processInitial("recovery-1")).resolves.toMatchObject(
      {
        kind: "deferred",
        reason: "capacity-exhausted",
      },
    );
    expect(f.attempt?.status).toBe("CAPACITY_BLOCKED");
    expect(f.send).not.toHaveBeenCalled();

    await f.service.processInitial("recovery-1");
    expect(f.deps.attempts.setCapacityBlocked).toHaveBeenLastCalledWith(
      "attempt-1",
      false,
    );
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("holds an unassigned initial attempt before credits or Meta and retries its identity", async () => {
    const f = makeFixture();
    f.deps.senders.allocate = vi.fn(async () => ({ kind: "held" as const }));
    expect(await f.service.processInitial("recovery")).toMatchObject({
      kind: "deferred",
      reason: "sender-inventory-unavailable",
    });
    expect(await f.service.processInitial("recovery")).toMatchObject({
      kind: "deferred",
      reason: "sender-inventory-unavailable",
    });
    expect(f.initialCreates).toBe(1);
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(["production", "development", "test"])(
    "enqueues and sends eligible Woo initial outreach in %s without a platform opt-in",
    async (environment) => {
      vi.stubEnv("NODE_ENV", environment);
      vi.stubEnv("MODA_WOO_TEST_OUTBOUND", undefined);
      try {
        // All provider, queue and persistence ports are injected in-memory mocks.
        const f = makeFixture();
        expect(await f.service.enqueueInitial("recovery")).toEqual({
          kind: "queued",
          attemptId: "attempt-1",
        });
        expect(await f.service.processInitial("recovery")).toEqual({
          kind: "sent",
          attemptId: "attempt-1",
        });
        expect(await f.service.processInitial("recovery")).toEqual({
          kind: "already-initialized",
          attemptId: "attempt-1",
        });
        expect(f.initialCreates).toBe(1);
        expect(f.enqueue).toHaveBeenCalledOnce();
        expect(f.admit).toHaveBeenCalledOnce();
        expect(f.send).toHaveBeenCalledOnce();
        expect(f.finalize).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("never routes a non-Woo recovery to the sender", async () => {
    const f = makeFixture();
    f.setRecovery({ shop: { platform: "SHOPIFY", status: "ACTIVE" } });
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "suppressed",
      reason: "woo-recovery-unavailable",
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it("requeues the same committed initial attempt when BullMQ deleted the old job", async () => {
    const f = makeFixture();
    expect(await f.service.enqueueInitial("recovery")).toEqual({
      kind: "queued",
      attemptId: "attempt-1",
    });
    expect(await f.service.enqueueInitial("recovery")).toEqual({
      kind: "queued",
      attemptId: "attempt-1",
    });
    expect(f.initialCreates).toBe(1);
    expect(f.enqueue).toHaveBeenCalledTimes(2);
    expect(f.enqueue).toHaveBeenNthCalledWith(2, "recovery", "attempt-1");
    expect(f.admit).not.toHaveBeenCalled();
  });

  it("rethrows queue-publication failure and retries the existing attempt", async () => {
    const f = makeFixture();
    f.enqueue.mockRejectedValueOnce(new Error("redis unavailable"));
    await expect(f.service.enqueueInitial("recovery")).rejects.toThrow(
      "redis unavailable",
    );
    expect(f.initialCreates).toBe(1);
    expect(await f.service.enqueueInitial("recovery")).toMatchObject({
      kind: "queued",
      attemptId: "attempt-1",
    });
    expect(f.initialCreates).toBe(1);
    expect(
      f.logs.find((x) => x.event === "woocommerce.recovery.outreach.failed")
        ?.data.stage,
    ).toBe("enqueue-initial");
  });

  it.each(["order-placed", "order-paid", "order-cancelled"] as const)(
    "suppresses observed %s before credits and Meta",
    async (kind) => {
      const f = makeFixture();
      f.setTerminal({ kind, orderId: "order-1" });
      expect(await f.service.processInitial("recovery")).toEqual({
        kind: "suppressed",
        reason: "observed-order-terminal",
      });
      expect(f.admit).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    },
  );

  it("defers ambiguous order evidence without assuming Woo is unpaid", async () => {
    const f = makeFixture();
    f.setTerminal({ kind: "ambiguous", reason: "conflicting" });
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "deferred",
      reason: "order-evidence-ambiguous",
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each(["NOT_AUTHORISED", "AMBIGUOUS"] as const)(
    "blocks current revoked/STOP/ambiguous Woo consent (%s)",
    async (status) => {
      const f = makeFixture();
      f.consent.mockResolvedValue({
        status,
        reason: "LOCAL_NO_CONTACT",
      } as never);
      const result = await f.service.processInitial("recovery");
      expect(result.kind).toBe(
        status === "AMBIGUOUS" ? "deferred" : "suppressed",
      );
      expect(f.admit).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
    },
  );

  it("propagates stored-consent failures rather than acknowledging a deferred send", async () => {
    const f = makeFixture();
    f.consent.mockRejectedValueOnce(new Error("db timeout"));
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "db timeout",
    );
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.logs.at(-1)?.level).toBe("error");
  });

  it("treats unavailable Woo stored consent as a retryable thrown failure", async () => {
    const f = makeFixture();
    f.consent.mockResolvedValueOnce({
      status: "UNAVAILABLE",
      reason: "CONSENT_READ_FAILED",
    } as never);
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "WOO_CONSENT_READ_UNAVAILABLE",
    );
    expect(f.admit).not.toHaveBeenCalled();
  });

  it("requires verified Marketing template before reserving credits", async () => {
    const f = makeFixture();
    f.select.mockResolvedValue({
      kind: "unavailable",
      reason: "not-marketing",
    } as never);
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "suppressed",
      reason: "marketing-template-unavailable",
    });
    expect(f.admit).not.toHaveBeenCalled();
  });

  it.each([
    "PROVIDER_UNAVAILABLE",
    "NO_APPROVED_ASSIGNMENT",
    "MEDIA_NOT_READY",
  ])(
    "defers %s before billing and reuses the initial attempt",
    async (reason) => {
      const f = makeFixture();
      f.select.mockResolvedValueOnce({ kind: "unavailable", reason } as never);
      expect(await f.service.processInitial("recovery")).toEqual({
        kind: "preparation-deferred",
        reason,
        dueAtMs: expect.any(Number),
      });
      expect(f.admit).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(await f.service.processInitial("recovery")).toEqual({
        kind: "sent",
        attemptId: "attempt-1",
      });
      expect(f.admit).toHaveBeenCalledOnce();
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.initialCreates).toBe(1);
      expect(f.select).toHaveBeenLastCalledWith(
        "woo-shop",
        "recovery",
        "attempt-1",
        expect.anything(),
      );
    },
  );

  it.each([
    "free",
    "paid",
    "lifetime-free",
    "purchased",
    "promotional",
  ] as const)(
    "passes existing %s bucket/source attribution to guarded send and finalization",
    async (kind) => {
      const f = makeFixture();
      f.admission.kind = kind;
      const result = await f.service.processInitial("recovery");
      expect(result).toEqual({ kind: "sent", attemptId: "attempt-1" });
      expect(f.select).toHaveBeenCalledWith(
        "woo-shop",
        "recovery",
        "attempt-1",
        policy,
      );
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.send).toHaveBeenCalledWith(
        expect.objectContaining({
          attemptId: "attempt-1",
          idempotencyKey: "recovery-outreach:attempt-1",
          recoveryCreditSourceKey: "woo-reservation-1",
          template: expect.objectContaining({ verifiedCategory: "MARKETING" }),
          consent: snapshot,
        }),
      );
      expect(f.finalize).toHaveBeenCalledWith(
        expect.objectContaining({
          recovery: expect.objectContaining({ id: "recovery" }),
          attempt: expect.objectContaining({ id: "attempt-1" }),
          message: expect.objectContaining({ id: "message" }),
        }),
      );
      expect(await f.service.processInitial("recovery")).toEqual({
        kind: "already-initialized",
        attemptId: "attempt-1",
      });
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(f.admit).toHaveBeenCalledTimes(1);
    },
  );

  it("sends approved neutral fallback through the guarded sender without offer-source admission", async () => {
    const f = makeFixture();
    const { admissionToken: _admissionToken, ...neutralTemplate } = template;
    f.select.mockResolvedValueOnce({
      kind: "selected",
      template: neutralTemplate,
    } as never);

    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "sent",
      attemptId: "attempt-1",
    });
    expect(f.send).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "recovery-outreach:attempt-1",
        template: expect.not.objectContaining({
          admissionToken: expect.anything(),
        }),
      }),
    );
    expect(f.validateAdmission).not.toHaveBeenCalled();
    expect(f.finalize).toHaveBeenCalledOnce();
  });

  it("prevents duplicate irreversible sends even under concurrent job replay", async () => {
    const f = makeFixture();
    const [a, b] = await Promise.all([
      f.service.processInitial("recovery"),
      f.service.processInitial("recovery"),
    ]);
    expect([a.kind, b.kind]).toEqual(["sent", "already-initialized"]);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.initialCreates).toBe(1);
  });

  it("reconciles a committed provider send even if order payment arrived afterwards", async () => {
    const f = makeFixture();
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.messages.set("recovery-outreach:attempt-1", {
      id: "message",
      status: "SENT",
      sentAt: new Date("2026-10-23T12:00:00Z"),
      conversationId: "conversation",
    });
    f.setTerminal({ kind: "order-paid", orderId: "order-1" });
    f.setRecovery({
      status: "COMPLETED",
      completedAt: new Date("2026-10-24T01:00:00Z"),
    });
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "already-initialized",
      attemptId: "attempt-1",
    });
    expect(f.finalize).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  });

  it("blocks retries of a PENDING durable provider message instead of a second Meta request", async () => {
    const f = makeFixture();
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.messages.set("recovery-outreach:attempt-1", {
      id: "message",
      status: "PENDING",
      sentAt: null,
      conversationId: "conversation",
    });
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "WOO_INITIAL_PROVIDER_OUTCOME_UNCERTAIN",
    );
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("releases a rejected pre-permit send but keeps sequence one retryable", async () => {
    const f = makeFixture();
    f.send.mockResolvedValueOnce({
      kind: "suppressed",
      reason: "conversation-invalid",
    } as never);
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "suppressed",
      reason: "final-send-denied",
    });
    expect(f.release).toHaveBeenCalledWith(f.admission);
    expect(f.markFailed).not.toHaveBeenCalled();
    expect(f.attempt?.status).toBe("PENDING");
    expect(f.finalize).not.toHaveBeenCalled();
    expect(await f.service.enqueueInitial("recovery")).toEqual({
      kind: "queued",
      attemptId: "attempt-1",
    });
    expect(f.initialCreates).toBe(1);
  });

  it("reconciles duplicate admission with durable SENT evidence instead of another send", async () => {
    const f = makeFixture();
    f.send.mockImplementationOnce(async () => {
      f.messages.set("recovery-outreach:attempt-1", {
        id: "message",
        conversationId: "conversation",
        status: "SENT",
        sentAt: new Date(),
      });
      return { kind: "suppressed", reason: "duplicate" } as never;
    });
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "already-initialized",
      attemptId: "attempt-1",
    });
    expect(f.finalize).toHaveBeenCalledOnce();
    expect(f.release).not.toHaveBeenCalled();
  });

  it("keeps an unknown provider timeout visible and never blindly retries", async () => {
    const f = makeFixture();
    f.send.mockImplementationOnce(async () => {
      f.messages.set("recovery-outreach:attempt-1", {
        id: "message",
        conversationId: "conversation",
        status: "PENDING",
        sentAt: null,
      });
      throw new Error("provider timeout containing +447000111222");
    });
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "provider timeout",
    );
    expect(f.compensate).toHaveBeenCalledWith(f.admission, expect.any(Error));
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "WOO_INITIAL_PROVIDER_OUTCOME_UNCERTAIN",
    );
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.logs)).not.toContain("+447000111222");
    expect(JSON.stringify(f.logs)).toContain(
      "provider timeout containing [REDACTED_PHONE]",
    );
  });

  it("does not compensate a provider-confirmed send even when a sender exception surfaces", async () => {
    const f = makeFixture();
    f.send.mockImplementationOnce(async () => {
      f.messages.set("recovery-outreach:attempt-1", {
        id: "message",
        conversationId: "conversation",
        status: "SENT",
        sentAt: new Date(),
      });
      throw new Error("provider returned after durable persistence");
    });
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "provider returned after",
    );
    expect(f.compensate).not.toHaveBeenCalled();
    expect(await f.service.processInitial("recovery")).toMatchObject({
      kind: "already-initialized",
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("surfaces simultaneous provider and compensation faults, retaining original cause", async () => {
    const f = makeFixture();
    const { records, service } = sharedLogger(f);
    const providerFailure = Object.assign(
      new Error("provider failed for phone +447000111222 token=private-send"),
      {
        code: "P1001",
        clientVersion: "6.19.3",
      },
    );
    const compensationFailure = Object.assign(
      new Error(
        "compensation failed for phone +447000111222 token=private-compensation",
      ),
      {
        code: "P2034",
        clientVersion: "6.19.3",
      },
    );
    f.send.mockRejectedValueOnce(providerFailure);
    f.compensate.mockRejectedValueOnce(compensationFailure);
    const failure = await service.processInitial("recovery").then(
      () => {
        throw new Error("expected provider compensation to fail");
      },
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).message).toBe(
      "WOO_PROVIDER_COMPENSATION_FAILED",
    );
    expect((failure as AggregateError).cause).toBe(providerFailure);
    expect((failure as AggregateError).errors).toEqual([
      providerFailure,
      compensationFailure,
    ]);
    expect(f.finalize).not.toHaveBeenCalled();
    const componentRecord = records.find((entry) => {
      const record = entry as {
        event?: string;
        data?: Record<string, unknown>;
      };
      return (
        record.event === "woocommerce.recovery.outreach.failed" &&
        record.data?.diagnosticBoundary === "send_compensation"
      );
    }) as { data: Record<string, unknown> } | undefined;
    expect(componentRecord?.data).toMatchObject({
      shopId: "woo-shop",
      recoveryId: "recovery",
      attemptId: "attempt-1",
      stage: "provider-failure-reconciliation",
      sendError: {
        message:
          "provider failed for phone [REDACTED_PHONE] [REDACTED_CREDENTIAL]",
        code: "P1001",
        clientVersion: "6.19.3",
      },
      compensationError: {
        message:
          "compensation failed for phone [REDACTED_PHONE] [REDACTED_CREDENTIAL]",
        code: "P2034",
        clientVersion: "6.19.3",
      },
    });
    expect(JSON.stringify(records)).not.toContain("+447000111222");
    expect(JSON.stringify(records)).not.toContain("private-send");
    expect(JSON.stringify(records)).not.toContain("private-compensation");
  });

  it.each(["admit", "revalidateBeforeProvider"] as const)(
    "throws and logs unexpected %s failures instead of success",
    async (method) => {
      const f = makeFixture();
      f[method].mockRejectedValueOnce(
        new Error("credit attribution unavailable"),
      );
      await expect(f.service.processInitial("recovery")).rejects.toThrow(
        "credit attribution unavailable",
      );
      expect(f.send).not.toHaveBeenCalled();
      expect(f.logs.at(-1)?.event).toBe("woocommerce.recovery.outreach.failed");
    },
  );

  it("emits the safe original failure through the installed Shared logger", async () => {
    const f = makeFixture();
    const records: unknown[] = [];
    const logger = createLogger({
      serviceName: "moda-recovery-worker",
      environment: "test",
      sink: (record) => records.push(JSON.parse(JSON.stringify(record))),
    });
    const service = new WooRecoveryOutreachService({ ...f.deps, logger });
    const sourceFailure = new Error(
      "woo settlement source outage phone +447000111222 token=private-value",
    );
    f.deps.policies.resolve = vi.fn(async () => {
      throw sourceFailure;
    });

    await expect(service.processInitial("recovery")).rejects.toBe(
      sourceFailure,
    );

    const record = records.find(
      (entry) =>
        (entry as { event?: string }).event ===
        "woocommerce.recovery.outreach.failed",
    ) as
      | {
          event: string;
          level: string;
          data: Record<string, unknown>;
        }
      | undefined;
    expect(record).toMatchObject({
      event: "woocommerce.recovery.outreach.failed",
      level: "error",
      data: { recoveryId: "recovery", stage: "locked-eligibility" },
    });
    expect(JSON.stringify(record)).toContain(
      '"service.name":"moda-recovery-worker"',
    );
    expect(record?.data.sourceError).toMatchObject({
      name: "Error",
      message:
        "woo settlement source outage phone [REDACTED_PHONE] [REDACTED_CREDENTIAL]",
      redactionApplied: true,
    });
    expect(JSON.stringify(record)).not.toContain("+447000111222");
    expect(JSON.stringify(record)).not.toContain("private-value");
    const installed = JSON.parse(
      readFileSync(
        new URL(
          "../../../../node_modules/@modainteract/moda-interact-shared/package.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { version: string };
    const manifest = JSON.parse(
      readFileSync(
        new URL("../../../../package.json", import.meta.url),
        "utf8",
      ),
    ) as { dependencies: Record<string, string> };
    expect(installed.version).toBe(
      manifest.dependencies["@modainteract/moda-interact-shared"],
    );
    expect(
      import.meta.resolve("@modainteract/moda-interact-shared/logging"),
    ).toContain("@modainteract/moda-interact-shared");
  });

  it("surfaces preflight and release failures together, without sending", async () => {
    const f = makeFixture();
    const { records, service } = sharedLogger(f);
    const preflightFailure = Object.assign(
      new Error(
        "revocation reader outage for phone +447000111222 token=private-read",
      ),
      {
        code: "P1001",
        clientVersion: "6.19.3",
      },
    );
    const releaseFailure = Object.assign(
      new Error("release outage for phone +447000111222 token=private-release"),
      {
        code: "P2034",
        clientVersion: "6.19.3",
      },
    );
    // The guard runs twice, so the failure must occur after the first grant.
    f.consent.mockResolvedValueOnce({
      status: "ALLOWED",
      snapshot,
      customerPhoneId: snapshot.customerPhoneId,
      canonicalRecipient: snapshot.canonicalRecipient,
      consentRevision: 3n,
      noContactRevision: 0n,
    });
    f.consent.mockRejectedValueOnce(preflightFailure);
    f.release.mockRejectedValueOnce(releaseFailure);
    const failure = await service.processInitial("recovery").then(
      () => {
        throw new Error("expected pre-send release to fail");
      },
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).message).toBe(
      "WOO_PRE_SEND_RELEASE_FAILED",
    );
    expect((failure as AggregateError).cause).toBe(preflightFailure);
    expect((failure as AggregateError).errors).toEqual([
      preflightFailure,
      releaseFailure,
    ]);
    expect(f.send).not.toHaveBeenCalled();
    const componentRecord = records.find((entry) => {
      const record = entry as {
        event?: string;
        data?: Record<string, unknown>;
      };
      return (
        record.event === "woocommerce.recovery.outreach.failed" &&
        record.data?.diagnosticBoundary === "preflight_release"
      );
    }) as { data: Record<string, unknown> } | undefined;
    expect(componentRecord?.data).toMatchObject({
      shopId: "woo-shop",
      recoveryId: "recovery",
      attemptId: "attempt-1",
      stage: "revalidate-final-preflight",
      preflightError: {
        message:
          "revocation reader outage for phone [REDACTED_PHONE] [REDACTED_CREDENTIAL]",
        code: "P1001",
        clientVersion: "6.19.3",
      },
      releaseError: {
        message:
          "release outage for phone [REDACTED_PHONE] [REDACTED_CREDENTIAL]",
        code: "P2034",
        clientVersion: "6.19.3",
      },
    });
    expect(JSON.stringify(records)).not.toContain("+447000111222");
    expect(JSON.stringify(records)).not.toContain("private-read");
    expect(JSON.stringify(records)).not.toContain("private-release");
  });

  it("preserves both source errors when the installed Shared sink throws during aggregation", async () => {
    const f = makeFixture();
    const providerFailure = new Error("provider failure");
    const compensationFailure = new Error("compensation failure");
    f.send.mockRejectedValueOnce(providerFailure);
    f.compensate.mockRejectedValueOnce(compensationFailure);
    const logger = createLogger({
      serviceName: "moda-recovery-worker",
      environment: "test",
      sink: () => {
        throw new Error("Shared sink unavailable");
      },
    });
    const service = new WooRecoveryOutreachService({ ...f.deps, logger });

    const failure = await service.processInitial("recovery").then(
      () => {
        throw new Error("expected provider compensation to fail");
      },
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([
      providerFailure,
      compensationFailure,
    ]);
    expect((failure as AggregateError).cause).toBe(providerFailure);
  });

  it("releases credits if STOP changes during the final preflight", async () => {
    const f = makeFixture();
    f.consent.mockResolvedValueOnce({
      status: "ALLOWED",
      snapshot,
      customerPhoneId: snapshot.customerPhoneId,
      canonicalRecipient: snapshot.canonicalRecipient,
      consentRevision: 3n,
      noContactRevision: 0n,
    });
    f.consent.mockResolvedValueOnce({
      status: "NOT_AUTHORISED",
      reason: "LOCAL_NO_CONTACT",
    } as never);
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "suppressed",
      reason: "woo-consent-not-authorised",
    });
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("retries confirmed finalization without a new Meta send or refund", async () => {
    const f = makeFixture();
    f.finalize.mockRejectedValueOnce(new Error("db finalization conflict"));
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "db finalization conflict",
    );
    expect(f.compensate).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "already-initialized",
      attemptId: "attempt-1",
    });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.finalize).toHaveBeenCalledTimes(2);
  });

  it("requeues confirmed-but-not-finalized delivery without another provider send", async () => {
    const f = makeFixture();
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.messages.set("recovery-outreach:attempt-1", {
      id: "message",
      status: "SENT",
      sentAt: new Date(),
      conversationId: "conversation",
    });
    expect(await f.service.enqueueInitial("recovery")).toEqual({
      kind: "queued",
      attemptId: "attempt-1",
    });
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "already-initialized",
      attemptId: "attempt-1",
    });
    expect(f.enqueue).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("requeues sent attempt when the recovery row was not yet finalised", async () => {
    const f = makeFixture();
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "WAITING_FOR_RESPONSE",
      sentAt: new Date(),
      outboundMessageId: "message",
      followUpDueAt: null,
    });
    f.messages.set("recovery-outreach:attempt-1", {
      id: "message",
      status: "SENT",
      sentAt: new Date(),
      conversationId: "conversation",
    });
    expect(await f.service.enqueueInitial("recovery")).toEqual({
      kind: "queued",
      attemptId: "attempt-1",
    });
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "already-initialized",
      attemptId: "attempt-1",
    });
    expect(f.finalize).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("fails visibly when a failed provider message was not durably compensated", async () => {
    const f = makeFixture();
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.messages.set("recovery-outreach:attempt-1", {
      id: "message",
      status: "FAILED",
      sentAt: null,
      conversationId: "conversation",
    });
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "WOO_INITIAL_PROVIDER_FAILURE_UNRECONCILED",
    );
    await expect(f.service.enqueueInitial("recovery")).rejects.toThrow(
      "WOO_INITIAL_PROVIDER_FAILURE_UNRECONCILED",
    );
    expect(f.send).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  });

  it("blocks enqueue when a previous provider permit is unresolved", async () => {
    const f = makeFixture();
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.messages.set("recovery-outreach:attempt-1", {
      id: "message",
      status: "PENDING",
      sentAt: null,
      conversationId: "conversation",
    });
    await expect(f.service.enqueueInitial("recovery")).rejects.toThrow(
      "WOO_INITIAL_PROVIDER_OUTCOME_UNCERTAIN",
    );
    expect(f.enqueue).not.toHaveBeenCalled();
  });

  it("rechecks observed terminal order evidence AFTER reserving credit", async () => {
    const f = makeFixture();
    f.admit.mockImplementationOnce(async () => {
      f.setTerminal({
        kind: "order-placed",
        orderId: "order-during-reservation",
      });
      return { kind: "admitted" as const, admission: f.admission };
    });
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "suppressed",
      reason: "observed-order-terminal",
    });
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("defers a stale offer and reuses the exact reservation on re-entry", async () => {
    const f = makeFixture();
    f.validateAdmission.mockResolvedValueOnce(false);
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "preparation-deferred",
      reason: "OFFER_SOURCE_CHANGED_BEFORE_PERMIT",
      dueAtMs: expect.any(Number),
    });
    expect(f.release).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.select).toHaveBeenCalledOnce();
    vi.mocked(
      f.deps.billing.revalidateExistingInitialOutreach,
    ).mockResolvedValue({
      kind: "admitted",
      admission: f.admission,
      reservationId: "credit",
    });
    expect(await f.service.processInitial("recovery")).toEqual({
      kind: "sent",
      attemptId: "attempt-1",
    });
    expect(f.admit).toHaveBeenCalledOnce();
    expect(f.initialCreates).toBe(1);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.release).not.toHaveBeenCalled();
  });

  it("propagates the original offer validation error without releasing funding", async () => {
    const f = makeFixture();
    const error = new Error("offer validation unavailable");
    f.validateAdmission.mockRejectedValueOnce(error);
    await expect(f.service.processInitial("recovery")).rejects.toBe(error);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.markFailed).not.toHaveBeenCalled();
  });

  it.each(["reservation-expired", "unprepared-funding-released"] as const)(
    "resumes %s under the existing original Woo attempt",
    async (reason) => {
      const f = makeFixture();
      vi.mocked(f.deps.billing.revalidateExistingInitialOutreach)
        .mockResolvedValueOnce({ kind: "held", reason })
        .mockResolvedValue({
          kind: "admitted",
          admission: f.admission,
          reservationId: "credit",
        });
      vi.mocked(
        f.deps.billing.resumeUnpreparedInitialOutreach,
      ).mockResolvedValue({
        kind: "admitted",
        admission: f.admission,
      });
      await expect(f.service.processInitial("recovery")).resolves.toMatchObject(
        { kind: "sent" },
      );
      expect(
        f.deps.billing.resumeUnpreparedInitialOutreach,
      ).toHaveBeenCalledWith({
        shopId: "woo-shop",
        recoveryId: "recovery",
        outreachAttemptId: "attempt-1",
      });
      expect(f.admit).not.toHaveBeenCalled();
      expect(f.deps.billing.revalidateBeforeProvider).not.toHaveBeenCalled();
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.release).not.toHaveBeenCalled();
      expect(f.markFailed).not.toHaveBeenCalled();
    },
  );

  it("retains a delayed job when unprepared funding cannot be reactivated", async () => {
    const f = makeFixture();
    vi.mocked(
      f.deps.billing.revalidateExistingInitialOutreach,
    ).mockResolvedValue({
      kind: "held",
      reason: "unprepared-funding-released",
    });
    await expect(f.service.processInitial("recovery")).resolves.toMatchObject({
      kind: "marketing-deferred",
      reason: "initial-funding-deferred",
      dueAtMs: expect.any(Number),
    });
    expect(
      f.deps.billing.resumeUnpreparedInitialOutreach,
    ).toHaveBeenCalledOnce();
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.markFailed).not.toHaveBeenCalled();
  });

  it("does not reserve another credit when an existing unprepared source is held", async () => {
    const f = makeFixture();
    vi.mocked(
      f.deps.billing.revalidateExistingInitialOutreach,
    ).mockResolvedValue({ kind: "held", reason: "reservation-not-reserved" });
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "WOO_INITIAL_UNPREPARED_CREDIT_HELD:reservation-not-reserved",
    );
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  });
  it("cancels and releases only the pre-permit attempt of a resumed Woo recovery", async () => {
    const f = makeFixture();
    f.setRecovery({ status: "CANCELLED" });
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.setSettlementOutcome({
      kind: "cancelled",
      sourceKey: "persisted-source",
      owner: "purchased",
    });
    await f.service.settleResumed("recovery");
    expect(f.hasResumedHistory).toHaveBeenCalledWith("recovery", "woo-shop");
    expect(f.cancelIfPrePermit).toHaveBeenCalledOnce();
    expect(f.releaseReservedCredit).toHaveBeenCalledWith({
      shopId: "woo-shop",
      sourceKey: "persisted-source",
      owner: "purchased",
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it("logs and retries a failed reservation release on settlement replay", async () => {
    const f = makeFixture();
    f.setRecovery({ status: "CANCELLED" });
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.setSettlementOutcome({
      kind: "cancelled",
      sourceKey: "persisted-source",
      owner: "lifetime-free",
    });
    f.releaseReservedCredit.mockRejectedValueOnce(
      new Error("temporary ledger conflict"),
    );
    await expect(f.service.settleResumed("recovery")).rejects.toThrow(
      "temporary ledger conflict",
    );
    expect(
      f.logs.some(
        (entry) =>
          entry.level === "error" &&
          entry.event === "woocommerce.recovery.outreach.failed",
      ),
    ).toBe(true);
    await expect(f.service.settleResumed("recovery")).resolves.toBeUndefined();
    expect(f.releaseReservedCredit).toHaveBeenCalledTimes(2);
  });

  it("logs safe source wording without sensitive details and rethrows the same exception", async () => {
    const f = makeFixture();
    f.setRecovery({ status: "CANCELLED" });
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    const sensitive = new Error(
      "phone=447000111222 SQL=select * from private_customer_data",
    );
    f.cancelIfPrePermit.mockRejectedValueOnce(sensitive);

    const failure = await f.service.settleResumed("recovery").then(
      () => {
        throw new Error("expected settlement to fail");
      },
      (error: unknown) => error,
    );
    expect(failure).toBe(sensitive);
    const failedLog = f.logs.find(
      (entry) => entry.event === "woocommerce.recovery.outreach.failed",
    );
    expect(failedLog?.data).toMatchObject({
      stage: "classify-resumed-attempt",
      errorClass: "exception",
      errorCode: "WOO_RECOVERY_OUTREACH_FAILED",
    });
    expect(failedLog?.data).not.toHaveProperty("error");
    expect(failedLog?.data.sourceError).toMatchObject({
      name: "Error",
      message: "phone=[REDACTED_PHONE] SQL=[REDACTED_SQL]",
      redactionApplied: true,
    });
    expect(JSON.stringify(failedLog?.data)).not.toContain("447000111222");
    expect(JSON.stringify(failedLog?.data)).not.toContain(
      "private_customer_data",
    );
    expect(JSON.stringify(failedLog?.data)).not.toContain("stack");
  });

  it("suppresses enqueue and dispatch for a recovery closed before its old job retries", async () => {
    const f = makeFixture();
    f.setRecovery({ status: "CANCELLED" });
    await expect(f.service.enqueueInitial("recovery")).resolves.toEqual({
      kind: "suppressed",
      reason: "recovery-terminal-or-inactive",
    });
    await expect(f.service.processInitial("recovery")).resolves.toEqual({
      kind: "suppressed",
      reason: "recovery-terminal-or-inactive",
    });
    expect(f.enqueue).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.admit).not.toHaveBeenCalled();
  });

  it("does nothing when cancellation history does not prove checkout resumption", async () => {
    const f = makeFixture();
    f.setRecovery({ status: "CANCELLED" });
    f.hasResumedHistory.mockResolvedValue(false);
    await f.service.settleResumed("recovery");
    expect(f.cancelIfPrePermit).not.toHaveBeenCalled();
    expect(f.releaseReservedCredit).not.toHaveBeenCalled();
  });

  it("finalizes an admitted confirmed delivery without releasing its credit or sending again", async () => {
    const f = makeFixture();
    f.setRecovery({ status: "CANCELLED" });
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.setSettlementOutcome({
      kind: "provider-confirmed",
      message: {
        id: "message",
        conversationId: "conversation",
        status: "DELIVERED",
        sentAt: new Date("2026-10-24T01:00:00Z"),
        providerFailureCode: null,
        providerDispatchKey: "arch046-permit",
        providerDispatchAdmittedAt: new Date(),
      },
    });
    await f.service.settleResumed("recovery");
    expect(f.finalize).toHaveBeenCalledOnce();
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.releaseReservedCredit).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("propagates uncertain provider admission for retry and logs the exception", async () => {
    const f = makeFixture();
    f.setRecovery({ status: "CANCELLED" });
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.setSettlementOutcome({ kind: "provider-uncertain" });
    await expect(f.service.settleResumed("recovery")).rejects.toThrow(
      "WOO_INITIAL_PROVIDER_OUTCOME_UNCERTAIN",
    );
    expect(f.releaseReservedCredit).not.toHaveBeenCalled();
    expect(
      f.logs.some(
        (entry) =>
          entry.level === "error" &&
          entry.event === "woocommerce.recovery.outreach.failed",
      ),
    ).toBe(true);
  });

  it("reconciles a persisted provider failure and marks its attempt failed", async () => {
    const f = makeFixture();
    f.setRecovery({ status: "CANCELLED" });
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    f.setSettlementOutcome({
      kind: "provider-failed",
      sourceKey: "persisted-source",
      reservationStatus: "COMMITTED",
      message: {
        id: "message",
        conversationId: "conversation",
        status: "FAILED",
        sentAt: null,
        providerFailureCode: "131026",
        providerDispatchKey: "arch046-permit",
        providerDispatchAdmittedAt: new Date(),
      },
    });
    await f.service.settleResumed("recovery");
    expect(f.reconcileRecorded).toHaveBeenCalledOnce();
    expect(f.markFailed).toHaveBeenCalledWith("attempt-1", "PROVIDER_FAILED");
    expect(f.releaseReservedCredit).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("republishes the persisted follow-up deadline on initial replay without another send or charge", async () => {
    const f = makeFixture();
    await expect(f.service.processInitial("recovery")).resolves.toMatchObject({
      kind: "sent",
    });
    f.setAttempt({
      ...f.attempt!,
      followUpDueAt: new Date("2026-10-24T01:15:00Z"),
    });
    await expect(f.service.processInitial("recovery")).resolves.toMatchObject({
      kind: "already-initialized",
    });
    await expect(f.service.enqueueInitial("recovery")).resolves.toMatchObject({
      kind: "already-initialized",
    });
    expect(f.deps.finalize.ensureScheduledFollowUp).toHaveBeenCalledTimes(2);
    expect(f.deps.finalize.ensureScheduledFollowUp).toHaveBeenLastCalledWith(
      "recovery",
    );
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.admit).toHaveBeenCalledTimes(1);
    expect(f.finalize).toHaveBeenCalledTimes(1);
  });

  it("still rejects an unsent Woo initial attempt with an inconsistent follow-up deadline", async () => {
    const f = makeFixture();
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      recipient: "+447000111222",
      status: "PENDING",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: new Date(),
    });
    await expect(f.service.processInitial("recovery")).rejects.toThrow(
      "WOO_INITIAL_ATTEMPT_CONFLICT",
    );
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe("confirmed asynchronous initial delivery failure", () => {
  it("routes accepted non-delivery to compensation without releasing credit as unsent", async () => {
    const f = makeFixture();
    await f.service.enqueueInitial("recovery");
    const attempt = f.attempt!;
    const sentAt = new Date("2026-11-28T11:22:37.757Z");
    f.messages.set(`recovery-outreach:${attempt.id}`, {
      id: "failed-message",
      conversationId: "conversation",
      status: "FAILED",
      sentAt,
      providerFailureCode: "131049",
    });
    const progress = {
      kind: "failed",
      disposition: "confirmed-non-delivery",
      reconciliationRequired: true,
      message: {
        id: "failed-message",
        conversationId: "conversation",
        status: "FAILED",
        sentAt,
      },
    };
    f.inspectInitialOutreachAdmission.mockResolvedValue(progress);
    await f.service.enqueueInitial("recovery");
    await f.service.processInitial("recovery");
    expect(f.reconcileInitialNonDelivery).toHaveBeenCalledTimes(2);
    expect(f.reconcileInitialNonDelivery).toHaveBeenCalledWith(progress);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.finalize).not.toHaveBeenCalled();
  });
});

describe("marketing hold on a new Woo initial outreach", () => {
  it("defers without a provider call, failure or credit reservation", async () => {
    const f = makeFixture();
    const due = new Date(Date.now() + 60_000);
    const marketingWindow = vi.fn(async () => ({
      kind: "held" as const,
      reason: "recipient-retry-cooldown" as const,
      notBeforeAt: due,
    }));
    const service = new WooRecoveryOutreachService({
      ...f.deps,
      marketingWindow,
    });
    expect(await service.processInitial("recovery")).toEqual({
      kind: "marketing-deferred",
      reason: "recipient-retry-cooldown",
      dueAtMs: due.getTime(),
    });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.markFailed).not.toHaveBeenCalled();
    expect(f.initialCreates).toBe(0);
  });
});

describe("late Woo original marketing admission refusal", () => {
  it("retains the prepared admission and revalidates its credit on re-entry", async () => {
    const f = makeFixture();
    vi.mocked(f.deps.billing.revalidateExistingInitialOutreach)
      .mockResolvedValueOnce({ kind: "absent" })
      .mockResolvedValue({
        kind: "admitted",
        admission: f.admission,
        reservationId: "credit",
      });
    vi.mocked(f.deps.sender.sendInitial).mockImplementationOnce(
      async (input) => {
        const message = {
          id: "message",
          conversationId: "conversation",
          status: "PENDING",
          sentAt: null,
        };
        f.messages.set(input.idempotencyKey, message);
        f.inspectInitialOutreachAdmission.mockResolvedValue({
          kind: "prepared",
          message,
        });
        return { kind: "suppressed", reason: "recipient-retry-cooldown" };
      },
    );
    await expect(f.service.processInitial("recovery")).resolves.toMatchObject({
      kind: "marketing-deferred",
      reason: "recipient-retry-cooldown",
    });
    expect(f.release).not.toHaveBeenCalled();
    expect(f.markFailed).not.toHaveBeenCalled();
    expect(f.finalize).not.toHaveBeenCalled();
    await expect(f.service.processInitial("recovery")).resolves.toMatchObject({
      kind: "sent",
    });
    expect(f.admit).toHaveBeenCalledOnce();
    expect(
      f.deps.billing.revalidateExistingInitialOutreach,
    ).toHaveBeenCalledWith({
      shopId: "woo-shop",
      recoveryId: "recovery",
      outreachAttemptId: "attempt-1",
      outboundMessageId: "message",
    });
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.finalize).toHaveBeenCalledOnce();
  });
});

describe("late initial preparation refusal", () => {
  it("waits for the same moderation assessment without releasing the prepared credit", async () => {
    const f = makeFixture();
    const retryAt = new Date("2026-12-16T21:23:12.218Z");
    vi.mocked(f.deps.sender.sendInitial).mockImplementationOnce(
      async (input) => {
        const message = {
          id: "message",
          conversationId: "conversation",
          status: "PENDING",
          sentAt: null,
        };
        f.messages.set(input.idempotencyKey, message);
        f.inspectInitialOutreachAdmission.mockResolvedValue({
          kind: "prepared",
          message,
        });
        throw new OutboundPreparationRetryError("assessment", retryAt);
      },
    );

    await expect(f.service.processInitial("recovery")).resolves.toMatchObject({
      kind: "preparation-deferred",
      reason: "MODERATION_RETRY",
      dueAtMs: retryAt.getTime(),
    });
    expect(f.release).not.toHaveBeenCalled();
    expect(f.compensate).not.toHaveBeenCalled();
    expect(f.markFailed).not.toHaveBeenCalled();
    expect(f.finalize).not.toHaveBeenCalled();

    vi.mocked(
      f.deps.billing.revalidateExistingInitialOutreach,
    ).mockResolvedValue({
      kind: "admitted",
      admission: f.admission,
      reservationId: "credit",
    });
    await expect(f.service.processInitial("recovery")).resolves.toMatchObject({
      kind: "sent",
    });
    expect(f.admit).toHaveBeenCalledOnce();
    expect(f.initialCreates).toBe(1);
  });

  it.each(
    (
      [
        "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
        "sender-assignment-unavailable",
        "checkout-lifetime-policy-unavailable",
        "MODERATION_ALLOWANCE_STALE",
      ] as const
    ).flatMap((reason) =>
      (["prepared", "held"] as const).map((kind) => [reason, kind] as const),
    ),
  )(
    "preserves funding after %s when the exact admission is %s",
    async (reason, kind) => {
      const f = makeFixture();
      const message = {
        id: "message",
        conversationId: "conversation",
        status: "PENDING",
        sentAt: null,
      };
      vi.mocked(f.deps.sender.sendInitial).mockImplementationOnce(
        async (input) => {
          f.messages.set(input.idempotencyKey, message);
          f.inspectInitialOutreachAdmission.mockResolvedValue(
            kind === "prepared"
              ? { kind, message }
              : { kind, reason: "provider-outcome-unknown" },
          );
          return {
            kind: "suppressed",
            reason,
            deliveryOutcome: classifyRefusal(
              reason,
              reason === "MODERATION_ALLOWANCE_STALE"
                ? "moderation"
                : "final_permit",
            ),
          };
        },
      );
      if (kind === "held") {
        await expect(f.service.processInitial("recovery")).rejects.toThrow(
          "WOO_INITIAL_PROVIDER_OUTCOME_UNCERTAIN",
        );
      } else {
        await expect(
          f.service.processInitial("recovery"),
        ).resolves.toMatchObject({ kind: "preparation-deferred", reason });
        vi.mocked(
          f.deps.billing.revalidateExistingInitialOutreach,
        ).mockResolvedValue({
          kind: "admitted",
          admission: f.admission,
          reservationId: "credit",
        });
        await expect(
          f.service.processInitial("recovery"),
        ).resolves.toMatchObject({ kind: "sent" });
        expect(f.admit).toHaveBeenCalledOnce();
        expect(f.initialCreates).toBe(1);
      }
      expect(f.release).not.toHaveBeenCalled();
      expect(f.markFailed).not.toHaveBeenCalled();
    },
  );
});

describe("deferred prepared Woo funding", () => {
  it("reschedules a prepared message when the original funding cannot yet be reactivated", async () => {
    const f = makeFixture();
    f.setAttempt({
      id: "attempt-1",
      sequence: 1,
      status: "PENDING",
      recipient: "+447000111222",
      sentAt: null,
      outboundMessageId: null,
      followUpDueAt: null,
    });
    const message = {
      id: "message",
      conversationId: "conversation",
      status: "PENDING",
      sentAt: null,
    };
    f.messages.set("recovery-outreach:attempt-1", message);
    f.inspectInitialOutreachAdmission.mockResolvedValue({
      kind: "prepared",
      message,
    });
    vi.mocked(
      f.deps.billing.revalidateExistingInitialOutreach,
    ).mockResolvedValue({ kind: "held", reason: "marketing-funding-deferred" });
    await expect(f.service.processInitial("recovery")).resolves.toMatchObject({
      kind: "marketing-deferred",
      reason: "initial-funding-deferred",
    });
    expect(f.deps.billing.resumePreparedInitialOutreach).toHaveBeenCalledWith({
      shopId: "woo-shop",
      recoveryId: "recovery",
      outreachAttemptId: "attempt-1",
      outboundMessageId: "message",
    });
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.markFailed).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  });
});
