import { describe, expect, it, vi } from "vitest";
import { hasConfirmedAgentTurnReceipt } from "../../../../src/services/outbound-whatsapp-admission/agent-turn-receipt.js";

const identity = {
  shopId: "shop-1",
  conversationId: "conversation-1",
  observedVersion: 3,
};
const usage = {
  shopId: identity.shopId,
  metric: "OUTBOUND_AUTOMATED_MESSAGE",
  quantity: 1,
  sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
  sourceId: "message-1",
};
function fixture(
  event: unknown = usage,
  receipt: unknown = { id: "message-1" },
) {
  const tx = {
    usageEvent: { findUnique: vi.fn().mockResolvedValue(event) },
    conversationMessage: { findFirst: vi.fn().mockResolvedValue(receipt) },
  };
  const database = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
      fn(tx),
    ),
  };
  return {
    tx,
    database,
    check: () => hasConfirmedAgentTurnReceipt(database as never, identity),
  };
}

describe("duplicate AI reservation receipt proof", () => {
  it("checks the exact usage key and persisted message evidence in one snapshot", async () => {
    const f = fixture();
    expect(await f.check()).toBe(true);
    expect(f.tx.usageEvent.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { idempotencyKey: "agent:conversation-1:3" },
      }),
    );
    expect(f.tx.conversationMessage.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "message-1",
          conversationId: "conversation-1",
          senderType: "AGENT",
          direction: "OUTBOUND",
          status: { in: ["SENT", "DELIVERED", "READ"] },
          sentAt: { not: null },
          providerDispatchAdmittedAt: { not: null },
          failedAt: null,
          merchantSendCommand: null,
          recoveryOutreachAttempt: null,
          OR: expect.arrayContaining([
            expect.objectContaining({
              providerMessageId: { not: null },
              deliveryParts: { none: {} },
            }),
            expect.objectContaining({
              providerMessageId: null,
              deliveryParts: expect.objectContaining({
                some: {},
                every: expect.objectContaining({
                  state: { in: ["ACKNOWLEDGED", "DELIVERED", "READ"] },
                  providerMessageId: { not: null },
                }),
              }),
            }),
          ]),
        }),
      }),
    );
    expect(f.database.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "RepeatableRead",
    });
  });
  it.each([
    null,
    { ...usage, shopId: "other" },
    { ...usage, quantity: 0 },
    { ...usage, metric: "OTHER" },
    { ...usage, sourceId: null },
    { ...usage, sourceType: "OTHER" },
  ])("rejects absent or mismatched usage %j", async (event) => {
    const f = fixture(event);
    expect(await f.check()).toBe(false);
    expect(f.tx.conversationMessage.findFirst).not.toHaveBeenCalled();
  });
  it("does not infer delivery from an existing pending reservation", async () => {
    expect(await fixture(usage, null).check()).toBe(false);
  });
  it("recognises the existing terminal usage identity", async () => {
    expect(
      await fixture({
        ...usage,
        sourceType: "OUTBOUND_AUTOMATED_TERMINAL",
      }).check(),
    ).toBe(true);
  });
});
