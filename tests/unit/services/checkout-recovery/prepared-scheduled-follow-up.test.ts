import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import type { RecoveryContext } from "../../../../src/services/recovery-conversation/recovery-conversation.sql.js";

const ports = vi.hoisted(() => ({
  owner: vi.fn(),
  window: vi.fn(),
  recipientWindow: vi.fn(),
  reactivate: vi.fn(),
  usage: vi.fn(),
  source: vi.fn(),
  funding: vi.fn(),
  stop: vi.fn(),
}));
vi.mock("../../../../src/lib/db.js", () => ({ default: {} }));
vi.mock(
  "../../../../src/services/recovery-conversation/recovery-conversation.sql.js",
  () => ({
    lockRecoveryContext: ports.owner,
    readRecoveryWindowEvidence: ports.window,
  }),
);
vi.mock(
  "../../../../src/services/recovery-delivery-compensation/automated-usage.js",
  () => ({ readExactAutomatedUsage: ports.usage }),
);
vi.mock(
  "../../../../src/services/recovery-delivery-compensation/lineage.js",
  () => ({ findExactRecoveryReservationSource: ports.source }),
);
vi.mock(
  "../../../../src/services/recovery-billing/reserved-recovery-funding.js",
  () => ({
    ExistingHoldSignal: class extends Error {},
    readReservedRecoveryFunding: ports.funding,
  }),
);
vi.mock(
  "../../../../src/services/whatsapp-contact-opt-out/local-no-contact.js",
  () => ({ hasLocalNoContact: ports.stop }),
);

vi.mock(
  "../../../../src/services/recovery-billing/deferred-initial-funding.js",
  () => ({ reactivateExactDeferredFunding: ports.reactivate }),
);
vi.mock(
  "../../../../src/services/recovery-delivery-retry/recipient-window.js",
  () => ({ readRecipientRetryWindow: ports.recipientWindow }),
);

import { recoverPreparedScheduledFollowUpFundingInTransaction } from "../../../../src/services/recovery-allowance/prepared-scheduled-follow-up-funding.js";
import {
  provePreparedScheduledFollowUp,
  readPreparedScheduledFollowUp,
} from "../../../../src/services/recovery-allowance/prepared-scheduled-follow-up.js";
import { scheduledFollowUpDeferral } from "../../../../src/domain/recovery-outreach-follow-up.js";

const now = new Date("2026-12-05T10:00:00Z");
const before = new Date(now.getTime() - 60_000);
const after = new Date(now.getTime() + 60_000);
const scope = {
  shopId: "shop",
  recoveryId: "recovery",
  conversationId: "conversation",
  attemptId: "attempt",
  recipient: "447700900123",
  expectedControlRevision: 2,
};
const admission = {
  kind: "free",
  sourceKey: "source",
  policy: { automatedWhatsappPaused: false },
};

