import "dotenv/config";
import { randomUUID } from "node:crypto";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import { describe, expect, it, vi } from "vitest";
import prisma from "../../src/lib/db.js";
import {
  ConversationTurnProcessor,
  type ConversationTurnJob,
} from "../../src/services/conversation-turn-processor.service.js";
import { ConversationService } from "../../src/services/conversation.service.js";
import { hasConfirmedAgentTurnReceipt } from "../../src/services/outbound-whatsapp-admission/agent-turn-receipt.js";

const redisUrl = process.env.TEST_REDIS_URL;
const integrationIt =
  process.env.TEST_DATABASE_URL &&
  redisUrl &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? it
    : it.skip;

async function createFixture() {
  const suffix = randomUUID().replaceAll("-", "");
  const shopId = `ai-defer-${suffix}`;
  const recoveryId = `${shopId}-recovery`;
  const conversationId = `${shopId}-conversation`;
  const clock = new Date();
  const pendingAt = new Date(clock.getTime() - 60_000);
  await prisma.shop.create({
    data: { id: shopId, domain: `${shopId}.example.test`, status: "ACTIVE" },
  });
  try {
    await prisma.checkoutRecovery.create({
      data: {
        id: recoveryId,
        shopId,
        checkoutToken: suffix,
        lastExternalActivityAt: pendingAt,
      },
    });
    await prisma.conversation.create({
      data: {
        id: conversationId,
        type: "RECOVERY",
        checkoutRecoveryId: recoveryId,
        controlMode: "AI",
        controlRevision: 4,
        controlChangedAt: pendingAt,
        inboundVersion: 7,
        lastProcessedVersion: 2,
        pendingTurnStartedAt: pendingAt,
        lastInboundAt: pendingAt,
        pendingAiNotBeforeAt: pendingAt,
        pendingAiControlRevision: 4,
        pendingAiDelayMinutes: 0,
      },
    });
  } catch (error) {
    await prisma.shop.delete({ where: { id: shopId } });
    throw error;
  }
  return {
    shopId,
    recoveryId,
    conversationId,
    clock,
    pendingAt,
    suffix,
    close: () => prisma.shop.delete({ where: { id: shopId } }),
  };
}

