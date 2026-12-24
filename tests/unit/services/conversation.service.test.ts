// This suite owns scheduling/transcription fixtures; actual sender/identity SQL is covered by ARCH076 disposable PostgreSQL.
vi.mock(
  "../../../src/services/recovery-sender-pool/inbound-authority.js",
  () => ({
    lockInboundProviderIdentity: vi.fn(async () => {}),
    assertNoRoutingTurn: vi.fn(async () => {}),
    canProcessConversation: vi.fn(async () => true),
  }),
);
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { ConversationLanguageService } from "../../../src/services/conversation-language.service.js";
import { ConversationService } from "../../../src/services/conversation.service.js";

const claimedAt = new Date();

const {
  prismaMock,
  txConversationUpdate,
  txConversationUpdateMany,
  operationReader,
  markEngaged,
} = vi.hoisted(() => ({
  operationReader: vi.fn(async () => ({
    moderation: { value: { modelId: "omni-moderation-latest" } },
  })),
  markEngaged: vi.fn(),
  txConversationUpdate: vi.fn(),
  txConversationUpdateMany: vi.fn(),
  prismaMock: {
    conversationMessage: {
      findUnique: vi.fn(),
      create: vi.fn(),
      findMany: vi.fn(),
    },
    checkoutRecovery: { findUniqueOrThrow: vi.fn() },
    conversationModerationAssessment: { findMany: vi.fn() },
    merchantConversationSendCommand: { findMany: vi.fn() },
    conversation: {
      upsert: vi.fn(),
      findUniqueOrThrow: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
}));

vi.mock("../../../src/lib/db.js", () => ({ default: prismaMock }));
vi.mock(
  "../../../src/services/conversation-moderation/moderation-operation.js",
  () => ({
    readModerationOperation: operationReader,
  }),
);
vi.mock("../../../src/services/recovery-outreach-attempt.service.js", () => ({
  recoveryOutreachAttemptService: { markEngagedForConversation: markEngaged },
}));

describe("ConversationService language persistence", () => {
  it("starts the settle window at receipt time when a provider event is delayed", async () => {
    const receivedAt = new Date("2026-10-26T22:15:00.000Z");
    const occurredAt = new Date(receivedAt.getTime() - 60_000);
    vi.useFakeTimers();
    vi.setSystemTime(receivedAt);
    try {
      prismaMock.conversationMessage.findUnique.mockResolvedValue(null);
      prismaMock.conversation.findUniqueOrThrow.mockResolvedValue({
        inboundVersion: 0,
        lastProcessedVersion: 0,
        pendingTurnStartedAt: null,
        languageTag: null,
        languageSource: null,
      });
      const create = vi.fn();
      const queryRaw = vi.fn().mockResolvedValue([
        {
          id: "conversation-1",
          type: "PRODUCT_SUPPORT",
          checkoutRecoveryId: null,
          controlMode: "AI",
          controlRevision: 0,
          inboundVersion: 0,
          lastProcessedVersion: 0,
          pendingTurnStartedAt: null,
          recoveryId: null,
          recoveryShopId: null,
        },
      ]);
      const executeRaw = vi.fn().mockResolvedValue(1);
      const update = vi
        .fn()
        .mockResolvedValue({ id: "conversation-1", inboundVersion: 1 });
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      prismaMock.$transaction.mockImplementation(async (callback) =>
        callback({
          conversationMessage: { create },
          conversation: { updateMany, update },
          $queryRaw: queryRaw,
          shopSettings: { findUnique: vi.fn() },
          $executeRaw: executeRaw,
        } as any),
      );

      await new ConversationService().receiveMessage({
        conversationId: "conversation-1",
        providerMessageId: "wamid.delayed",
        inReplyToProviderId: null,
        content: "delayed inbound",
        occurredAt,
      });

      expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          createdAt: occurredAt,
          processableAt: receivedAt,
        }),
      });
      expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        create.mock.invocationCallOrder[0]!,
      );
      expect(update).toHaveBeenCalledWith({
        where: { id: "conversation-1" },
        data: {
          inboundVersion: { increment: 1 },
          pendingTurnStartedAt: receivedAt,
          lastInboundAt: receivedAt,
          lastMessageAt: receivedAt,
        },
        select: { inboundVersion: true },
      });
      expect(executeRaw).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["atomic-receive", false],
    ["post-commit-engagement", true],
  ])(
    "logs the original %s failure through Shared without changing the thrown error",
    async (stage, afterCommit) => {
      const records: string[] = [];
      const logger = createLogger({
        serviceName: "moda-messaging-worker",
        environment: "test",
        sink: (record) => records.push(JSON.stringify(record)),
      });
      const sourceError = Object.assign(
        new Error(
          "arch056-inbound-fixture-source-failure email customer@example.com phone +447700900000 token=secret-value",
        ),
        { code: "P2002", clientVersion: "6.19.3" },
      );
      prismaMock.conversationMessage.findUnique.mockResolvedValueOnce(null);
      if (afterCommit) {
        prismaMock.conversation.findUniqueOrThrow.mockResolvedValueOnce({
          inboundVersion: 0,
          lastProcessedVersion: 0,
          pendingTurnStartedAt: null,
          languageTag: null,
          languageSource: null,
          checkoutRecoveryId: null,
        });
        prismaMock.$transaction.mockImplementationOnce(async (callback) =>
          callback({
            conversationMessage: { create: vi.fn().mockResolvedValue({}) },
            conversation: {
              update: vi
                .fn()
                .mockResolvedValue({ id: "conversation-1", inboundVersion: 1 }),
              updateMany: vi.fn(),
            },
            $queryRaw: vi.fn().mockResolvedValue([
              {
                id: "conversation-1",
                type: "PRODUCT_SUPPORT",
                checkoutRecoveryId: null,
                controlMode: "AI",
                controlRevision: 0,
                inboundVersion: 0,
                lastProcessedVersion: 0,
                pendingTurnStartedAt: null,
                recoveryId: null,
                recoveryShopId: null,
              },
            ]),
            shopSettings: { findUnique: vi.fn() },
            $executeRaw: vi.fn().mockResolvedValue(1),
          } as any),
        );
        markEngaged.mockRejectedValueOnce(sourceError);
      } else {
        prismaMock.conversation.findUniqueOrThrow.mockResolvedValueOnce({
          inboundVersion: 0,
          lastProcessedVersion: 0,
          pendingTurnStartedAt: null,
          languageTag: null,
          languageSource: null,
          checkoutRecoveryId: null,
        });
        prismaMock.$transaction.mockImplementationOnce(async (callback) =>
          callback({
            conversationMessage: {
              create: vi.fn().mockRejectedValue(sourceError),
            },
            conversation: {
              update: vi.fn().mockResolvedValue({ inboundVersion: 1 }),
              updateMany: vi.fn(),
            },
            $queryRaw: vi.fn().mockResolvedValue([
              {
                id: "conversation-1",
                type: "PRODUCT_SUPPORT",
                checkoutRecoveryId: null,
                controlMode: "AI",
                controlRevision: 0,
                inboundVersion: 0,
                lastProcessedVersion: 0,
                pendingTurnStartedAt: null,
                recoveryId: null,
                recoveryShopId: null,
              },
            ]),
            shopSettings: { findUnique: vi.fn() },
            $executeRaw: vi.fn(),
          } as any),
        );
      }

      await expect(
        new ConversationService(undefined, logger).receiveMessage({
          conversationId: "conversation-1",
          providerMessageId: "wamid.arch056-safe-id",
          inReplyToProviderId: null,
          occurredAt: new Date(),
          content: "not logged",
        }),
      ).rejects.toBe(sourceError);

      const record = JSON.parse(
        records.find(
          (line) =>
            JSON.parse(line).event === "whatsapp.inbound.persistence_failed",
        )!,
      );
      expect(record).toMatchObject({
        level: "error",
        event: "whatsapp.inbound.persistence_failed",
        "service.name": "moda-messaging-worker",
        "deployment.environment.name": "test",
        data: {
          conversationId: "conversation-1",
          providerMessageId: "wamid.arch056-safe-id",
          stage: afterCommit ? "post-commit-engagement" : "atomic-receive",
          error: {
            name: "Error",
            message:
              "arch056-inbound-fixture-source-failure email [REDACTED] phone [REDACTED] token=[REDACTED]",
          },
          prismaCode: "P2002",
          prismaClientVersion: "6.19.3",
          redactionApplied: true,
        },
      });
      expect(JSON.stringify(record)).not.toContain("customer@example.com");
      expect(JSON.stringify(record)).not.toContain("+447700900000");
      expect(JSON.stringify(record)).not.toContain("secret-value");
    },
  );

  it("keeps the original receive error when the Shared logging sink throws", async () => {
    const sourceError = new Error("arch056-inbound-fixture-source-failure");
    prismaMock.conversationMessage.findUnique.mockResolvedValueOnce(null);
    prismaMock.conversation.findUniqueOrThrow.mockResolvedValueOnce({
      inboundVersion: 0,
      lastProcessedVersion: 0,
      pendingTurnStartedAt: null,
      languageTag: null,
      languageSource: null,
      checkoutRecoveryId: null,
    });
    prismaMock.$transaction.mockImplementationOnce(async (callback) =>
      callback({
        conversationMessage: { create: vi.fn().mockRejectedValue(sourceError) },
        conversation: {
          update: vi.fn().mockResolvedValue({ inboundVersion: 1 }),
          updateMany: vi.fn(),
        },
        $queryRaw: vi.fn().mockResolvedValue([
          {
            id: "conversation-1",
            type: "PRODUCT_SUPPORT",
            checkoutRecoveryId: null,
            controlMode: "AI",
            controlRevision: 0,
            inboundVersion: 0,
            lastProcessedVersion: 0,
            pendingTurnStartedAt: null,
            recoveryId: null,
            recoveryShopId: null,
          },
        ]),
        shopSettings: { findUnique: vi.fn() },
        $executeRaw: vi.fn(),
      } as any),
    );
    const logger = createLogger({
      serviceName: "moda-messaging-worker",
      environment: "test",
      sink: () => {
        throw new Error("sink failure");
      },
    });

    await expect(
      new ConversationService(undefined, logger).receiveMessage({
        conversationId: "conversation-1",
        providerMessageId: "wamid.sink-failure",
        inReplyToProviderId: null,
        occurredAt: new Date(),
        content: "not logged",
      }),
    ).rejects.toBe(sourceError);
  });

  it("persists initial language during receipt and applies detection after the agent", async () => {
    prismaMock.conversationMessage.findUnique.mockResolvedValue(null);
    prismaMock.conversation.findUniqueOrThrow.mockResolvedValue({
      inboundVersion: 1,
      lastProcessedVersion: 1,
      pendingTurnStartedAt: null,
      languageTag: "en-GB",
      languageSource: "SHOPIFY",
    });
    txConversationUpdate.mockResolvedValue({
      id: "conversation-1",
      inboundVersion: 2,
    });
    prismaMock.$transaction.mockImplementation(async (callback) =>
      callback({
        conversationMessage: {
          create: vi.fn(),
        },
        conversation: {
          updateMany: txConversationUpdateMany.mockResolvedValue({ count: 1 }),
          update: txConversationUpdate,
        },
        $queryRaw: vi.fn().mockResolvedValue([
          {
            id: "conversation-1",
            type: "PRODUCT_SUPPORT",
            checkoutRecoveryId: null,
            controlMode: "AI",
            controlRevision: 0,
            inboundVersion: 1,
            lastProcessedVersion: 1,
            pendingTurnStartedAt: null,
            recoveryId: null,
            recoveryShopId: null,
          },
        ]),
        shopSettings: { findUnique: vi.fn() },
        $executeRaw: vi.fn().mockResolvedValue(1),
      }),
    );

    const serviceLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    } as any;
    const service = new ConversationService(
      new ConversationLanguageService(),
      serviceLogger,
    );

    await service.receiveMessage({
      conversationId: "conversation-1",
      providerMessageId: "wamid.1",
      inReplyToProviderId: null,
      occurredAt: new Date(),
      content: "Je veux modifier cette commande",
    });

    expect(txConversationUpdate).toHaveBeenCalledWith({
      where: { id: "conversation-1" },
      data: {
        inboundVersion: { increment: 1 },
        pendingTurnStartedAt: expect.any(Date),
        lastInboundAt: expect.any(Date),
        lastMessageAt: expect.any(Date),
      },
      select: { inboundVersion: true },
    });
    expect(txConversationUpdate).toHaveBeenCalledWith({
      where: { id: "conversation-1" },
      data: {
        languageTag: "en-GB",
        languageSource: "SHOPIFY",
      },
      select: { id: true, inboundVersion: true },
    });
    expect(prismaMock.conversation.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: "conversation-1" },
      select: {
        inboundVersion: true,
        lastProcessedVersion: true,
        pendingTurnStartedAt: true,
        languageTag: true,
        languageSource: true,
        checkoutRecoveryId: true,
      },
    });
    prismaMock.conversation.findUniqueOrThrow.mockResolvedValue({
      inboundVersion: 2,
      languageTag: "en-GB",
      languageSource: "SHOPIFY",
      checkoutRecoveryId: "recovery-1",
    });
    prismaMock.conversation.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      service.applyDetectedLanguage({
        lease: {
          conversationId: "conversation-1",
          inboundVersion: 2,
          claimedAt,
        },
        message: "Je veux modifier cette commande",
        detectedLanguageTag: "fr",
        detectedLanguageConfidence: 0.96,
      }),
    ).resolves.toBe(true);
    expect(prismaMock.conversation.updateMany).toHaveBeenCalledWith({
      where: {
        id: "conversation-1",
        inboundVersion: 2,
        processingInboundVersion: 2,
        processingStartedAt: claimedAt,
      },
      data: { languageTag: "fr", languageSource: "DETECTED" },
    });
    expect(serviceLogger.info).toHaveBeenCalledWith(
      "whatsapp.language.changed",
      expect.objectContaining({
        conversationId: "conversation-1",
        observedVersion: 2,
        previousLanguageTag: "en-GB",
        languageTag: "fr",
        languageSource: "detected",
      }),
    );
  });

  it("logs a bounded rejection at exactly 80% without persisting the language", async () => {
    const serviceLogger = {
      debug: vi.fn(),
      info: vi.fn(),
    } as any;
    const service = new ConversationService(
      new ConversationLanguageService(),
      serviceLogger,
    );
    prismaMock.conversation.findUniqueOrThrow.mockResolvedValue({
      inboundVersion: 2,
      languageTag: "en-GB",
      languageSource: "SHOPIFY",
      checkoutRecoveryId: "recovery-1",
    });
    prismaMock.conversation.updateMany.mockClear();

    await expect(
      service.applyDetectedLanguage({
        lease: {
          conversationId: "conversation-1",
          inboundVersion: 2,
          claimedAt,
        },
        message: "Bonjour, pouvez-vous m'aider avec ma commande ?",
        detectedLanguageTag: "fr",
        detectedLanguageConfidence: 0.8,
      }),
    ).resolves.toBe(false);

    expect(prismaMock.conversation.updateMany).not.toHaveBeenCalled();
    expect(serviceLogger.debug).toHaveBeenCalledWith(
      "whatsapp.language.detection_rejected",
      expect.objectContaining({
        conversationId: "conversation-1",
        observedVersion: 2,
        currentLanguageTag: "en-GB",
        detectedLanguageTag: "fr",
        detectedLanguageConfidence: 0.8,
        reason: "low-confidence",
      }),
    );
    expect(serviceLogger.info).not.toHaveBeenCalled();
  });

  it("persists a provider duplicate only once", async () => {
    prismaMock.conversationMessage.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        conversationId: "conversation-1",
        conversation: {
          inboundVersion: 1,
          languageTag: null,
          languageSource: null,
        },
      } as any);
    prismaMock.conversation.findUniqueOrThrow.mockResolvedValue({
      inboundVersion: 1,
      lastProcessedVersion: 1,
      pendingTurnStartedAt: null,
      languageTag: null,
      languageSource: null,
    });
    const create = vi.fn();
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const update = vi.fn().mockResolvedValue({
      id: "conversation-1",
      inboundVersion: 2,
    });
    prismaMock.$transaction.mockImplementation(async (callback) =>
      callback({
        conversationMessage: { create },
        conversation: { updateMany, update },
        $queryRaw: vi.fn().mockResolvedValue([
          {
            id: "conversation-1",
            type: "PRODUCT_SUPPORT",
            checkoutRecoveryId: null,
            controlMode: "AI",
            controlRevision: 0,
            inboundVersion: 1,
            lastProcessedVersion: 1,
            pendingTurnStartedAt: null,
            recoveryId: null,
            recoveryShopId: null,
          },
        ]),
        shopSettings: { findUnique: vi.fn() },
        $executeRaw: vi.fn().mockResolvedValue(1),
      } as any),
    );

    const service = new ConversationService();
    const message = {
      conversationId: "conversation-1",
      providerMessageId: "wamid.duplicate",
      inReplyToProviderId: null,
      occurredAt: new Date(),
      content: "hello",
    };

    await expect(service.receiveMessage(message)).resolves.toMatchObject({
      duplicate: false,
      version: 2,
    });
    await expect(service.receiveMessage(message)).resolves.toEqual({
      conversationId: "conversation-1",
      version: 1,
      duplicate: true,
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(2);
    expect(updateMany).not.toHaveBeenCalled();
  });
});

