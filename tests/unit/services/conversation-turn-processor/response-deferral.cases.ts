import { expect, it, vi } from "vitest";
import { DelayedError } from "bullmq";
import { readDeliveryContinuityPolicy } from "../../../../src/services/platform-configuration/consumers.js";
import { DELIVERY_CONTINUITY_DEFAULTS } from "../../../../src/services/platform-configuration/delivery-continuity-policy.js";
import type { ConversationTurnFacadeContext } from "../conversation-turn-processor.service.js";

export function registerResponseDeferralCases({
  harness,
}: ConversationTurnFacadeContext) {
  const job = { conversationId: "conversation-1", observedVersion: 3 };
  const deferred = (reasonCode: string, stage = "moderation") => ({
    kind: "suppressed",
    reason: "conversation-invalid",
    deliveryOutcome: {
      disposition: "DEFERRED",
      reasonCode,
      providerDispatchState: "NOT_DISPATCHED",
      stage,
      nextAction: "RESUME_WHEN_ELIGIBLE",
    },
  });
  function expectPending(t: ReturnType<typeof harness>) {
    expect(t.conversation.completeTurn).not.toHaveBeenCalled();
    expect(t.conversation.releaseTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conversation-1",
        inboundVersion: 3,
        claimedAt: expect.any(Date),
      }),
    );
    expect(t.queue.add).toHaveBeenCalledWith(
      "process-conversation-turn",
      job,
      expect.objectContaining({
        jobId: "conversation-turn__conversation-1__3",
        delay: 30_000,
      }),
    );
  }
  it("uses the current platform AI retry delay instead of the original thirty seconds", async () => {
    vi.mocked(readDeliveryContinuityPolicy).mockResolvedValueOnce({
      ...DELIVERY_CONTINUITY_DEFAULTS,
      aiResponseRetryDelayMs: 47_000,
    });
    const t = harness();
    t.admission.reserve.mockResolvedValueOnce({
      kind: "suppressed",
      reason: "subscription-frozen",
    });
    await t.processor.process(job);
    expect(t.queue.add).toHaveBeenCalledWith(
      "process-conversation-turn",
      job,
      expect.objectContaining({ delay: 47_000 }),
    );
    expect(t.conversation.completeTurn).not.toHaveBeenCalled();
  });
  it.each(["SUBSCRIPTION_FROZEN", "SYNC_ERROR"])(
    "preserves the pending turn on shop denial %s",
    async (reason) => {
      const t = harness();
      t.loadTurn.mockResolvedValue({
        ...t.loaded,
        shopUnavailable: true,
        shopUnavailableReason: reason,
      });
      await t.processor.process(job);
      expectPending(t);
      expect(t.admission.reserve).not.toHaveBeenCalled();
      expect(t.runAgent).not.toHaveBeenCalled();
    },
  );
  it.each(["subscription-frozen", "allowance-funding-held"])(
    "defers a temporary reservation refusal %s and resumes the original key",
    async (reason) => {
      const t = harness();
      t.admission.reserve.mockResolvedValueOnce({ kind: "suppressed", reason });
      await t.processor.process(job);
      expectPending(t);
      expect(t.runAgent).not.toHaveBeenCalled();
      await t.processor.process(job);
      expect(t.runAgent).toHaveBeenCalledOnce();
      expect(t.admission.sendPreparedText).toHaveBeenCalledOnce();
      for (const [input] of t.admission.reserve.mock.calls) {
        expect(input.idempotencyKey).toBe("agent:conversation-1:3");
      }
      expect(t.conversation.completeTurn).toHaveBeenCalledOnce();
    },
  );
  it.each([false, true])(
    "requires persisted receipt proof before completing a duplicate (confirmed=%s)",
    async (confirmed) => {
      const t = harness();
      t.admission.reserve.mockResolvedValue({
        kind: "suppressed",
        reason: "duplicate",
      });
      t.admission.hasConfirmedAgentTurnReceipt.mockResolvedValue(confirmed);
      await t.processor.process(job);
      expect(t.admission.hasConfirmedAgentTurnReceipt).toHaveBeenCalledWith({
        shopId: "shop-1",
        ...job,
      });
      expect(t.runAgent).not.toHaveBeenCalled();
      expect(t.admission.sendPreparedText).not.toHaveBeenCalled();
      if (confirmed) expect(t.conversation.completeTurn).toHaveBeenCalledOnce();
      else expectPending(t);
    },
  );
  it.each([
    { confirmed: false, recoveryId: null },
    { confirmed: true, recoveryId: null },
    { confirmed: false, recoveryId: "recovery-1" },
    { confirmed: true, recoveryId: "recovery-1" },
  ])(
    "resumes the prepared duplicate without generating again ($confirmed, $recoveryId)",
    async ({ confirmed, recoveryId }) => {
      const t = harness();
      if (recoveryId)
        t.loadTurn.mockResolvedValue({
          ...t.loaded,
          conversationType: "RECOVERY",
          checkoutRecoveryId: recoveryId,
        });
      t.conversation.getTurnState.mockResolvedValue({
        inboundVersion: 3,
        lastProcessedVersion: 0,
        lastInboundAt: new Date("2026-09-08T12:00:03Z"),
        pendingTurnStartedAt: new Date("2026-09-08T12:00:00Z"),
        pendingAiNotBeforeAt: null,
        pendingAiControlRevision: recoveryId ? 4 : null,
        controlMode: "AI",
        controlRevision: 4,
        processingInboundVersion: null,
        processingStartedAt: null,
      });
      t.admission.reserve.mockResolvedValue({
        kind: "suppressed",
        reason: "duplicate",
      });
      t.admission.hasConfirmedAgentTurnReceipt
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(confirmed);
      t.admission.resumePreparedAgentTurn.mockResolvedValue({
        kind: "admitted",
        shopId: "shop-1",
        conversationId: job.conversationId,
        messageId: "original-message",
        terminal: false,
      });
      await t.processor.process(job);
      expect(t.admission.resumePreparedAgentTurn).toHaveBeenCalledOnce();
      expect(t.admission.resumePreparedAgentTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          ...job,
          expectedControlRevision: 4,
          checkoutRecoveryId: recoveryId,
          to: t.loaded.to,
          claimedAt: expect.any(Date),
        }),
      );
      expect(t.runAgent).not.toHaveBeenCalled();
      expect(t.admission.sendPreparedText).not.toHaveBeenCalled();
      expect(t.admission.reserve).toHaveBeenCalledOnce();
      expect(t.admission.failPrepared).not.toHaveBeenCalled();
      if (confirmed) expect(t.conversation.completeTurn).toHaveBeenCalledOnce();
      else expectPending(t);
    },
  );
  it.each([false, true])(
    "defers known outbound moderation retries (terminal=%s)",
    async (terminal) => {
      const t = harness();
      t.admission.reserve.mockResolvedValue({
        kind: "admitted",
        messageId: "message-1",
        conversationId: job.conversationId,
        terminal,
      });
      t.admission.sendPreparedText.mockResolvedValue(
        deferred("MODERATION_RETRY"),
      );
      await t.processor.process(job);
      expectPending(t);
      expect(t.admission.sendPreparedText).toHaveBeenCalledOnce();
      expect(t.admission.failPrepared).not.toHaveBeenCalled();
    },
  );
  it("moves the existing active job to delayed without scheduling a second job", async () => {
    const t = harness();
    t.admission.reserve.mockResolvedValue({
      kind: "suppressed",
      reason: "subscription-frozen",
    });
    const activeJob = {
      id: "conversation-turn__conversation-1__3",
      token: "worker-token",
      moveToDelayed: vi.fn().mockResolvedValue(undefined),
    };
    await expect(t.processor.process(job, activeJob)).rejects.toBeInstanceOf(
      DelayedError,
    );
    expect(activeJob.moveToDelayed).toHaveBeenCalledWith(
      expect.any(Number),
      "worker-token",
    );
    expect(t.conversation.releaseTurn).toHaveBeenCalledOnce();
    expect(t.conversation.completeTurn).not.toHaveBeenCalled();
    expect(t.queue.add).not.toHaveBeenCalled();
  });
  it("keeps the pending turn discoverable when scheduling fails", async () => {
    const t = harness();
    t.admission.reserve.mockResolvedValue({
      kind: "suppressed",
      reason: "subscription-frozen",
    });
    t.queue.add.mockRejectedValue(new Error("Redis unavailable"));
    await expect(t.processor.process(job)).rejects.toThrow("Redis unavailable");
    expect(t.conversation.completeTurn).not.toHaveBeenCalled();
    expect(t.conversation.releaseTurn).toHaveBeenCalledOnce();
    expect(t.admission.sendPreparedText).not.toHaveBeenCalled();
  });
}