function fixture() {
  const owner = {
    id: "conversation",
    shopId: "shop",
    recoveryId: "recovery",
    mode: "AI",
    revision: 2,
    recoveryStatus: "MESSAGE_SENT",
    lastInboundAt: null,
  };
  const recovery = {
    id: "recovery",
    shopId: "shop",
    status: "MESSAGE_SENT",
    generation: 1,
    checkoutToken: "checkout",
    lastExternalActivityAt: before,
  };
  const initial = {
    checkoutRecoveryId: "recovery",
    sequence: 1,
    trigger: "INITIAL",
    status: "NO_RESPONSE",
    outboundMessage: {
      conversationId: "conversation",
      direction: "OUTBOUND",
      providerMessageId: "wamid.initial",
      sentAt: before,
      status: "SENT",
    },
  };
  const attempt = {
    id: "attempt",
    checkoutRecoveryId: "recovery",
    sequence: 2,
    trigger: "NO_RESPONSE_FOLLOW_UP",
    initiatedBy: "AUTOMATION",
    initiationKey: "scheduled-no-response:recovery",
    claimedAt: before,
    status: "PENDING",
    recipient: scope.recipient,
  };
  const usage = {
    id: "usage",
    sourceId: "message",
    shopId: "shop",
    metric: "OUTBOUND_AUTOMATED_MESSAGE",
    sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
    quantity: 1,
    _count: { corrections: 0 },
    shopifyReportState: "NOT_APPLICABLE",
    reportAttemptCount: 0,
  };
  const message = {
    id: "message",
    conversationId: "conversation",
    direction: "OUTBOUND",
    senderType: "AUTOMATION",
    status: "PENDING",
    contentType: "TEXT",
    content: "body",
    allowanceBlockId: "block",
    _count: { deliveryParts: 0 },
    outboundPresentation: null,
    providerDispatchControlRevision: null,
  };
  const block = {
    id: "block",
    shopId: "shop",
    conversationId: "conversation",
    ordinal: 2,
    fundingKind: "FOLLOW_UP",
    state: "PENDING",
    creditReservationId: "reservation",
    repairAt: after,
    repairDeadlineAt: after,
  };
  const reservation = {
    id: "reservation",
    sourceKey: "source",
    status: "RESERVED",
    expiresAt: null as Date | null,
    marketingDeferredAt: null as Date | null,
  };
  const tx = {
    $queryRaw: vi.fn(async () => []),
    checkoutRecovery: {
      findUnique: vi.fn(async () => recovery),
      findFirst: vi.fn(async () => null),
    },
    backgroundRuntimeConfig: {
      findUnique: vi.fn(async () => ({ checkoutRecoveryLifetimeDays: 21 })),
    },
    recoveryOutreachAttempt: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === "initial" ? initial : attempt,
      ),
      count: vi.fn(async () => 0),
    },
    merchantConversationSendCommand: { count: vi.fn(async () => 0) },
    usageEvent: { findUnique: vi.fn(async () => usage) },
    usageReservation: {
      updateMany: vi.fn(async () => {
        reservation.marketingDeferredAt = now;
        return { count: 1 };
      }),
    },
    conversationMessage: {
      findUnique: vi.fn(async () => message),
      count: vi.fn(async () => 0),
    },
    conversationAllowanceBlock: {
      findUnique: vi.fn(async () => block),
      count: vi.fn(async () => 0),
    },
    recoveryOutreachRetryIntent: { count: vi.fn(async () => 0) },
  };
  ports.owner.mockResolvedValue(owner);
  ports.recipientWindow.mockResolvedValue({ kind: "ready" });
  ports.reactivate.mockImplementation(async () => {
    reservation.status = "RESERVED";
    reservation.expiresAt = null;
    reservation.marketingDeferredAt = null;
    return { kind: "admitted", admission };
  });
  ports.window.mockResolvedValue({
    initialAttemptId: "initial",
    initialSentAt: before,
    followUpDueAt: now,
    recipient: scope.recipient,
    verifiedInboundAt: null,
  });
  ports.usage.mockResolvedValue({ id: usage.id });
  ports.source.mockResolvedValue({ reservation, kind: "free" });
  ports.funding.mockResolvedValue({
    kind: "admitted",
    reservationId: reservation.id,
    admission,
  });
  ports.stop.mockResolvedValue(false);
  return {
    owner,
    recovery,
    initial,
    attempt,
    usage,
    message,
    block,
    reservation,
    tx,
    prove: () =>
      provePreparedScheduledFollowUp(
        tx as unknown as Prisma.TransactionClient,
        owner as unknown as RecoveryContext,
        scope,
        now,
      ),
    recover: () =>
      recoverPreparedScheduledFollowUpFundingInTransaction(
        tx as unknown as Prisma.TransactionClient,
        scope,
        now,
      ),
    run: (exact = {}) =>
      readPreparedScheduledFollowUp(
        tx as unknown as Prisma.TransactionClient,
        owner as unknown as RecoveryContext,
        { ...scope, ...exact },
        now,
      ),
  };
}