describe("ConversationService standalone snapshots", () => {
  function setupStandaloneHistory() {
    prismaMock.conversation.findUniqueOrThrow.mockResolvedValue({
      id: "conversation-1",
      type: "PRODUCT_DISCOVERY",
      summary: null,
      inboundVersion: 1,
      languageTag: "en-GB",
      languageSource: "SHOPIFY",
      shop: { domain: "example.myshopify.com" },
      checkoutRecovery: null,
    });
    prismaMock.conversationMessage.findMany.mockResolvedValue([
      {
        id: "customer-1",
        direction: "INBOUND",
        senderType: "CUSTOMER",
        content: "Need a black shirt",
      },
      {
        id: "customer-2",
        direction: "INBOUND",
        senderType: "CUSTOMER",
        content: "moderation-fixture-block",
      },
    ]);
    prismaMock.conversationModerationAssessment.findMany.mockResolvedValue([
      {
        conversationMessageId: "customer-1",
        contentSha256: createHash("sha256")
          .update("Need a black shirt", "utf8")
          .digest("hex"),
      },
    ]);
    prismaMock.merchantConversationSendCommand.findMany.mockResolvedValue([]);
    operationReader.mockResolvedValue({
      moderation: { value: { modelId: "omni-moderation-latest" } },
    });
  }

  it("uses the explicit shop but includes only an exact moderation ALLOW", async () => {
    setupStandaloneHistory();
    const snapshot = await new ConversationService().getAgentSnapshot(
      "conversation-1",
    );
    expect(snapshot).toMatchObject({
      conversationId: "conversation-1",
      shop: "example.myshopify.com",
      type: "PRODUCT_DISCOVERY",
      summary: null,
      messages: [{ role: "user", content: "Need a black shirt" }],
    });
    expect(
      prismaMock.conversationModerationAssessment.findMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          decision: "ALLOW",
          requestedModel: "omni-moderation-latest",
        }),
      }),
    );
  });

  it("does not expose a failed or unconfirmed automated offer in a standalone snapshot", async () => {
    setupStandaloneHistory();
    const sentAt = new Date("2026-11-26T02:40:54Z");
    const rows = [
      {
        id: "failed",
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "FAILED",
        sentAt,
        content: "FAILED10",
      },
      {
        id: "accepted",
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "SENT",
        sentAt,
        content: "ACCEPTED15",
      },
      {
        id: "delivered",
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "DELIVERED",
        sentAt,
        deliveredAt: sentAt,
        content: "DELIVERED20",
      },
    ];
    prismaMock.conversationMessage.findMany.mockResolvedValue(rows);
    prismaMock.conversationModerationAssessment.findMany.mockResolvedValue(
      rows.map((row) => ({
        conversationMessageId: row.id,
        contentSha256: createHash("sha256")
          .update(row.content, "utf8")
          .digest("hex"),
      })),
    );
    const snapshot = await new ConversationService().getAgentSnapshot(
      "conversation-1",
    );
    expect(snapshot.messages).toHaveLength(2);
    expect(
      snapshot.messages.some(
        (row) =>
          row.content.includes("Delivery confirmed") &&
          row.content.endsWith("DELIVERED20"),
      ),
    ).toBe(true);
    expect(JSON.stringify(snapshot)).not.toMatch(/FAILED10|ACCEPTED15/);
    expect(prismaMock.conversationMessage.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        take: 20,
        where: {
          AND: [
            expect.objectContaining({
              OR: expect.arrayContaining([
                {
                  direction: "OUTBOUND",
                  sentAt: { not: null },
                  status: { in: ["SENT", "DELIVERED", "READ"] },
                },
              ]),
            }),
            { conversationId: "conversation-1" },
          ],
        },
      }),
    );
  });

  it("fails closed when moderation configuration cannot be read", async () => {
    setupStandaloneHistory();
    operationReader.mockRejectedValueOnce(new Error("DB_UNAVAILABLE"));
    await expect(
      new ConversationService().getAgentSnapshot("conversation-1"),
    ).rejects.toThrow("DB_UNAVAILABLE");
  });
});

