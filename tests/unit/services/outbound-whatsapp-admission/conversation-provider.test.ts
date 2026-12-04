import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchConversation } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/conversation-provider.js";
import { deliveryLogger } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/logging.js";
import { markSent } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/receipt.js";

vi.mock(
  "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/receipt.js",
  () => ({ markSent: vi.fn() }),
);

vi.mock(
  "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/logging.js",
  () => ({ deliveryLogger: { error: vi.fn() } }),
);

const sender = {
  providerAccountId: "waba-1",
  providerPhoneNumberId: "phone-1",
};
const input: Parameters<typeof dispatchConversation>[1] = {
  shopId: "shop-1",
  conversationId: "conversation-1",
  messageId: "message-1",
  terminal: false,
  executionScope: "general",
  to: "+447400123456",
  outboundText: "Hello",
  plan: undefined,
  previewUrl: false,
  replyToProviderMessageId: "wamid-inbound",
};

function fixture() {
  const provider = {
    sendWhatsAppText: vi.fn().mockResolvedValue({ providerMessageId: "wamid" }),
    sendWhatsAppImage: vi
      .fn()
      .mockResolvedValue({ providerMessageId: "wamid" }),
  };
  const afterProviderError = vi.fn().mockResolvedValue(undefined);
  const ctx = {
    database: {},
    provider,
    providerFailure: { afterProviderError },
  } as unknown as Parameters<typeof dispatchConversation>[0];
  return { ctx, provider, afterProviderError };
}

beforeEach(() => {
  vi.mocked(markSent).mockReset().mockResolvedValue(undefined);
  vi.mocked(deliveryLogger.error).mockClear();
});

describe("conversation provider dispatch", () => {
  it("preserves the frozen sender, false preview and reply reference", async () => {
    const { ctx, provider, afterProviderError } = fixture();
    await expect(dispatchConversation(ctx, input, sender)).resolves.toEqual({
      kind: "admitted",
      shopId: input.shopId,
      conversationId: input.conversationId,
      messageId: input.messageId,
      terminal: false,
      executionScope: "general",
      deliveryOutcome: {
        disposition: "ACCEPTED",
        nextAction: "TRACK_RECEIPTS",
        reasonCode: "PROVIDER_ACCEPTED",
        providerDispatchState: "ACCEPTED",
        stage: "receipt",
      },
    });
    expect(provider.sendWhatsAppText).toHaveBeenCalledExactlyOnceWith({
      to: input.to,
      text: input.outboundText,
      expectedSender: sender,
      previewUrl: false,
      replyToProviderMessageId: "wamid-inbound",
    });
    expect(provider.sendWhatsAppImage).not.toHaveBeenCalled();
    expect(markSent).toHaveBeenCalledExactlyOnceWith(
      ctx,
      input.conversationId,
      input.messageId,
      "wamid",
    );
    expect(afterProviderError).not.toHaveBeenCalled();
  });

  it("omits absent optional provider properties", async () => {
    const { ctx, provider } = fixture();
    await dispatchConversation(
      ctx,
      { ...input, previewUrl: undefined, replyToProviderMessageId: undefined },
      sender,
    );
    expect(provider.sendWhatsAppText).toHaveBeenCalledExactlyOnceWith({
      to: input.to,
      text: input.outboundText,
      expectedSender: sender,
    });
  });

  it("dispatches the frozen image caption and reply reference", async () => {
    const { ctx, provider } = fixture();
    // The caller has already validated and frozen this presentation plan.
    const plan = {
      kind: "BRAND_IMAGE",
      body: "Frozen caption",
      image: { publicUrl: "https://example.com/image.png" },
    } as NonNullable<typeof input.plan>;
    await dispatchConversation(ctx, { ...input, plan }, sender);
    expect(provider.sendWhatsAppImage).toHaveBeenCalledExactlyOnceWith({
      to: input.to,
      link: "https://example.com/image.png",
      caption: "Frozen caption",
      expectedSender: sender,
      replyToProviderMessageId: "wamid-inbound",
    });
    expect(provider.sendWhatsAppText).not.toHaveBeenCalled();
    expect(markSent).toHaveBeenCalledOnce();
  });

  it("reconciles provider errors and propagates the original error", async () => {
    const { ctx, provider, afterProviderError } = fixture();
    const error = new Error("provider error");
    provider.sendWhatsAppText.mockRejectedValueOnce(error);
    await expect(dispatchConversation(ctx, input, sender)).rejects.toBe(error);
    expect(afterProviderError).toHaveBeenCalledExactlyOnceWith(
      input.messageId,
      input.to,
      error,
    );
    expect(markSent).not.toHaveBeenCalled();
    expect(deliveryLogger.error).toHaveBeenCalledWith(
      "outbound.conversation.send.failed",
      expect.objectContaining({
        deliveryOutcome: expect.objectContaining({
          disposition: "RECONCILE",
          providerDispatchState: "UNKNOWN",
        }),
        sourceError: expect.objectContaining({ message: "provider error" }),
      }),
    );
  });

  it("propagates reconciliation errors without writing a receipt", async () => {
    const { ctx, provider, afterProviderError } = fixture();
    const error = new Error("reconciliation error");
    provider.sendWhatsAppText.mockRejectedValueOnce(
      new Error("provider error"),
    );
    afterProviderError.mockRejectedValueOnce(error);
    await expect(dispatchConversation(ctx, input, sender)).rejects.toBe(error);
    expect(markSent).not.toHaveBeenCalled();
    expect(deliveryLogger.error).toHaveBeenCalledWith(
      "outbound.conversation.reconciliation.failed",
      expect.objectContaining({
        sendError: expect.objectContaining({ message: "provider error" }),
        reconciliationError: expect.objectContaining({
          message: "reconciliation error",
        }),
      }),
    );
  });

  it("does not classify a receipt failure as a provider rejection", async () => {
    const { ctx, provider, afterProviderError } = fixture();
    const error = new Error("receipt error");
    vi.mocked(markSent).mockRejectedValueOnce(error);
    await expect(dispatchConversation(ctx, input, sender)).rejects.toBe(error);
    expect(provider.sendWhatsAppText).toHaveBeenCalledOnce();
    expect(afterProviderError).not.toHaveBeenCalled();
    expect(deliveryLogger.error).toHaveBeenCalledWith(
      "outbound.conversation.send.failed",
      expect.objectContaining({
        deliveryOutcome: expect.objectContaining({
          disposition: "RECONCILE",
          providerDispatchState: "ACCEPTED",
          reasonCode: "RECEIPT_PERSISTENCE_FAILED",
        }),
      }),
    );
  });
});
