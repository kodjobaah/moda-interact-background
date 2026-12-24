import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { TERMINAL_MESSAGE } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery.service.js";
import {
  admissionHarness,
  baseAdmissionInput,
} from "./outbound-admission.test-support.js";

describe("OutboundAdmissionReservationService", () => {
  it.each([
    {
      worker: "former owner",
      providerPermit: false,
      expected: "turn-lease-lost",
    },
    { worker: "current owner", providerPermit: false, expected: "admitted" },
    { worker: "current owner", providerPermit: true, expected: "duplicate" },
  ])(
    "handles $worker with provider permit=$providerPermit",
    async ({ worker, providerPermit, expected }) => {
      const test = admissionHarness();
      const claimedAt = new Date();
      const query = test.database.$queryRawUnsafe.getMockImplementation()!;
      test.database.$queryRawUnsafe.mockImplementation(
        async (statement, ...args) =>
          statement.includes(
            'SELECT "inboundVersion", "processingInboundVersion", "processingStartedAt"',
          )
            ? [
                {
                  inboundVersion: 3,
                  processingInboundVersion: 3,
                  processingStartedAt: claimedAt,
                },
              ]
            : query(statement, ...args),
      );
      test.transaction.usageEvent.findUnique.mockResolvedValue({
        sourceId: "existing-reply",
      });
      const findMessage = vi
        .fn()
        .mockResolvedValue(
          providerPermit ? null : { outboundPresentation: null },
        );
      Object.assign(test.transaction.conversationMessage, {
        findFirst: findMessage,
      });
      Object.assign(test.transaction.usageEvent, {
        findFirst: vi
          .fn()
          .mockResolvedValue({ sourceType: "OUTBOUND_AUTOMATED_MESSAGE" }),
      });

      const result = await test.reservation.reserve({
        ...baseAdmissionInput,
        senderType: "AGENT",
        idempotencyKey: "agent:conversation-1:3",
        turnLease: {
          conversationId: "conversation-1",
          inboundVersion: 3,
          claimedAt:
            worker === "current owner"
              ? claimedAt
              : new Date(claimedAt.getTime() - 120_001),
        },
      });
      if (expected === "admitted")
        expect(result).toMatchObject({
          kind: "admitted",
          messageId: "existing-reply",
        });
      else
        expect(result).toMatchObject({ kind: "suppressed", reason: expected });
      if (worker === "former owner") expect(findMessage).not.toHaveBeenCalled();
      else
        expect(findMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              conversationId: "conversation-1",
              providerDispatchKey: null,
              providerDispatchAdmittedAt: null,
              deliveryParts: { none: {} },
            }),
          }),
        );
      expect(
        test.transaction.conversationMessage.create,
      ).not.toHaveBeenCalled();
      expect(test.transaction.usageEvent.create).not.toHaveBeenCalled();
    },
  );

  it("rejects an incomplete admission identity", async () => {
    const test = admissionHarness();

    await expect(
      test.reservation.reserve({
        ...baseAdmissionInput,
        shopId: " ",
      }),
    ).rejects.toThrow(
      "Outbound WhatsApp admission requires shopId, conversationId and idempotencyKey",
    );
  });

  it("retries a serializable P2034 conflict without widening the retry scope", async () => {
    const test = admissionHarness();
    const conflict = new Prisma.PrismaClientKnownRequestError(
      "write conflict",
      {
        code: "P2034",
        clientVersion: "test",
      },
    );
    const execute = test.database.$transaction.getMockImplementation();
    test.database.$transaction
      .mockRejectedValueOnce(conflict)
      .mockImplementation(execute!);

    await expect(
      test.reservation.reserve(baseAdmissionInput),
    ).resolves.toMatchObject({
      kind: "admitted",
      messageId: "message-1",
    });
    expect(test.database.$transaction).toHaveBeenCalledTimes(2);
  });

  it("restarts initial admission after a transaction closes during the attempt lookup", async () => {
    const test = admissionHarness({ recoveryLinked: true });
    const error = new Prisma.PrismaClientKnownRequestError(
      "Transaction API error: Transaction not found.",
      { code: "P2028", clientVersion: "test" },
    );
    test.transaction.recoveryOutreachAttempt.findFirst
      .mockRejectedValueOnce(error)
      .mockResolvedValue({ id: "attempt-1" });
    await expect(
      test.reservation.reserve({
        ...baseAdmissionInput,
        senderType: "AUTOMATION",
        idempotencyKey: "recovery-outreach:attempt-1",
        recoveryCreditSourceKey: "recovery:shop-1:attempt-1",
        initialOutreach: {
          shopId: "shop-1",
          recoveryId: "recovery-1",
          outreachAttemptId: "attempt-1",
        },
      }),
    ).resolves.toMatchObject({ kind: "admitted", messageId: "message-1" });
    expect(test.database.$transaction).toHaveBeenCalledTimes(2);
    expect(
      test.transaction.recoveryOutreachAttempt.findFirst,
    ).toHaveBeenCalledTimes(2);
    expect(test.transaction.usageEvent.findUnique).toHaveBeenCalledTimes(2);
    expect(test.transaction.conversationMessage.create).toHaveBeenCalledTimes(
      1,
    );
    expect(test.transaction.usageEvent.create).toHaveBeenCalledTimes(1);
    expect(test.providerMock.sendWhatsAppTemplate).not.toHaveBeenCalled();
  });

  it("rereads durable usage after a lost transaction result without creating a second message", async () => {
    const test = admissionHarness();
    const error = new Prisma.PrismaClientKnownRequestError(
      "Transaction API error: Transaction not found.",
      { code: "P2028", clientVersion: "test" },
    );
    test.database.$transaction.mockRejectedValueOnce(error);
    // Simulate durable evidence becoming visible between attempts.
    test.transaction.usageEvent.findUnique.mockResolvedValue({
      sourceId: "message-existing",
    });
    await expect(test.reservation.reserve(baseAdmissionInput)).resolves.toEqual(
      { kind: "suppressed", reason: "duplicate" },
    );
    expect(test.database.$transaction).toHaveBeenCalledTimes(2);
    expect(test.transaction.conversationMessage.create).not.toHaveBeenCalled();
    expect(test.transaction.usageEvent.create).not.toHaveBeenCalled();
    expect(test.providerMock.sendWhatsAppTemplate).not.toHaveBeenCalled();
  });

  it("finds an existing durable admission by idempotency key", async () => {
    const test = admissionHarness({
      existing: { sourceId: "message-existing" },
    });

    await expect(
      test.reservation.findExistingAdmission("outbound-existing"),
    ).resolves.toMatchObject({
      id: "message-existing",
      conversationId: "conversation-1",
      status: "PENDING",
    });
    expect(
      test.transaction.conversationMessage.findUnique,
    ).toHaveBeenCalledWith({
      where: { id: "message-existing" },
      select: {
        id: true,
        conversationId: true,
        status: true,
        sentAt: true,
        providerFailureCode: true,
      },
    });
  });

  it("checks a missing historical recovery attempt when the usage row is gone", async () => {
    const test = admissionHarness();

    await expect(
      test.reservation.findExistingAdmission("recovery-outreach:attempt-old"),
    ).resolves.toBeNull();

    expect(
      test.transaction.recoveryOutreachAttempt.findUnique,
    ).toHaveBeenCalledWith({
      where: { id: "attempt-old" },
      select: {
        checkoutRecovery: { select: { shopId: true } },
        outboundMessage: {
          select: {
            id: true,
            conversationId: true,
            status: true,
            sentAt: true,
            providerFailureCode: true,
          },
        },
      },
    });
  });

  it("retains the failed recovery-attempt fence after its hard-limit usage row is removed", async () => {
    const test = admissionHarness();
    const failedMessage = {
      id: "message-failed",
      conversationId: "conversation-1",
      status: "FAILED",
      sentAt: null,
      providerFailureCode: "131026",
    };
    test.transaction.recoveryOutreachAttempt.findUnique.mockResolvedValue({
      checkoutRecovery: { shopId: "shop-1" },
      outboundMessage: failedMessage,
    });
    const idempotencyKey = "recovery-outreach:attempt-failed";

    await expect(
      test.reservation.findExistingAdmission(idempotencyKey),
    ).resolves.toEqual(failedMessage);
    await expect(
      test.reservation.reserve({ ...baseAdmissionInput, idempotencyKey }),
    ).resolves.toEqual({ kind: "suppressed", reason: "duplicate" });

    expect(
      test.transaction.recoveryOutreachAttempt.findUnique,
    ).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "attempt-failed" } }),
    );
    expect(test.transaction.conversationMessage.create).not.toHaveBeenCalled();
    expect(test.transaction.usageEvent.create).not.toHaveBeenCalled();
  });

  it("suppresses a duplicate before creating another message", async () => {
    const test = admissionHarness({
      existing: { sourceId: "message-existing" },
    });

    await expect(test.reservation.reserve(baseAdmissionInput)).resolves.toEqual(
      {
        kind: "suppressed",
        reason: "duplicate",
      },
    );

    expect(test.transaction.conversationMessage.create).not.toHaveBeenCalled();
    expect(test.transaction.usageEvent.create).not.toHaveBeenCalled();
  });

  it("rejects a conversation owned by another shop", async () => {
    const test = admissionHarness();
    test.transaction.conversation.findUnique.mockResolvedValue({
      shopId: "shop-other",
      checkoutRecovery: null,
    });

    await expect(test.reservation.reserve(baseAdmissionInput)).resolves.toEqual(
      {
        kind: "suppressed",
        reason: "conversation-invalid",
      },
    );
  });

  it("suppresses admission while automated WhatsApp is paused", async () => {
    const test = admissionHarness({
      policy: { automatedWhatsappPaused: true },
    });

    await expect(test.reservation.reserve(baseAdmissionInput)).resolves.toEqual(
      {
        kind: "suppressed",
        reason: "paused",
      },
    );
    expect(test.transaction.conversationMessage.create).not.toHaveBeenCalled();
  });

  it("persists PENDING message and usage intent in the same serializable admission", async () => {
    const test = admissionHarness({
      policy: { billingPeriod: { id: "billing-period-1" } },
    });

    await expect(
      test.reservation.reserve({ ...baseAdmissionInput, content: "Hello" }),
    ).resolves.toMatchObject({
      kind: "admitted",
      messageId: "message-1",
      conversationId: "conversation-1",
      terminal: false,
      executionScope: "general",
    });

    expect(test.database.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      { isolationLevel: "Serializable" },
    );
    expect(test.transaction.conversationMessage.create).toHaveBeenCalledWith({
      data: {
        conversationId: "conversation-1",
        direction: "OUTBOUND",
        senderType: "AGENT",
        status: "PENDING",
        content: "Hello",
      },
      select: { id: true },
    });
    expect(test.transaction.usageEvent.create).toHaveBeenCalledWith({
      data: {
        shopId: "shop-1",
        metric: "OUTBOUND_AUTOMATED_MESSAGE",
        quantity: 1,
        idempotencyKey: "outbound-1",
        sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
        sourceId: "message-1",
        billingPeriodId: "billing-period-1",
      },
    });
  });

  it("reserves the terminal slot once and persists deterministic terminal content", async () => {
    const test = admissionHarness({
      usageRows: [{ sourceType: "OUTBOUND_AUTOMATED_MESSAGE", quantity: 2 }],
    });

    const terminal = await test.reservation.reserve(baseAdmissionInput);
    const duplicateTerminal = await test.reservation.reserve({
      ...baseAdmissionInput,
      idempotencyKey: "outbound-2",
    });

    expect(terminal).toMatchObject({ kind: "admitted", terminal: true });
    expect(test.messages.get("message-1")?.content).toBe(TERMINAL_MESSAGE);
    expect(duplicateTerminal).toEqual({
      kind: "suppressed",
      reason: "terminal-already-used",
    });
  });

  it("counts automated outbound usage only for the target conversation", async () => {
    const test = admissionHarness({
      policy: { outboundHardLimit: 4, terminalMessageReservedSlots: 1 },
      conversationMessages: [
        { id: "a-1", conversationId: "conversation-a" },
        { id: "a-2", conversationId: "conversation-a" },
        { id: "b-1", conversationId: "conversation-b" },
      ],
      usageRows: [
        {
          sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
          quantity: 1,
          sourceId: "a-1",
        },
        {
          sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
          quantity: 1,
          sourceId: "a-2",
        },
        { sourceType: "CUSTOMER_INBOUND", quantity: 100, sourceId: "b-1" },
      ],
    });
    test.transaction.conversation.findUnique.mockResolvedValue({
      shopId: "shop-1",
      checkoutRecovery: null,
    });

    const conversationA = await test.reservation.reserve({
      ...baseAdmissionInput,
      conversationId: "conversation-a",
      idempotencyKey: "conversation-a-next",
    });
    const conversationB = await test.reservation.reserve({
      ...baseAdmissionInput,
      conversationId: "conversation-b",
      idempotencyKey: "conversation-b-first",
    });

    expect(conversationA).toMatchObject({ kind: "admitted", terminal: false });
    expect(conversationB).toMatchObject({ kind: "admitted", terminal: false });
    expect(test.transaction.usageEvent.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          sourceId: { in: ["a-1", "a-2"] },
        }),
      }),
    );
  });
});