describe("ConversationService turn state", () => {
  it("claims only the expected version and permits stale lease reclamation", async () => {
    prismaMock.conversation.updateMany.mockClear();
    const now = new Date("2026-09-08T12:00:00.000Z");
    prismaMock.conversation.findUniqueOrThrow.mockResolvedValue({
      inboundVersion: 3,
      lastProcessedVersion: 2,
      lastInboundAt: new Date("2026-09-08T11:59:59.000Z"),
      pendingTurnStartedAt: new Date("2026-09-08T11:59:50.000Z"),
      processingInboundVersion: null,
      processingStartedAt: null,
    });
    prismaMock.conversation.updateMany.mockResolvedValue({ count: 1 });

    const service = new ConversationService();

    await expect(service.getTurnState("conversation-1")).resolves.toMatchObject(
      {
        inboundVersion: 3,
        lastProcessedVersion: 2,
      },
    );
    await expect(service.claimTurn("conversation-1", 3, now)).resolves.toEqual({
      conversationId: "conversation-1",
      inboundVersion: 3,
      claimedAt: now,
    });

    expect(prismaMock.conversation.updateMany).toHaveBeenCalledWith({
      where: {
        id: "conversation-1",
        inboundVersion: 3,
        lastProcessedVersion: { lt: 3 },
        pendingTurnStartedAt: { not: null },
        OR: [
          { processingInboundVersion: null },
          { processingStartedAt: null },
          {
            processingStartedAt: { lte: new Date("2026-09-08T11:58:00.000Z") },
          },
        ],
      },
      data: {
        processingInboundVersion: 3,
        processingStartedAt: now,
      },
    });
  });

  it("atomically claims a recovery turn only for its frozen AI control revision", async () => {
    prismaMock.conversation.updateMany
      .mockClear()
      .mockResolvedValue({ count: 1 });
    const now = new Date("2026-09-08T12:00:00.000Z");

    await expect(
      new ConversationService().claimTurn("conversation-1", 3, now, 7),
    ).resolves.toEqual({
      conversationId: "conversation-1",
      inboundVersion: 3,
      claimedAt: now,
    });

    expect(prismaMock.conversation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          controlMode: "AI",
          controlRevision: 7,
          pendingAiControlRevision: 7,
        }),
      }),
    );
  });

  it("completes only when the original control revision remains current", async () => {
    prismaMock.conversation.updateMany
      .mockClear()
      .mockResolvedValue({ count: 1 });

    await expect(
      new ConversationService().completeTurn(
        { conversationId: "conversation-1", inboundVersion: 3, claimedAt },
        7,
      ),
    ).resolves.toBe(true);

    expect(prismaMock.conversation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          inboundVersion: 3,
          processingInboundVersion: 3,
          controlMode: "AI",
          controlRevision: 7,
          pendingAiControlRevision: 7,
        }),
        data: expect.objectContaining({
          pendingTurnStartedAt: null,
          pendingAiNotBeforeAt: null,
          pendingAiControlRevision: null,
          pendingAiDelayMinutes: null,
        }),
      }),
    );
  });

  it("acknowledges an obsolete revision without touching a newer inbound version", async () => {
    prismaMock.conversation.updateMany
      .mockClear()
      .mockResolvedValue({ count: 1 });

    await expect(
      new ConversationService().suppressStaleTurn("conversation-1", 3, 7),
    ).resolves.toBe(true);

    expect(prismaMock.conversation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          inboundVersion: 3,
          lastProcessedVersion: { lt: 3 },
          OR: expect.arrayContaining([
            { controlMode: { not: "AI" } },
            { controlRevision: { not: 7 } },
            { pendingAiControlRevision: { not: 7 } },
          ]),
        }),
        data: expect.objectContaining({
          lastProcessedVersion: 3,
          pendingAiNotBeforeAt: null,
          pendingAiControlRevision: null,
        }),
      }),
    );
  });

  it("keeps the first pending-turn timestamp when concurrent receipts race", async () => {
    const conditionalUpdate = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    let nextVersion = 2;
    const update = vi.fn().mockImplementation(async () => ({
      id: "conversation-1",
      inboundVersion: nextVersion++,
    }));
    prismaMock.conversationMessage.findUnique.mockResolvedValue(null);
    prismaMock.conversation.findUniqueOrThrow.mockResolvedValue({
      inboundVersion: 1,
      lastProcessedVersion: 1,
      pendingTurnStartedAt: null,
      languageTag: null,
      languageSource: null,
    });
    prismaMock.$transaction.mockImplementation(async (callback) =>
      callback({
        conversationMessage: { create: vi.fn() },
        conversation: {
          updateMany: conditionalUpdate,
          update,
        },
        $queryRaw: vi.fn().mockResolvedValue([
          {
            id: "conversation-1",
            type: "PRODUCT_SUPPORT",
            checkoutRecoveryId: null,
            controlMode: "AI",
            controlRevision: 0,
            inboundVersion: 1,
            lastProcessedVersion: 1,
            pendingTurnStartedAt: null,
            recoveryId: null,
            recoveryShopId: null,
          },
        ]),
        shopSettings: { findUnique: vi.fn() },
        $executeRaw: vi.fn().mockResolvedValue(1),
      }),
    );

    const service = new ConversationService();
    await Promise.all([
      service.receiveMessage({
        conversationId: "conversation-1",
        providerMessageId: "wamid.concurrent-1",
        inReplyToProviderId: null,
        occurredAt: new Date(),
        content: "first",
      }),
      service.receiveMessage({
        conversationId: "conversation-1",
        providerMessageId: "wamid.concurrent-2",
        inReplyToProviderId: null,
        occurredAt: new Date(),
        content: "second",
      }),
    ]);

    expect(conditionalUpdate).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(4);
    expect(
      update.mock.calls.filter(([call]) => call.data.pendingTurnStartedAt),
    ).toHaveLength(2);
  });

  it("clears pending and processing state only for the claimed version", async () => {
    prismaMock.conversation.updateMany.mockClear();
    prismaMock.conversation.updateMany.mockResolvedValue({ count: 1 });
    const service = new ConversationService();

    await expect(
      service.completeTurn({
        conversationId: "conversation-1",
        inboundVersion: 4,
        claimedAt,
      }),
    ).resolves.toBe(true);
    await service.releaseTurn({
      conversationId: "conversation-1",
      inboundVersion: 5,
      claimedAt,
    });

    expect(prismaMock.conversation.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: "conversation-1",
        inboundVersion: 4,
        processingInboundVersion: 4,
        processingStartedAt: claimedAt,
      },
      data: {
        lastProcessedVersion: 4,
        pendingTurnStartedAt: null,
        pendingAiNotBeforeAt: null,
        pendingAiControlRevision: null,
        pendingAiDelayMinutes: null,
        processingInboundVersion: null,
        processingStartedAt: null,
      },
    });
    expect(prismaMock.conversation.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: "conversation-1",
        processingInboundVersion: 5,
        processingStartedAt: claimedAt,
      },
      data: { processingInboundVersion: null, processingStartedAt: null },
    });
  });
});

