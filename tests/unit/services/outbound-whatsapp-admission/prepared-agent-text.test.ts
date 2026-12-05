import { describe, expect, it, vi } from "vitest";
import {
  agentTextRecipientDigest,
  freezeAgentText,
  readFrozenAgentText,
  readFrozenRecoveryAgentReply,
  readPersistedConversationPlan,
} from "../../../../src/services/conversation-delivery-plan.js";
import { withRecoveryShopHeader } from "../../../../src/services/conversation-wrappers/recovery-shop-header.js";
import { withRecoveryCheckoutFooter } from "../../../../src/services/conversation-wrappers/recovery-checkout-footer.js";
import { wrapperApplicationKey } from "../../../../src/services/conversation-wrappers/application-key.js";
import { checkPreparedPresentation } from "../../../../src/services/recovery-conversation/outbound-send-fence/presentation.js";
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

describe("prepared checkout-recovery replies", () => {
  const header = {
    schemaVersion: 1,
    shopId: turn.shopId,
    name: "Test Shop",
    websiteUrl: "https://store.example.com",
  } as const;
  const checkoutUrl = "https://store.example.com/checkout";
  const plan = {
    schemaVersion: 1,
    kind: "TEXT",
    body: "Test Shop · https://store.example.com",
  } as const;

  function recoveryFixture(platform: "SHOPIFY" | "WOOCOMMERCE" = "SHOPIFY") {
    const recoveryTurn = { ...turn, checkoutRecoveryId: "recovery-1" };
    const replyPlan = {
      ...plan,
      body: withRecoveryShopHeader(
        withRecoveryCheckoutFooter("Prepared reply", checkoutUrl),
        header,
      ),
    };
    const productContextUpdate = {
      schemaVersion: 1 as const,
      shopId: turn.shopId,
      conversationId: turn.conversationId,
      platform,
      references: [],
      updatedAt: "2026-12-05T12:00:00Z",
    };
    const wrapper = {
      wrapperDefinitionId: "wrapper-1",
      localeId: "en",
      contentHash: "locale-hash",
      slotEditVersion: 2,
      responseDigest: "response-digest",
      bindsPlan: true,
    };
    const applicationKey = wrapperApplicationKey({
      ...wrapper,
      editVersion: wrapper.slotEditVersion,
      conversationId: turn.conversationId,
      messageIdentity: receipt.messageId,
      source: "AI",
      body: replyPlan.body,
      deliveryPlan: replyPlan,
      recoveryCheckoutUrl: checkoutUrl,
      recoveryShopHeader: header,
    });
    const replay = {
      ...identity,
      recoveryId: recoveryTurn.checkoutRecoveryId,
      evidence: {
        checkoutUrl,
        header,
        productContextUpdate,
        wrapper: { ...wrapper, applicationKey },
      },
    };
    const frozen = freezeAgentText(replay, replyPlan);
    return { recoveryTurn, replay, replyPlan, frozen, productContextUpdate };
  }

  it.each(["SHOPIFY", "WOOCOMMERCE"] as const)(
    "resumes the original %s reply and product proposal from its existing allowance",
    async (platform) => {
      const { recoveryTurn, replay, replyPlan, frozen } =
        recoveryFixture(platform);
      const { tx } = fixture();
      tx.conversation.findFirst.mockResolvedValue({
        shopId: null,
        checkoutRecovery: { shopId: turn.shopId, status: "ENGAGED" },
      });
      tx.conversationMessage.findFirst.mockResolvedValue({
        id: receipt.messageId,
        content: replyPlan.body,
        outboundPresentation: frozen,
      });
      const inspect = () => inspectPreparedAgentText(tx as never, recoveryTurn);
      expect(await inspect()).toMatchObject({
        frozen: { plan: replyPlan, agentText: replay },
      });
      expect(tx.conversationMessage.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            allowanceBlockId: { not: null },
            providerDispatchAdmittedAt: null,
            deliveryParts: { none: {} },
          }),
        }),
      );
      expect(
        readFrozenRecoveryAgentReply({ ...frozen, presentation: plan }),
      ).toBeNull();
      tx.conversationMessage.findFirst.mockResolvedValueOnce({
        id: receipt.messageId,
        content: replyPlan.body,
        outboundPresentation: replyPlan,
      });
      expect(await inspect()).toBeNull();
    },
  );

  it("rechecks the current checkout URL and original product proposal inside final admission", async () => {
    const { replay, replyPlan, frozen, productContextUpdate } =
      recoveryFixture();
    const stored = [{ outboundPresentation: frozen, content: replyPlan.body }];
    const checkout = {
      domain: "store.example.com",
      checkoutUrl,
      expiredAt: null,
      lastExternalActivityAt: new Date(),
      checkoutRecoveryLifetimeDays: 21,
    };
    const tx = { $queryRawUnsafe: vi.fn() };
    const input = {
      senderType: "AGENT" as const,
      deliveryKind: "TEXT" as const,
      shopId: turn.shopId,
      conversationId: turn.conversationId,
      recoveryId: replay.recoveryId,
      expectedInboundVersion: turn.observedVersion,
      expectedControlRevision: turn.expectedControlRevision,
      expectedContent: replyPlan.body,
      deliveryPlan: replyPlan,
      presentationReceipt: receipt,
      recoveryShopHeader: header,
      recipient: turn.to,
      agentTextReplay: replay,
      productContextUpdate,
      now: new Date(),
    };
    const context = {
      id: turn.conversationId,
      shopId: turn.shopId,
      recoveryId: replay.recoveryId,
    };
    const check = (request = input) =>
      checkPreparedPresentation(
        tx as never,
        request,
        context as never,
        receipt.messageId,
      );
    tx.$queryRawUnsafe
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce([checkout]);
    expect(await check()).toBeNull();
    tx.$queryRawUnsafe
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce([
        { ...checkout, checkoutUrl: checkoutUrl + "/changed" },
      ]);
    expect(await check()).toMatchObject({
      reason: "prepared-checkout-url-stale",
    });
    tx.$queryRawUnsafe
      .mockResolvedValueOnce(stored)
      .mockResolvedValueOnce([
        { ...checkout, checkoutRecoveryLifetimeDays: 0 },
      ]);
    expect(await check()).toMatchObject({
      reason: "prepared-checkout-url-stale",
    });
    tx.$queryRawUnsafe.mockResolvedValueOnce(stored);
    expect(
      await check({
        ...input,
        productContextUpdate: {
          ...productContextUpdate,
          updatedAt: "2026-12-05T13:00:00Z",
        },
      }),
    ).toMatchObject({ reason: "invalid-presentation" });
  });
});