async function waitForState(
  queue: Queue<ConversationTurnJob>,
  id: string,
  state: string,
) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const job = await queue.getJob(id);
    if (job && (await job.getState()) === state) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Expected ${id} in ${state}`);
}

describe("AI response deferral continuity (disposable PostgreSQL and Redis)", () => {
  integrationIt(
    "retains the pending revision, delays the same job and resumes after billing recovers",
    async () => {
      const f = await createFixture();
      const connection = new IORedis(redisUrl!, { maxRetriesPerRequest: null });
      const workerConnection = new IORedis(redisUrl!, {
        maxRetriesPerRequest: null,
      });
      const name = `ai-deferral-${f.suffix}`;
      const queue = new Queue<ConversationTurnJob>(name, { connection });
      const conversation = new ConversationService();
      const jobData = { conversationId: f.conversationId, observedVersion: 7 };
      const jobId = `conversation-turn__${f.conversationId}__7`;
      const reserve = vi
        .fn()
        .mockResolvedValueOnce({
          kind: "suppressed",
          reason: "subscription-frozen",
        })
        .mockResolvedValue({
          kind: "admitted",
          shopId: f.shopId,
          conversationId: f.conversationId,
          messageId: "test-reply",
          terminal: false,
        });
      const sendPreparedText = vi
        .fn()
        .mockResolvedValue({
          kind: "admitted",
          shopId: f.shopId,
          conversationId: f.conversationId,
          messageId: "test-reply",
          terminal: false,
        });
      const runAgent = vi
        .fn()
        .mockResolvedValue({
          replyText: "A reply",
          detectedLanguageTag: null,
          detectedLanguageConfidence: null,
        });
      const processor = new ConversationTurnProcessor({
        queue,
        conversation,
        admission: { reserve, sendPreparedText, failPrepared: vi.fn() },
        abuseAdmission: { admitSettledTurn: async () => ({ kind: "allowed" }) },
        loadTurn: async () => ({
          shopId: f.shopId,
          to: "+447700900000",
          customerPhone: "+447700900000",
          conversationType: "RECOVERY",
          checkoutRecoveryId: f.recoveryId,
          hasReplyContext: true,
          context: {},
          languageMessage: "Question",
        }),
        runAgent,
        aiWrapper: {
          renderConversationResponse: async (input) => ({
            kind: "no-wrapper",
            reason: "NOT_CONFIGURED",
            body: input.responseBody,
          }),
        },
        getResult: (result: Awaited<ReturnType<typeof runAgent>>) => result,
        now: () => f.clock,
        runtimeConfig: {
          current: () => ({
            conversationQuietWindowMs: 250,
            conversationMaxSettleWindowMs: 30_000,
          }),
        } as never,
      });
      const worker = new Worker<ConversationTurnJob>(
        name,
        (job) => processor.process(job.data, job),
        { connection: workerConnection },
      );
      try {
        await worker.waitUntilReady();
        await queue.add("process-conversation-turn", jobData, {
          jobId,
          removeOnComplete: false,
        });
        const delayed = await waitForState(queue, jobId, "delayed");
        expect(delayed.attemptsMade).toBe(0);
        expect(await conversation.getTurnState(f.conversationId)).toMatchObject(
          {
            inboundVersion: 7,
            lastProcessedVersion: 2,
            pendingAiControlRevision: 4,
            pendingAiNotBeforeAt: f.pendingAt,
            pendingTurnStartedAt: f.pendingAt,
            processingInboundVersion: null,
          },
        );
        expect(runAgent).not.toHaveBeenCalled();
        await delayed.promote();
        await waitForState(queue, jobId, "completed");
        expect(await conversation.getTurnState(f.conversationId)).toMatchObject(
          {
            inboundVersion: 7,
            lastProcessedVersion: 7,
            pendingTurnStartedAt: null,
            processingInboundVersion: null,
          },
        );
        expect(runAgent).toHaveBeenCalledOnce();
        expect(sendPreparedText).toHaveBeenCalledOnce();
        expect(reserve).toHaveBeenCalledTimes(2);
        for (const [input] of reserve.mock.calls)
          expect(input.idempotencyKey).toBe(`agent:${f.conversationId}:7`);
      } finally {
        await worker.close();
        await queue.obliterate({ force: true });
        await queue.close();
        await workerConnection.quit();
        await connection.quit();
        await f.close();
      }
    },
    30_000,
  );

  integrationIt(
    "requires the exact persisted provider receipt, not merely an existing usage key or dispatch permit",
    async () => {
      const f = await createFixture();
      const identity = {
        shopId: f.shopId,
        conversationId: f.conversationId,
        observedVersion: 7,
      };
      try {
        const message = await prisma.conversationMessage.create({
          data: {
            conversationId: f.conversationId,
            direction: "OUTBOUND",
            senderType: "AGENT",
            status: "PENDING",
            content: "Prepared reply",
          },
        });
        const key = `agent:${f.conversationId}:7`;
        await prisma.usageEvent.create({
          data: {
            shopId: f.shopId,
            metric: "OUTBOUND_AUTOMATED_MESSAGE",
            quantity: 1,
            idempotencyKey: key,
            sourceId: message.id,
            sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
          },
        });
        expect(await hasConfirmedAgentTurnReceipt(prisma, identity)).toBe(
          false,
        );
        await prisma.conversationMessage.update({
          where: { id: message.id },
          data: {
            providerDispatchKey: `test-${f.suffix}`,
            providerDispatchAdmittedAt: f.clock,
            providerDispatchControlRevision: 4,
          },
        });
        expect(await hasConfirmedAgentTurnReceipt(prisma, identity)).toBe(
          false,
        );
        await prisma.conversationMessage.update({
          where: { id: message.id },
          data: {
            status: "SENT",
            sentAt: f.clock,
            providerMessageId: `wamid.${f.suffix}`,
          },
        });
        expect(await hasConfirmedAgentTurnReceipt(prisma, identity)).toBe(true);
        expect(
          await hasConfirmedAgentTurnReceipt(prisma, {
            ...identity,
            observedVersion: 8,
          }),
        ).toBe(false);
        expect(
          await hasConfirmedAgentTurnReceipt(prisma, {
            ...identity,
            shopId: "wrong-shop",
          }),
        ).toBe(false);
        expect(
          await prisma.usageEvent.count({ where: { idempotencyKey: key } }),
        ).toBe(1);
      } finally {
        await f.close();
      }
    },
    30_000,
  );
});