describe("A1 shop language recovery initialization", () => {
  it.each(["en-GB", "fr"])(
    "uses the French Shopify locale ahead of merchant language %s",
    async (merchantLanguageTag) => {
      prismaMock.checkoutRecovery.findUniqueOrThrow.mockResolvedValue({
        shop: { id: "shop-1", defaultLanguageTag: merchantLanguageTag },
      });
      prismaMock.conversation.upsert.mockClear();
      await new ConversationService().getOrCreateRecoveryConversation(
        "recovery-1",
        {
          languageTag: "fr-FR",
          languageSource: "shopify",
          countryCode: "FR",
          currencyCode: "GBP",
          timeZone: "Europe/London",
        },
      );
      expect(
        prismaMock.checkoutRecovery.findUniqueOrThrow,
      ).toHaveBeenCalledWith({
        where: { id: "recovery-1" },
        select: { shop: { select: { id: true, defaultLanguageTag: true } } },
      });
      expect(prismaMock.conversation.upsert).toHaveBeenCalledWith({
        where: { checkoutRecoveryId: "recovery-1" },
        create: {
          shopId: "shop-1",
          checkoutRecoveryId: "recovery-1",
          type: "RECOVERY",
          languageTag: "fr-FR",
          languageSource: "SHOPIFY",
          countryCode: "FR",
          currencyCode: "GBP",
          timeZone: "Europe/London",
        },
        update: {},
      });
    },
  );
  it.each([null, "invalid_@@"])(
    "L02 missing/invalid shop has no invented locale (%s)",
    async (defaultLanguageTag) => {
      prismaMock.checkoutRecovery.findUniqueOrThrow.mockResolvedValue({
        shop: { id: "shop-1", defaultLanguageTag },
      });
      await new ConversationService().getOrCreateRecoveryConversation(
        "recovery-1",
      );
      expect(prismaMock.conversation.upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            languageTag: null,
            languageSource: null,
          }),
          update: {},
        }),
      );
    },
  );
  it("L03 preserves established French on the next initial-resolution pass", async () => {
    expect(
      new ConversationLanguageService().resolveInitialLanguage({
        currentLanguageTag: "fr",
        currentLanguageSource: "detected",
        merchantLanguageTag: "en-GB",
      }),
    ).toMatchObject({
      languageTag: "fr",
      languageSource: "detected",
      changed: false,
    });
  });
});
