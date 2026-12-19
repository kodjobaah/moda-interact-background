import { describe, expect, it, vi } from "vitest";
import { canSupersedeSentRecovery } from "../../src/domain/sent-recovery-resumption.js";
import { closeUnsentApprovalCheckout } from "../../src/services/checkout-recovery/pending-approval-resumption.js";

const at = new Date("2026-12-19T11:00:00.000Z");
const delivered = {
  direction: "OUTBOUND",
  conversationId: "conv",
  status: "DELIVERED",
  sentAt: at,
  providerMessageId: "wamid.known",
  failedAt: null,
};
const recovery = {
  status: "MESSAGE_SENT",
  lastExternalActivityAt: new Date("2026-12-19T10:30:00.000Z"),
  messageSentAt: at,
  completedAt: null,
  expiredAt: null,
  conversation: { id: "conv", controlMode: "AI" },
  outreachAttempts: [
    { sequence: 1, trigger: "INITIAL", outboundMessage: delivered },
  ],
};

describe("Shopify checkout activity after an automated send", () => {
  it("can start a new cycle only after later checkout activity", () => {
    expect(canSupersedeSentRecovery(recovery, new Date(at.getTime() + 1))).toBe(
      true,
    );
    expect(canSupersedeSentRecovery(recovery, at)).toBe(false);
    expect(
      canSupersedeSentRecovery(recovery, recovery.lastExternalActivityAt),
    ).toBe(false);
  });

  it("keeps pending or foreign conversation evidence and merchant-controlled cycles closed to automatic reentry", () => {
    const resumed = new Date(at.getTime() + 1);
    const attempt = recovery.outreachAttempts[0];
    for (const outboundMessage of [
      { ...delivered, providerMessageId: null, status: "PENDING" },
      { ...delivered, conversationId: "unrelated" },
    ]) {
      expect(
        canSupersedeSentRecovery(
          { ...recovery, outreachAttempts: [{ ...attempt, outboundMessage }] },
          resumed,
        ),
      ).toBe(false);
    }
    expect(
      canSupersedeSentRecovery(
        { ...recovery, conversation: { id: "conv", controlMode: "HUMAN" } },
        resumed,
      ),
    ).toBe(false);
    expect(
      canSupersedeSentRecovery({ ...recovery, completedAt: resumed }, resumed),
    ).toBe(false);
  });
});

it("cancels an unapproved first attempt and records the next cycle on newer checkout activity", async () => {
  const id = {
    id: "recovery",
    shopId: "shop",
    checkoutToken: "checkout",
    generation: 1,
  };
  const activity = new Date(at.getTime() + 1);
  const tx = {
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce([{ id: id.shopId }])
      .mockResolvedValueOnce([{ id: id.id }]),
    recoveryOutreachAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
    checkoutRecoveryStatusHistory: { create: vi.fn() },
  };
  const db = {
    $queryRaw: vi.fn(async () => [{ id: id.id }]),
    $transaction: (run: (client: typeof tx) => unknown) => run(tx),
  };
  expect(await closeUnsentApprovalCheckout(db as never, id, activity)).toBe(
    true,
  );
  const predicate = tx.$queryRaw.mock.calls[1][2];
  expect(predicate.sql).toContain('r."manualApprovalGrantedAt" IS NULL');
  expect(predicate.sql).toContain('r."messageSentAt" IS NULL');
  expect(predicate.values).toEqual([
    id.id,
    id.shopId,
    id.checkoutToken,
    id.generation,
    activity,
    activity,
  ]);
  expect(tx.checkoutRecoveryStatusHistory.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      reason: "CHECKOUT_RESUMED",
      metadata: { nextGeneration: 2, activityAt: activity.toISOString() },
    }),
  });
  tx.$queryRaw
    .mockResolvedValueOnce([{ id: id.shopId }])
    .mockResolvedValueOnce([]);
  expect(await closeUnsentApprovalCheckout(db as never, id, activity)).toBe(
    false,
  );
  expect(tx.recoveryOutreachAttempt.updateMany).toHaveBeenCalledTimes(1);
});