beforeEach(() => vi.resetAllMocks());

describe("original prepared scheduled follow-up evidence", () => {
  it("proves the exact pending message and already-bound reservation", async () => {
    expect(await fixture().run()).toEqual({
      kind: "ready",
      messageId: "message",
      blockId: "block",
      admission,
    });
  });
  it.each([
    ["providerDispatchKey", "dispatch"],
    ["providerDispatchAdmittedAt", before],
    ["providerDispatchControlRevision", 2],
    ["providerMessageId", "wamid"],
    ["sentAt", before],
    ["failedAt", before],
    ["providerFailureCode", "131049"],
    ["dispatchProviderAccountId", "123"],
    ["outboundPresentation", {}],
    ["contentType", "AUDIO"],
    ["deliveryRetryIntent", { id: "retry" }],
  ])("holds a message with conflicting %s evidence", async (key, value) => {
    const f = fixture();
    Object.assign(f.message, { [String(key)]: value });
    expect(await f.run()).toMatchObject({
      kind: "held",
      reason: "scheduled-follow-up-message-not-pre-permit",
    });
    expect(ports.funding).not.toHaveBeenCalled();
  });
  it.each(["RELEASED", "COMMITTED", "AMBIGUOUS"])(
    "does not reactivate a %s reservation",
    async (status) => {
      const f = fixture();
      f.reservation.status = status;
      expect(await f.run()).toMatchObject({ kind: "held" });
      expect(ports.funding).not.toHaveBeenCalled();
    },
  );
  it("holds a concurrent allowance repair", async () => {
    const f = fixture();
    Object.assign(f.block, { repairLeaseToken: "other" });
    expect(await f.run()).toMatchObject({
      kind: "held",
      reason: "scheduled-follow-up-allowance-unavailable",
    });
  });
  it("holds after STOP or control takeover", async () => {
    const f = fixture();
    ports.stop.mockResolvedValueOnce(true);
    expect(await f.run()).toMatchObject({ kind: "held" });
    f.owner.mode = "HUMAN";
    expect(await f.run()).toMatchObject({ kind: "held" });
  });
  it("holds after the immutable repair deadline", async () => {
    const f = fixture();
    f.block.repairDeadlineAt = now;
    expect(await f.run()).toMatchObject({ kind: "held" });
  });
  it.each([
    { messageId: "wrong" },
    { expectedContent: "wrong" },
    { sourceKey: "wrong" },
  ])("does not substitute another identity: %j", async (exact) => {
    expect(await fixture().run(exact)).toMatchObject({ kind: "held" });
  });
  it.each([
    "MODERATION_BLOCKED",
    "local-no-contact",
    "duplicate",
    "provider-outcome-unknown",
  ])("never automatically defers %s", (reason) => {
    expect(
      scheduledFollowUpDeferral("prepared", reason, 300_000, now.getTime()),
    ).toBeNull();
  });
});

