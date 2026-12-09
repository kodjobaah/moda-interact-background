#!/usr/bin/env node

import process from "node:process";
import { PrismaClient } from "@prisma/client";
import { reconcileTerminalInitialFunding } from "../src/services/recovery-billing/terminal-initial-funding.ts";
import { lockRecoveryContext } from "../src/services/recovery-conversation/recovery-conversation.sql.ts";

const usage = [
  "Usage: node --import tsx scripts/cancel-unsent-test-recovery.mjs [--apply]",
  "       SHOP_DOMAIN RECOVERY_ID ATTEMPT_ID MESSAGE_ID RESERVATION_ID",
  "Default: rehearse the cancellation in a transaction and roll it back.",
  "Use only for the selected prelaunch Shopify test shop with send workers stopped.",
].join("\n");

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }

  const apply = args[0] === "--apply";
  const targets = args.slice(apply ? 1 : 0);
  const [domain, recoveryId, outreachAttemptId, messageId, reservationId] =
    targets;
  if (
    targets.length !== 5 ||
    !/^demo-[a-z0-9-]+\.myshopify\.com$/.test(domain) ||
    targets.slice(1).some((value) => !/^c[a-z0-9]+$/.test(value))
  ) {
    throw new Error(usage);
  }

  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");

  const prisma = new PrismaClient();
  try {
    const [database] =
      await prisma.$queryRaw`SELECT current_database() AS name`;
    if (database?.name !== "moda_interact_postgres_production")
      throw new Error("Unexpected database. Use the prelaunch database.");

    const shop = await prisma.shop.findUnique({
      where: { domain },
      select: { id: true, platform: true },
    });
    if (!shop || shop.platform !== "SHOPIFY")
      throw new Error("Shopify test shop not found.");

    const conversation = await prisma.conversation.findUnique({
      where: { checkoutRecoveryId: recoveryId },
      select: { id: true },
    });
    if (!conversation) throw new Error("Recovery conversation not found.");

    const scope = {
      shopId: shop.id,
      recoveryId,
      conversationId: conversation.id,
      outreachAttemptId,
    };
    const rollback = new Error("Rehearsal rollback");
    let settled;
    // Use the worker's real cleanup in the same transaction as cancellation.
    // A held, ambiguous, or mismatched result rolls back every change.
    const guardedDb = {
      $transaction: (reconcile, options) =>
        prisma.$transaction(
          async (tx) => {
            const owner = await lockRecoveryContext(tx, scope.conversationId, {
              shopId: scope.shopId,
              recoveryId,
              contention: "nowait",
            });
            if (!owner || owner.inboundVersion !== 0 || owner.lastInboundAt)
              throw new Error(
                "Recovery ownership or inbound activity changed.",
              );

            const attempt = await tx.recoveryOutreachAttempt.findFirst({
              where: {
                id: outreachAttemptId,
                checkoutRecoveryId: recoveryId,
                sequence: 1,
                trigger: "INITIAL",
                status: "PENDING",
                outboundMessageId: null,
                sentAt: null,
              },
              select: { id: true },
            });
            const provisionalUsage = await tx.usageEvent.findUnique({
              where: {
                idempotencyKey: `recovery-outreach:${outreachAttemptId}`,
              },
              select: { shopId: true, sourceId: true },
            });
            if (
              !attempt ||
              provisionalUsage?.shopId !== shop.id ||
              provisionalUsage.sourceId !== messageId ||
              (await tx.recoveryOutreachAttempt.count({
                where: {
                  checkoutRecoveryId: recoveryId,
                  id: { not: outreachAttemptId },
                },
              })) !== 0
            ) {
              throw new Error(
                "Initial attempt or provisional message link changed.",
              );
            }

            const changed = await tx.checkoutRecovery.updateMany({
              where: {
                id: recoveryId,
                shopId: shop.id,
                status: "DETECTED",
                completedAt: null,
                expiredAt: null,
              },
              data: { status: "CANCELLED" },
            });
            if (changed.count !== 1)
              throw new Error("Expected exactly one active DETECTED recovery.");

            const result = await reconcile(tx);
            if (
              result.kind !== "cancelled" ||
              result.reservationId !== reservationId ||
              !result.released
            ) {
              throw new Error(
                `Cleanup not applied: ${result.kind} (${result.reason})`,
              );
            }
            await tx.checkoutRecoveryStatusHistory.create({
              data: {
                checkoutRecoveryId: recoveryId,
                fromStatus: "DETECTED",
                toStatus: "CANCELLED",
                source: "PRELAUNCH_CUSTOMER_RESET",
                reason: "UNSENT_TEST_OUTREACH",
              },
            });
            settled = result;
            if (!apply) throw rollback;
            return result;
          },
          {
            ...options,
            // This operator command performs the full settlement over a remote
            // connection. Keep the worker's isolation level and allow for latency.
            maxWait: 10_000,
            timeout: 60_000,
          },
        ),
    };

    try {
      await reconcileTerminalInitialFunding(guardedDb, scope, new Date());
    } catch (error) {
      if (error !== rollback || apply) {
        if (error?.code === "P2028") {
          throw new Error(
            `Prisma lost the cleanup transaction: ${error.message}`,
            { cause: error },
          );
        }
        throw error;
      }
    }

    console.log(
      JSON.stringify({
        mode: apply ? "applied" : "rehearsed-and-rolled-back",
        recoveryId,
        outreachAttemptId,
        messageId,
        ...settled,
      }),
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
