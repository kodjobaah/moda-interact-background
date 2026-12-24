import { describe, expect, it, vi } from "vitest";
import { OutboundProviderFailureService } from "../../../../src/services/outbound-whatsapp-admission/outbound-provider-failure.service.js";

const rejection = (code: string, providerCode?: string) =>
  Object.assign(new Error("provider rejected"), {
    name: "WhatsAppServiceError",
    code,
    providerCode,
  });

function fixture() {
  const tx = {
    $queryRawUnsafe: vi.fn(async () => [
      {
        id: "conversation",
        shopId: "shop",
        recoveryId: "recovery",
        checkoutToken: "checkout",
        recoveryStatus: "MESSAGE_SENT",
        mode: "AI",
        revision: 0,
        inboundVersion: 1,
      },
    ]),
    $queryRaw: vi.fn(async () => [{ id: "row", recipient: "447700900001" }]),
    conversationMessage: {
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => ({
        id: "woo-message",
        conversationId: "conversation",
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        merchantSendCommand: null,
        conversation: { checkoutRecoveryId: "recovery", shopId: "shop" },
      })),
    },
    recoveryOutreachAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
    usageEvent: {
      deleteMany: vi.fn(async () => ({ count: 1 })),
      findMany: vi.fn(async () => [
        {
          id: "usage",
          shopId: "shop",
          quantity: 1,
          sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
          sourceId: "woo-message",
          idempotencyKey: "recovery-outreach:attempt",
        },
      ]),
    },
  };
  const database = {
    ...tx,
    $transaction: async (run: (db: typeof tx) => Promise<unknown>) => run(tx),
  };
  const correction = { afterAutomatedRejection: vi.fn(async () => undefined) };
  return {
    database,
    correction,
    subject: new OutboundProviderFailureService(database as never, correction),
  };
}

