import { describe, expect, it, vi } from "vitest";

const ports = vi.hoisted(() => ({
  lockRecoveryContext: vi.fn(),
  readRecoveryWindowEvidence: vi.fn(),
  findExactRecoveryReservationSource: vi.fn(),
  reactivateExactDeferredFunding: vi.fn(),
  readReservedRecoveryFunding: vi.fn(),
  readRecipientRetryWindow: vi.fn(),
  hasLocalNoContact: vi.fn(),
}));
vi.mock("../../../../src/lib/db.js", () => ({ default: {} }));
vi.mock(
  "../../../../src/services/recovery-conversation/recovery-conversation.sql.js",
  () => ({
    lockRecoveryContext: ports.lockRecoveryContext,
    readRecoveryWindowEvidence: ports.readRecoveryWindowEvidence,
  }),
);
vi.mock(
  "../../../../src/services/recovery-delivery-compensation/lineage.js",
  () => ({
    findExactRecoveryReservationSource:
      ports.findExactRecoveryReservationSource,
  }),
);
vi.mock(
  "../../../../src/services/recovery-billing/deferred-initial-funding.js",
  () => ({
    reactivateExactDeferredFunding: ports.reactivateExactDeferredFunding,
  }),
);
vi.mock(
  "../../../../src/services/recovery-billing/reserved-recovery-funding.js",
  () => ({
    readReservedRecoveryFunding: ports.readReservedRecoveryFunding,
  }),
);
vi.mock(
  "../../../../src/services/recovery-delivery-retry/recipient-window.js",
  () => ({
    readRecipientRetryWindow: ports.readRecipientRetryWindow,
  }),
);
vi.mock(
  "../../../../src/services/whatsapp-contact-opt-out/local-no-contact.js",
  () => ({
    hasLocalNoContact: ports.hasLocalNoContact,
  }),
);

import { resumeScheduledFollowUpFunding } from "../../../../src/services/recovery-allowance/scheduled-follow-up-funding.js";

const now = new Date("2026-12-05T10:00:00Z");
const earlier = new Date(now.getTime() - 60_000);
const later = new Date(now.getTime() + 60_000);
const input = {
  shopId: "shop",
  recoveryId: "recovery",
  attemptId: "attempt",
  intent: { id: "block", token: "lease" },
};
const admission = {
  kind: "admitted",
  admission: { kind: "lifetime-free", sourceKey: "source" },
};
const held = { kind: "held", reason: "reservation-in-flight" };

function fixture() {
  vi.resetAllMocks();
  const reservation = {
    id: "reservation",
    shopId: input.shopId,
    status: "RELEASED",
    sourceKey: "source",
    releaseReason: null,
    committedUsageEventId: null,
    compensationUsageEventId: null,
    compensationReason: null,
    compensationDisposition: null,
    compensatedAt: null,
    marketingDeferredAt: null,
    expiresAt: null,
  };
  const owner = {
    id: "conversation",
    shopId: input.shopId,
    recoveryId: input.recoveryId,
    mode: "AI",
    recoveryStatus: "MESSAGE_SENT",
    lastInboundAt: null,
  };
  const block = {
    id: input.intent.id,
    shopId: input.shopId,
    conversationId: owner.id,
    state: "PENDING",
    fundingKind: "FOLLOW_UP",
    repairLeaseToken: input.intent.token,
    repairLeaseUntil: later,
    repairDeadlineAt: later,
    creditReservationId: null,
  };
  const attempt = {
    id: input.attemptId,
    checkoutRecoveryId: input.recoveryId,
    sequence: 2,
    trigger: "NO_RESPONSE_FOLLOW_UP",
    initiatedBy: "AUTOMATION",
    initiationKey: "scheduled-no-response:recovery",
    claimedAt: earlier,
    status: "PENDING",
    outboundMessageId: null,
    sentAt: null,
    failureCode: null,
    closedAt: null,
    customerRespondedAt: null,
    followUpDueAt: null,
    deliveryRetryIntent: null,
    recipient: "447700900123",
  };
  ports.lockRecoveryContext.mockResolvedValue(owner);
  ports.readRecoveryWindowEvidence.mockResolvedValue({
    initialSentAt: earlier,
    followUpDueAt: now,
    recipient: attempt.recipient,
    verifiedInboundAt: null,
  });
  ports.findExactRecoveryReservationSource.mockResolvedValue({
    kind: "free",
    reservation,
  });
  ports.reactivateExactDeferredFunding.mockResolvedValue(admission);
  ports.readReservedRecoveryFunding.mockResolvedValue({
    ...admission,
    reservationId: reservation.id,
  });
  ports.readRecipientRetryWindow.mockResolvedValue({ kind: "ready" });
  ports.hasLocalNoContact.mockResolvedValue(false);
  const tx = {
    $queryRaw: vi.fn(async () => []),
    conversation: { findUnique: vi.fn(async () => ({ id: owner.id })) },
    conversationAllowanceBlock: {
      findUnique: vi.fn(async () => block),
      count: vi.fn(async () => 0),
    },
    recoveryOutreachAttempt: { findUnique: vi.fn(async () => attempt) },
    usageEvent: { findUnique: vi.fn(async () => null) },
    conversationMessage: { count: vi.fn(async () => 0) },
    merchantConversationSendCommand: { count: vi.fn(async () => 0) },
    recoveryOutreachRetryIntent: { count: vi.fn(async () => 0) },
    deferredRecoveryFundingReplacement: { count: vi.fn(async () => 0) },
    checkoutRecovery: {
      findUniqueOrThrow: vi.fn(async () => ({
        generation: 1,
        checkoutToken: "checkout",
        lastExternalActivityAt: earlier,
        completedAt: null,
        expiredAt: null,
      })),
      findFirst: vi.fn(async () => null),
    },
    backgroundRuntimeConfig: {
      findUnique: vi.fn(async () => ({ checkoutRecoveryLifetimeDays: 21 })),
    },
    usageReservation: { updateMany: vi.fn(async () => ({ count: 1 })) },
  };
  return {
    reservation,
    owner,
    block,
    attempt,
    tx,
    run: () => resumeScheduledFollowUpFunding(tx as never, input, now),
  };
}

