import { describe, expect, it, vi } from "vitest";
import {
  agentTextRecipientDigest,
  freezeAgentText,
  readFrozenAgentText,
  readPersistedConversationPlan,
} from "../../../../src/services/conversation-delivery-plan.js";
import { inspectPreparedAgentText } from "../../../../src/services/outbound-whatsapp-admission/prepared-agent-text.js";

const turn = {
  shopId: "shop-1",
  conversationId: "conversation-1",
  observedVersion: 3,
  expectedControlRevision: 4,
  claimedAt: new Date("2026-12-05T12:00:00Z"),
  checkoutRecoveryId: null,
  to: "+447700900000",
};
const receipt = {
  shopId: turn.shopId,
  conversationId: turn.conversationId,
  messageId: "message-1",
  inboundVersion: turn.observedVersion,
  controlRevision: turn.expectedControlRevision,
  firstPair: null,
};
const identity = {
  receipt,
  recoveryId: null,
  recipientDigest: agentTextRecipientDigest(turn.to),
};
const plan = {
  schemaVersion: 1,
  kind: "TEXT",
  body: "Prepared reply",
} as const;
const usage = {
  id: "usage-1",
  shopId: turn.shopId,
  sourceId: receipt.messageId,
  sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
  metric: "OUTBOUND_AUTOMATED_MESSAGE",
  quantity: 1,
  billingPeriodId: "period-1",
  correctionOfUsageEventId: null,
  _count: { corrections: 0 },
};
function fixture() {
  const message = {
    id: receipt.messageId,
    content: plan.body,
    outboundPresentation: freezeAgentText(identity, plan),
  };
  const tx = {
    conversation: {
      findFirst: vi
        .fn()
        .mockResolvedValue({ shopId: turn.shopId, checkoutRecovery: null }),
    },
    usageEvent: {
      findUnique: vi.fn().mockResolvedValue(usage),
      count: vi.fn().mockResolvedValue(0),
    },
    conversationMessage: { findFirst: vi.fn().mockResolvedValue(message) },
  };
  return {
    message,
    tx,
    inspect: (input = turn) => inspectPreparedAgentText(tx as never, input),
  };
}

describe("prepared AI text recovery evidence", () => {
  it("retains the exact body, recipient and turn receipt and rejects tampering", () => {
    const frozen = freezeAgentText(identity, plan);
    expect(readFrozenAgentText(frozen)).toEqual({ plan, agentText: identity });
    expect(readPersistedConversationPlan(frozen)?.plan).toEqual(plan);
    expect(
      readFrozenAgentText({
        ...frozen,
        presentation: { ...plan, body: "Changed" },
      }),
    ).toBeNull();
    expect(
      readFrozenAgentText({
        ...frozen,
        identity: { ...frozen.identity, recipientDigest: "0".repeat(64) },
      }),
    ).toBeNull();
    expect(readFrozenAgentText(plan)).toBeNull();
    expect(() =>
      freezeAgentText({ ...identity, recoveryId: "recovery-1" } as never, plan),
    ).toThrow("INVALID_AGENT_TEXT_PREPARATION");
  });
  it("requires the exact current claim, usage identity and no provider or multipart evidence", async () => {
    const f = fixture();
    expect(await f.inspect()).toMatchObject({
      messageId: receipt.messageId,
      frozen: { plan, agentText: identity },
      billingPeriodId: "period-1",
    });
    expect(f.tx.conversation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: turn.conversationId,
          shopId: turn.shopId,
          checkoutRecoveryId: null,
          inboundVersion: 3,
          controlMode: "AI",
          controlRevision: 4,
          processingInboundVersion: 3,
          processingStartedAt: turn.claimedAt,
          lastProcessedVersion: { lt: 3 },
        }),
      }),
    );
    expect(f.tx.usageEvent.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { idempotencyKey: "agent:conversation-1:3" },
      }),
    );
    expect(f.tx.conversationMessage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: receipt.messageId,
          senderType: "AGENT",
          status: "PENDING",
          allowanceBlockId: null,
          providerMessageId: null,
          providerDispatchKey: null,
          providerDispatchAdmittedAt: null,
          providerDispatchControlRevision: null,
          dispatchProviderAccountId: null,
          dispatchProviderPhoneNumberId: null,
          failedAt: null,
          sentAt: null,
          deliveryParts: { none: {} },
          recoveryOutreachAttempt: null,
          merchantSendCommand: null,
        }),
      }),
    );
  });
  it.each([
    { shopId: "other" },
    { to: "+447700900001" },
    { observedVersion: 4 },
    { expectedControlRevision: 5 },
    { conversationId: "other" },
  ])("holds a mismatched identity %j", async (change) => {
    const f = fixture();
    expect(await f.inspect({ ...turn, ...change })).toBeNull();
  });
  it.each([
    null,
    { ...usage, sourceType: "OUTBOUND_AUTOMATED_TERMINAL" },
    { ...usage, quantity: 0 },
    { ...usage, _count: { corrections: 1 } },
    { ...usage, correctionOfUsageEventId: "correction" },
  ])("does not reuse invalid accounting evidence %j", async (event) => {
    const f = fixture();
    f.tx.usageEvent.findUnique.mockResolvedValue(event);
    expect(await f.inspect()).toBeNull();
    expect(f.tx.conversationMessage.findFirst).not.toHaveBeenCalled();
  });
  it("holds when the claim or pending message no longer exists", async () => {
    const f = fixture();
    f.tx.conversation.findFirst.mockResolvedValueOnce(null);
    expect(await f.inspect()).toBeNull();
    f.tx.conversationMessage.findFirst.mockResolvedValueOnce(null);
    expect(await f.inspect()).toBeNull();
  });
  it("holds unmarked preparations, changed content and multiply owned messages", async () => {
    const f = fixture();
    f.tx.conversationMessage.findFirst.mockResolvedValueOnce({
      ...f.message,
      outboundPresentation: plan,
    });
    expect(await f.inspect()).toBeNull();
    f.tx.conversationMessage.findFirst.mockResolvedValueOnce({
      ...f.message,
      content: "Changed",
    });
    expect(await f.inspect()).toBeNull();
    f.tx.usageEvent.count.mockResolvedValueOnce(1);
    expect(await f.inspect()).toBeNull();
  });
});
