import { expect, it, vi } from "vitest";
import type { ConversationTurnFacadeContext } from "../conversation-turn-processor.service.test.js";

export function registerAgentRaceCases(context: ConversationTurnFacadeContext) {
  const { harness, state, first, ConversationTurnProcessor } = context;

  it("suppresses a stale agent response and schedules the newest version", async () => {
    const test = harness();
    test.conversation.hasChanged
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    test.conversation.getTurnState
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(
        state({
          inboundVersion: 4,
          processingInboundVersion: 3,
          processingStartedAt: new Date(first.getTime() + 20_000),
        }),
      );

    await test.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });

    expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
    expect(test.admission.failPrepared).toHaveBeenCalledWith(
      "message-1",
      expect.objectContaining({ claimedAt: expect.any(Date) }),
    );
    expect(test.queue.add).toHaveBeenCalledWith(
      "process-conversation-turn",
      { conversationId: "conversation-1", observedVersion: 4 },
      expect.objectContaining({
        jobId: "conversation-turn__conversation-1__4",
      }),
    );
  });

  it.each(["reserved", "prepared", "permitted"] as const)(
    "finishes a reclaimed shopper turn when A left it %s",
    async (previousStage) => {
      let now = new Date(first.getTime() + 20_000);
      const test = harness({ now: () => now });
      const job = { conversationId: "conversation-1", observedVersion: 3 };
      let current = state({ controlMode: "AI", controlRevision: 0 });
      test.conversation.getTurnState.mockImplementation(async () => current);
      test.conversation.claimTurn.mockImplementation(
        async (conversationId, inboundVersion, claimedAt) => {
          current = {
            ...current,
            processingInboundVersion: inboundVersion,
            processingStartedAt: claimedAt,
          };
          return { conversationId, inboundVersion, claimedAt };
        },
      );
      test.conversation.hasChanged.mockImplementation(
        async (lease) =>
          lease.claimedAt.getTime() !== current.processingStartedAt?.getTime(),
      );
      test.conversation.completeTurn.mockImplementation(async (lease) => {
        if (
          lease.claimedAt.getTime() !== current.processingStartedAt?.getTime()
        )
          return false;
        current = {
          ...current,
          lastProcessedVersion: lease.inboundVersion,
          pendingTurnStartedAt: null,
        };
        return true;
      });
      const generating = Promise.withResolvers<void>();
      const finishA = Promise.withResolvers<{
        replyText: string;
        detectedLanguageTag: null;
        detectedLanguageConfidence: null;
      }>();
      test.runAgent.mockImplementationOnce(async () => {
        generating.resolve();
        return finishA.promise;
      });
      const workerA = test.processor.process(job);
      await generating.promise;

      now = new Date(now.getTime() + 120_001);
      if (previousStage !== "reserved") {
        test.admission.hasConfirmedAgentTurnReceipt
          .mockResolvedValueOnce(previousStage === "permitted")
          .mockResolvedValueOnce(true);
        test.admission.resumePreparedAgentTurn.mockResolvedValueOnce({
          kind: "admitted",
          messageId: "message-1",
          conversationId: "conversation-1",
          terminal: false,
        });
      }

      // Wait for B to acquire its lease, then allow A's stale result back in.
      const claimedB = Promise.withResolvers<void>();
      const resumedB = Promise.withResolvers<void>();
      const resultB =
        previousStage === "reserved"
          ? {
              kind: "admitted",
              messageId: "message-1",
              conversationId: "conversation-1",
              terminal: false,
            }
          : { kind: "suppressed", reason: "duplicate" };
      test.admission.reserve.mockReset().mockImplementationOnce(async () => {
        claimedB.resolve();
        await resumedB.promise;
        return resultB;
      });
      const workerB = test.processor.process(job);
      await claimedB.promise;
      finishA.resolve({
        replyText: "Expired result",
        detectedLanguageTag: null,
        detectedLanguageConfidence: null,
      });
      await workerA;
      expect(current.pendingTurnStartedAt).toBe(first);
      expect(test.admission.failPrepared).not.toHaveBeenCalled();
      expect(test.conversation.releaseTurn).not.toHaveBeenCalled();
      expect(test.logger.info).toHaveBeenCalledWith(
        "whatsapp.turn.lease_lost",
        expect.objectContaining(job),
      );

      resumedB.resolve();
      await workerB;
      expect(current.lastProcessedVersion).toBe(3);
      expect(current.pendingTurnStartedAt).toBeNull();
      expect(test.conversation.completeTurn).toHaveBeenCalledOnce();
      expect(test.admission.sendPreparedText).toHaveBeenCalledTimes(
        previousStage === "reserved" ? 1 : 0,
      );
      expect(test.admission.resumePreparedAgentTurn).toHaveBeenCalledTimes(
        previousStage === "prepared" ? 1 : 0,
      );
      if (previousStage === "reserved")
        expect(test.admission.sendPreparedText).toHaveBeenCalledWith(
          expect.objectContaining({
            messageId: "message-1",
            turnLease: expect.objectContaining({ claimedAt: now }),
          }),
        );
    },
  );

  it("passes the original inbound version through a late ownership check", async () => {
    const test = harness();
    test.conversation.getTurnState.mockResolvedValue(
      state({
        pendingAiControlRevision: 7,
        controlRevision: 7,
      }),
    );
    const ownership = {
      readTurnOwnership: async () => ({
        conversationId: "conversation-1",
        recoveryId: "recovery-1",
        shopId: "shop-1",
        mode: "AI" as const,
        revision: 7,
      }),
      checkAutomatedTurn: vi.fn(async ({ phase }: { phase: string }) => {
        if (phase === "before-provider") {
          test.conversation.getTurnState.mockResolvedValue(
            state({ inboundVersion: 4 }),
          );
        }
        return { kind: "allowed" as const, phase };
      }),
    };
    const processor = new ConversationTurnProcessor({
      queue: test.queue,
      conversation: test.conversation,
      admission: test.admission,
      abuseAdmission: test.abuseAdmission,
      ownership,
      loadTurn: async () => test.loaded,
      runAgent: test.runAgent,
      aiWrapper: test.aiWrapper,
      getResult: (result: any) => result,
      now: () => new Date(first.getTime() + 20_000),
      runtimeConfig: test.runtimeConfig,
      logger: test.logger,
    });

    await processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });

    expect(test.admission.sendPreparedText).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedControlRevision: 7,
        expectedInboundVersion: 3,
      }),
    );
  });

  it.each([
    [
      "AbortError",
      Object.assign(new Error("cancelled"), { name: "AbortError" }),
    ],
    ["ordinary cancellation", new Error("operator cancellation")],
    ["new inbound", new Error("STALE_TURN")],
    ["lease loss", new Error("STALE_TURN")],
  ])(
    "suppresses %s after refresh without send or language mutation",
    async (_name, failure) => {
      const test = harness();
      test.runAgent.mockRejectedValue(failure);

      await expect(
        test.processor.process({
          conversationId: "conversation-1",
          observedVersion: 3,
        }),
      ).rejects.toThrow(failure.message);

      expect(test.admission.reserve).toHaveBeenCalledTimes(1);
      expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
      expect(test.admission.failPrepared).toHaveBeenCalledWith(
        "message-1",
        expect.objectContaining({ claimedAt: expect.any(Date) }),
      );
      expect(test.conversation.applyDetectedLanguage).not.toHaveBeenCalled();
      expect(test.conversation.releaseTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: "conversation-1",
          inboundVersion: 3,
          claimedAt: expect.any(Date),
        }),
      );
    },
  );
}