describe("Original scheduled follow-up funding recovery", () => {
  it("returns absent for a new unbound funding intent", async () => {
    const f = fixture();
    ports.findExactRecoveryReservationSource.mockResolvedValue(null);
    expect(await f.run()).toEqual({ kind: "absent" });
    expect(ports.reactivateExactDeferredFunding).not.toHaveBeenCalled();
  });
  it("marks and reactivates only the exact released unused source", async () => {
    const f = fixture();
    expect(await f.run()).toEqual(admission);
    expect(f.tx.usageReservation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: f.reservation.id,
          status: "RELEASED",
        }),
        data: { marketingDeferredAt: now },
      }),
    );
    expect(ports.reactivateExactDeferredFunding).toHaveBeenCalledWith(
      f.tx,
      {
        shopId: input.shopId,
        recoveryId: input.recoveryId,
        outreachAttemptId: input.attemptId,
        outboundMessageId: null,
      },
      {
        kind: "free",
        reservation: { ...f.reservation, marketingDeferredAt: now },
      },
      now,
      false,
    );
  });
  it("uses the existing owner for an attached expired reservation", async () => {
    const f = fixture();
    Object.assign(f.reservation, { status: "RESERVED", expiresAt: earlier });
    Object.assign(f.block, { creditReservationId: f.reservation.id });
    expect(await f.run()).toEqual(admission);
    expect(f.tx.usageReservation.updateMany).not.toHaveBeenCalled();
    expect(ports.reactivateExactDeferredFunding).toHaveBeenCalledOnce();
  });
  it("reads a valid reserved source without reactivating or allocating", async () => {
    const f = fixture();
    f.reservation.status = "RESERVED";
    expect(await f.run()).toEqual(admission);
    expect(ports.readReservedRecoveryFunding).toHaveBeenCalledOnce();
    expect(ports.reactivateExactDeferredFunding).not.toHaveBeenCalled();
  });
  it.each([
    [
      "lost lease",
      (f: ReturnType<typeof fixture>) => {
        f.block.repairLeaseToken = "stale";
      },
    ],
    [
      "expired allowance",
      (f: ReturnType<typeof fixture>) => {
        f.block.repairDeadlineAt = earlier;
      },
    ],
    [
      "human claim",
      (f: ReturnType<typeof fixture>) => {
        f.attempt.initiatedBy = "HUMAN";
      },
    ],
    [
      "terminal attempt",
      (f: ReturnType<typeof fixture>) => {
        f.attempt.status = "FAILED";
      },
    ],
    [
      "ambiguous reservation",
      (f: ReturnType<typeof fixture>) => {
        f.reservation.status = "AMBIGUOUS";
      },
    ],
    [
      "committed reservation",
      (f: ReturnType<typeof fixture>) => {
        f.reservation.status = "COMMITTED";
      },
    ],
    [
      "historical message",
      (f: ReturnType<typeof fixture>) => {
        f.tx.conversationMessage.count.mockResolvedValue(1);
      },
    ],
    [
      "merchant command",
      (f: ReturnType<typeof fixture>) => {
        f.tx.merchantConversationSendCommand.count.mockResolvedValue(1);
      },
    ],
    [
      "retry lineage",
      (f: ReturnType<typeof fixture>) => {
        f.tx.recoveryOutreachRetryIntent.count.mockResolvedValue(1);
      },
    ],
  ] as const)("refuses %s without changing funding", async (_label, mutate) => {
    const f = fixture();
    mutate(f);
    await expect(f.run()).rejects.toThrow(
      "Recovery delivery compensation lineage",
    );
    expect(ports.reactivateExactDeferredFunding).not.toHaveBeenCalled();
    expect(f.tx.usageReservation.updateMany).not.toHaveBeenCalled();
  });
  it.each([
    [
      "human takeover",
      (f: ReturnType<typeof fixture>) => {
        f.owner.mode = "HUMAN";
      },
    ],
    [
      "terminal recovery",
      (f: ReturnType<typeof fixture>) => {
        f.owner.recoveryStatus = "COMPLETED";
      },
    ],
    [
      "customer response",
      (f: ReturnType<typeof fixture>) => {
        f.tx.conversationMessage.count
          .mockResolvedValueOnce(0)
          .mockResolvedValueOnce(1);
      },
    ],
    [
      "STOP",
      () => {
        ports.hasLocalNoContact.mockResolvedValue(true);
      },
    ],
    [
      "expired checkout",
      (f: ReturnType<typeof fixture>) => {
        f.tx.backgroundRuntimeConfig.findUnique.mockResolvedValue({
          checkoutRecoveryLifetimeDays: 0,
        });
      },
    ],
    [
      "recipient cooldown",
      () => {
        ports.readRecipientRetryWindow.mockResolvedValue({
          kind: "held",
          reason: "recipient-retry-cooldown",
        });
      },
    ],
  ] as const)("holds %s without reactivation", async (_label, mutate) => {
    const f = fixture();
    mutate(f);
    expect(await f.run()).toEqual(held);
    expect(ports.reactivateExactDeferredFunding).not.toHaveBeenCalled();
    expect(f.tx.usageReservation.updateMany).not.toHaveBeenCalled();
  });
});