describe("prepared follow-up funding recovery", () => {
  it.each(["released", "expired"])(
    "reactivates the exact unused %s reservation outside the permit",
    async (fault) => {
      const f = fixture();
      if (fault === "released") f.reservation.status = "RELEASED";
      else f.reservation.expiresAt = before;
      expect(await f.prove()).toMatchObject({
        kind: "proven",
        messageId: "message",
        blockId: "block",
      });
      expect(await f.run()).toMatchObject({ kind: "held" });
      expect(ports.reactivate).not.toHaveBeenCalled();
      expect(f.tx.usageReservation.updateMany).not.toHaveBeenCalled();
      expect(await f.recover()).toMatchObject({
        kind: "ready",
        messageId: "message",
        blockId: "block",
        admission,
      });
      expect(ports.reactivate).toHaveBeenCalledExactlyOnceWith(
        f.tx,
        {
          shopId: scope.shopId,
          recoveryId: scope.recoveryId,
          outreachAttemptId: scope.attemptId,
          outboundMessageId: "message",
        },
        expect.objectContaining({
          reservation: expect.objectContaining({ id: "reservation" }),
        }),
        now,
        false,
      );
      expect(f.tx.usageReservation.updateMany).toHaveBeenCalledTimes(
        fault === "released" ? 1 : 0,
      );
      // A second worker execution uses the already restored source.
      expect(await f.recover()).toMatchObject({ kind: "ready" });
      expect(ports.reactivate).toHaveBeenCalledTimes(1);
    },
  );

  it("defers when the existing accounting owner still cannot admit funding", async () => {
    const f = fixture();
    f.reservation.status = "RELEASED";
    ports.reactivate.mockResolvedValueOnce({
      kind: "blocked",
      reason: "capacity-exhausted",
    });
    expect(await f.recover()).toEqual({
      kind: "funding-deferred",
      reason: "capacity-exhausted",
    });
    expect(ports.funding).not.toHaveBeenCalled();
  });

  it("does not mutate funding while a recipient cooldown applies", async () => {
    const f = fixture();
    f.reservation.status = "RELEASED";
    ports.recipientWindow.mockResolvedValueOnce({
      kind: "held",
      reason: "recipient-retry-cooldown",
    });
    expect(await f.recover()).toEqual({
      kind: "funding-deferred",
      reason: "recipient-retry-cooldown",
    });
    expect(ports.reactivate).not.toHaveBeenCalled();
    expect(f.tx.usageReservation.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["providerDispatchKey", "dispatch"],
    ["providerDispatchAdmittedAt", before],
    ["providerMessageId", "wamid.sent"],
    ["failedAt", before],
  ])("does not recover funding with historical %s", async (key, value) => {
    const f = fixture();
    f.reservation.status = "RELEASED";
    Object.assign(f.message, { [String(key)]: value });
    expect(await f.recover()).toMatchObject({ kind: "held" });
    expect(ports.reactivate).not.toHaveBeenCalled();
    expect(f.tx.usageReservation.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    { releaseReason: "PERIOD_CLOSED" },
    { compensatedAt: before },
    { status: "COMMITTED" },
    { marketingDeferredAt: after },
  ])("holds conflicting funding evidence %j", async (changes) => {
    const f = fixture();
    Object.assign(f.reservation, { status: "RELEASED" }, changes);
    expect(await f.recover()).toMatchObject({ kind: "held" });
    expect(ports.reactivate).not.toHaveBeenCalled();
  });

  it("holds reported usage and a cancelled allowance", async () => {
    const f = fixture();
    f.reservation.status = "RELEASED";
    f.usage.reportAttemptCount = 1;
    expect(await f.recover()).toMatchObject({ kind: "held" });
    f.usage.reportAttemptCount = 0;
    f.block.state = "CANCELLED";
    expect(await f.recover()).toMatchObject({ kind: "held" });
    expect(ports.reactivate).not.toHaveBeenCalled();
  });

  it("rolls back accounting reactivation when automation is paused", async () => {
    const f = fixture();
    f.reservation.status = "RELEASED";
    ports.reactivate.mockResolvedValueOnce({
      kind: "admitted",
      admission: { ...admission, policy: { automatedWhatsappPaused: true } },
    });
    await expect(f.recover()).rejects.toThrow("paused");
    expect(ports.funding).not.toHaveBeenCalled();
  });

  it("throws to roll back a successful accounting call without fresh proof", async () => {
    const f = fixture();
    f.reservation.status = "RELEASED";
    // An accounting result alone cannot authorize the message.
    ports.reactivate.mockResolvedValueOnce({ kind: "admitted", admission });
    await expect(f.recover()).rejects.toThrow(
      "reactivated prepared follow-up funding not proven",
    );
  });
});