describe("ARCH-028-BACKGROUND-006 provider rejection adapter", () => {
  it("leaves the current worker's prepared reply and usage intact when the old lease cleans up", async () => {
    const x = fixture();
    const claimedAt = new Date();
    x.database.$queryRawUnsafe.mockResolvedValueOnce([
      {
        id: "conversation",
        shopId: "shop",
        recoveryId: "recovery",
        checkoutToken: "checkout",
        recoveryStatus: "MESSAGE_SENT",
        mode: "AI",
        revision: 0,
        inboundVersion: 1,
      },
    ]);
    // The final read in failPrepared compares the original timestamp under
    // the Conversation lock even though both attempts have inbound version 1.
    x.database.$queryRawUnsafe.mockImplementation(async () => [
      {
        id: "conversation",
        shopId: "shop",
        recoveryId: "recovery",
        checkoutToken: "checkout",
        recoveryStatus: "MESSAGE_SENT",
        mode: "AI",
        revision: 0,
        inboundVersion: 1,
        processingInboundVersion: 1,
        processingStartedAt: claimedAt,
      },
    ]);
    await x.subject.failPrepared("woo-message", undefined, {
      conversationId: "conversation",
      inboundVersion: 1,
      claimedAt: new Date(claimedAt.getTime() - 120_001),
    });
    expect(x.database.$queryRawUnsafe).toHaveBeenLastCalledWith(
      expect.stringContaining(
        'SELECT "inboundVersion", "processingInboundVersion", "processingStartedAt"',
      ),
      "conversation",
    );
    expect(x.database.conversationMessage.updateMany).not.toHaveBeenCalled();
    expect(x.database.usageEvent.deleteMany).not.toHaveBeenCalled();
  });

  it("sends exact provider-rejected 131026 to correction without first deleting usage", async () => {
    const x = fixture();
    await x.subject.afterProviderError(
      "m-1",
      "447700900001",
      rejection("provider-rejected", "131026"),
    );
    expect(x.correction.afterAutomatedRejection).toHaveBeenCalledWith(
      "m-1",
      "447700900001",
    );
    expect(x.database.usageEvent.deleteMany).not.toHaveBeenCalled();
    expect(x.database.conversationMessage.update).not.toHaveBeenCalled();
  });

  it.each(["131027", "2", "10"])(
    "does not suppress unrelated code %s",
    async (code) => {
      const x = fixture();
      await x.subject.afterProviderError(
        "m-2",
        "447700900001",
        rejection("provider-rejected", code),
      );
      expect(x.correction.afterAutomatedRejection).not.toHaveBeenCalled();
      expect(x.database.conversationMessage.update).toHaveBeenCalledWith({
        where: { id: "m-2" },
        data: {
          status: "FAILED",
          failedAt: expect.any(Date),
          providerFailureCode: code,
        },
      });
      expect(x.database.usageEvent.deleteMany).toHaveBeenCalledOnce();
    },
  );

  it("does not treat a network timeout or invalid response as a definitive rejection", async () => {
    const x = fixture();
    await x.subject.afterProviderError(
      "m",
      "447700900001",
      new Error("socket timeout"),
    );
    await x.subject.afterProviderError(
      "m",
      "447700900001",
      rejection("invalid-provider-response", "131026"),
    );
    await x.subject.afterProviderError(
      "m",
      "447700900001",
      rejection("configuration-missing", "131026"),
    );
    expect(x.correction.afterAutomatedRejection).not.toHaveBeenCalled();
    // configuration failure is definitive but must never create suppression
    expect(x.database.usageEvent.deleteMany).toHaveBeenCalledOnce();
  });

  it("keeps original definitive cleanup with no providerCode", async () => {
    const x = fixture();
    await x.subject.afterProviderError(
      "m-3",
      "447700900001",
      rejection("provider-rejected"),
    );
    expect(x.database.conversationMessage.update).toHaveBeenCalledWith({
      where: { id: "m-3" },
      data: {
        status: "FAILED",
        failedAt: expect.any(Date),
        providerFailureCode: "PROVIDER_REJECTED",
      },
    });
    expect(x.database.usageEvent.deleteMany).toHaveBeenCalledOnce();
  });

  it.each(["2", "131027", undefined])(
    "links the Woo initial failure before removing exact usage on definitive provider failure %s",
    async (providerCode) => {
      const x = fixture();
      await x.subject.afterProviderError(
        "woo-message",
        "447700900001",
        rejection("provider-rejected", providerCode),
        true,
      );
      expect(x.database.conversationMessage.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: "woo-message",
          providerDispatchKey: { not: null },
        }),
        data: {
          status: "FAILED",
          failedAt: expect.any(Date),
          ...(providerCode ? { providerFailureCode: providerCode } : {}),
        },
      });
      expect(
        x.database.recoveryOutreachAttempt.updateMany,
      ).toHaveBeenCalledOnce();
      expect(x.database.usageEvent.deleteMany).toHaveBeenCalledOnce();
      expect(x.correction.afterAutomatedRejection).not.toHaveBeenCalled();
    },
  );

  it("preserves an uncertain Woo outcome without changing FAILED status or usage", async () => {
    const x = fixture();
    await x.subject.afterProviderError(
      "woo-message",
      "447700900001",
      new Error("timeout"),
      true,
    );
    expect(x.database.conversationMessage.update).not.toHaveBeenCalled();
    expect(x.database.usageEvent.deleteMany).not.toHaveBeenCalled();
  });

  it("propagates a Woo provider reconciliation database exception without clearing usage", async () => {
    const x = fixture();
    const databaseFailure = new Error("failed outcome persistence");
    x.database.conversationMessage.updateMany.mockRejectedValueOnce(
      databaseFailure,
    );
    await expect(
      x.subject.afterProviderError(
        "woo-message",
        "447700900001",
        rejection("provider-rejected", "2"),
        true,
      ),
    ).rejects.toBe(databaseFailure);
    expect(x.database.usageEvent.deleteMany).not.toHaveBeenCalled();
  });
});
