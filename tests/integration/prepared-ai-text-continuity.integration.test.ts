import "dotenv/config";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import prisma from "../../src/lib/db.js";
import { ConversationService } from "../../src/services/conversation.service.js";
import { agentTextRecipientDigest } from "../../src/services/conversation-delivery-plan.js";
import { prepareUnadmittedContent } from "../../src/services/outbound-whatsapp-admission/outbound-message-delivery/message-preparation.js";
import { inspectPreparedAgentText } from "../../src/services/outbound-whatsapp-admission/prepared-agent-text.js";

const integrationIt =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? it
    : it.skip;

describe("Prepared standalone AI text recovery (disposable PostgreSQL)", () => {
  integrationIt.each([
    "provider-permit",
    "new-inbound",
    "control-transition",
  ] as const)(
    "proves the original reservation only while the exact turn and message remain pre-provider (%s)",
    async (scenario) => {
      const suffix = randomUUID().replaceAll("-", "");
      const shopId = `prepared-ai-${suffix}`;
      const conversationId = `${shopId}-conversation`;
      const claimedAt = new Date();
      const to = "+447700900000";
      const turn = {
        shopId,
        conversationId,
        claimedAt,
        to,
        observedVersion: 3,
        expectedControlRevision: 0,
        checkoutRecoveryId: null,
      };
      const plan = {
        schemaVersion: 1,
        kind: "TEXT",
        body: "Original prepared reply",
      } as const;
      await prisma.shop.create({
        data: {
          id: shopId,
          domain: `${shopId}.example.test`,
          status: "ACTIVE",
        },
      });
      try {
        await prisma.conversation.create({
          data: {
            id: conversationId,
            shopId,
            type: "PRODUCT_SUPPORT",
            controlRevision: 0,
            inboundVersion: 3,
            lastProcessedVersion: 0,
            pendingTurnStartedAt: claimedAt,
          },
        });
        expect(
          await new ConversationService().claimTurn(
            conversationId,
            3,
            claimedAt,
          ),
        ).toEqual({ conversationId, inboundVersion: 3, claimedAt });
        const message = await prisma.conversationMessage.create({
          data: {
            conversationId,
            senderType: "AGENT",
            direction: "OUTBOUND",
            content: plan.body,
          },
        });
        const key = `agent:${conversationId}:3`;
        await prisma.usageEvent.create({
          data: {
            shopId,
            idempotencyKey: key,
            sourceId: message.id,
            sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
            metric: "OUTBOUND_AUTOMATED_MESSAGE",
            quantity: 1,
          },
        });
        const inspect = (input = turn) =>
          prisma.$transaction((tx) => inspectPreparedAgentText(tx, input));
        expect(await inspect()).toBeNull();
        const receipt = {
          shopId,
          conversationId,
          messageId: message.id,
          controlRevision: 0,
          inboundVersion: 3,
          firstPair: null,
        };
        const identity = {
          recoveryId: null,
          recipientDigest: agentTextRecipientDigest(to),
          receipt,
        };
        expect(
          await prepareUnadmittedContent(
            { database: prisma },
            message.id,
            plan.body,
            plan,
            { shopId, conversationId },
            receipt,
            undefined,
            undefined,
            identity,
          ),
        ).toBe(true);
        expect(
          await prepareUnadmittedContent(
            { database: prisma },
            message.id,
            "Changed",
            { ...plan, body: "Changed" },
            { shopId, conversationId },
            receipt,
            undefined,
            undefined,
            identity,
          ),
        ).toBe(false);
        expect(await inspect()).toMatchObject({
          messageId: message.id,
          frozen: { plan },
        });
        expect(await inspect({ ...turn, to: "+447700900001" })).toBeNull();
        expect(
          await inspect({
            ...turn,
            claimedAt: new Date(claimedAt.getTime() + 1),
          }),
        ).toBeNull();
        if (scenario === "provider-permit") {
          await prisma.conversationMessage.update({
            where: { id: message.id },
            data: {
              providerDispatchKey: `permit-${suffix}`,
              providerDispatchAdmittedAt: claimedAt,
              providerDispatchControlRevision: 0,
            },
          });
          expect(await inspect()).toBeNull();
        } else if (scenario === "new-inbound") {
          await prisma.conversation.update({
            where: { id: conversationId },
            data: { inboundVersion: 4 },
          });
          expect(await inspect()).toBeNull();
        } else {
          const changeOwner = async (
            fromMode: "AI" | "HUMAN",
            toMode: "AI" | "HUMAN",
            fromRevision: number,
          ) => {
            const toRevision = fromRevision + 1;
            const changedAt = new Date(claimedAt.getTime() + toRevision);
            await prisma.$transaction(async (tx) => {
              await tx.conversation.update({
                where: { id: conversationId },
                data: {
                  controlMode: toMode,
                  controlRevision: toRevision,
                  controlChangedAt: changedAt,
                },
              });
              await tx.conversationControlEvent.create({
                data: {
                  conversationId,
                  fromMode,
                  toMode,
                  fromRevision,
                  toRevision,
                  occurredAt: changedAt,
                },
              });
            });
          };
          await changeOwner("AI", "HUMAN", 0);
          expect(await inspect()).toBeNull();
          await changeOwner("HUMAN", "AI", 1);
          expect(await inspect()).toBeNull();
          expect(
            await inspect({ ...turn, expectedControlRevision: 2 }),
          ).toBeNull();
          expect(
            await prisma.conversationControlEvent.count({
              where: { conversationId },
            }),
          ).toBe(2);
        }
        expect(
          await prisma.usageEvent.count({ where: { idempotencyKey: key } }),
        ).toBe(1);
        expect(
          await prisma.conversationMessage.count({ where: { conversationId } }),
        ).toBe(1);
      } finally {
        await prisma.shop.delete({ where: { id: shopId } });
      }
    },
    30_000,
  );
});
