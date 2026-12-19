import type { Prisma, PrismaClient } from "@prisma/client";
import {
  canSupersedeFailedRecovery,
  matchesFailedRecoverySuccessor,
  SHOPIFY_FAILED_RESUMPTION_REASON,
  SHOPIFY_FAILED_RESUMPTION_SOURCE,
} from "../../domain/failed-recovery-resumption.js";
import { lockRecoveryContext } from "../recovery-conversation/recovery-conversation.sql.js";
import { canSupersedeSentRecovery, SHOPIFY_CHECKOUT_RESUMPTION_REASON } from "../../domain/sent-recovery-resumption.js";
import { closeUnsentApprovalCheckout } from "./pending-approval-resumption.js";

export type FailedRecoveryResumptionResult = "successor" | "unchanged";
type Database = Pick<
  PrismaClient,
  "$queryRaw" | "$transaction" | "checkoutRecoveryStatusHistory" | "checkoutRecovery"
>;
type Existing = {
  id: string;
  shopId: string;
  checkoutToken: string;
  status: string;
  generation: number;
  lastExternalActivityAt: Date;
};
type HistoryReader = Pick<
  Prisma.TransactionClient,
  "checkoutRecoveryStatusHistory"
>;

export async function isFailedRecoverySuccessor(
  db: HistoryReader,
  recovery: Existing,
  generation: number,
  activityAt: Date,
): Promise<boolean> {
  if (recovery.status !== "CANCELLED" || generation !== recovery.generation + 1)
    return false;
  const marker = await db.checkoutRecoveryStatusHistory.findFirst({
    where: {
      checkoutRecoveryId: recovery.id,
      toStatus: "CANCELLED",
      reason: { in: [SHOPIFY_FAILED_RESUMPTION_REASON, SHOPIFY_CHECKOUT_RESUMPTION_REASON] },
      source: SHOPIFY_FAILED_RESUMPTION_SOURCE,
    },
    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    select: { metadata: true },
  });
  return matchesFailedRecoverySuccessor(
    recovery,
    generation,
    activityAt,
    marker?.metadata,
  );
}

/** Close the failed snapshot and its retry intents atomically, keeping original
 * failure, reservation, compensation and notBeforeAt evidence for audit. */
export async function cancelSupersededRetryIntents(
  tx: Pick<Prisma.TransactionClient, "recoveryOutreachRetryIntent">,
  recoveryId: string,
  cancelledAt: Date,
) {
  return tx.recoveryOutreachRetryIntent.updateMany({
    where: {
      failedAttempt: { checkoutRecoveryId: recoveryId },
      cancelledAt: null,
    },
    data: { cancelledAt },
  });
}

export class FailedRecoveryResumptionService {
  constructor(private readonly db: Database) {}

  /** The caller holds the existing shop+checkout mutex. A CAS with the durable
   * generation and Shop -> Conversation locks also fences retry claims/permits. */
  async reconsider(
    existing: Existing,
    activityAt: Date,
  ): Promise<FailedRecoveryResumptionResult> {
    if (
      !Number.isFinite(activityAt.getTime()) ||
      !(existing.lastExternalActivityAt instanceof Date) ||
      activityAt < existing.lastExternalActivityAt
    )
      return "unchanged";
    if (existing.status === "CANCELLED") {
      return (await isFailedRecoverySuccessor(
        this.db,
        existing,
        existing.generation + 1,
        activityAt,
      ))
        ? "successor"
        : "unchanged";
    }
    if (!["DETECTED", "MESSAGE_SENT", "ENGAGED"].includes(existing.status))
      return "unchanged";
    if (existing.status === "DETECTED" && activityAt > existing.lastExternalActivityAt) {
      const { id, shopId, checkoutToken, generation } = existing;
      if (await closeUnsentApprovalCheckout(this.db, { id, shopId, checkoutToken, generation }, activityAt))
        return "successor";
    }
    // Avoid opening a transaction for ordinary checkout updates. This read is
    // a filter only: the definitive decision is made under owner locks below.
    const pointer = await this.db.checkoutRecovery.findFirst({
      where: {
        id: existing.id,
        shopId: existing.shopId,
        generation: existing.generation,
        shop: { platform: "SHOPIFY" },
        OR: [
          { status: { in: ["MESSAGE_SENT", "ENGAGED"] }, messageSentAt: { lt: activityAt } },
          {
            outreachAttempts: {
              some: {
                sequence: 1,
                trigger: "INITIAL",
                status: "FAILED",
                deliveryRetryIntent: { isNot: null },
              },
            },
          },
        ],
      },
      select: { conversation: { select: { id: true } } },
    });
    if (!pointer?.conversation) return "unchanged";
    const conversationId = pointer.conversation.id;
    return this.db.$transaction<FailedRecoveryResumptionResult>(
      async (tx) => {
        const owner = await lockRecoveryContext(tx, conversationId);
        if (
          !owner ||
          owner.shopId !== existing.shopId ||
          owner.recoveryId !== existing.id
        )
          return "unchanged";
        const recovery = await tx.checkoutRecovery.findUnique({
          where: { id: existing.id },
          include: {
            conversation: {
              select: {
                id: true,
                controlMode: true,
                inboundVersion: true,
                lastInboundAt: true,
              },
            },
            outreachAttempts: {
              select: {
                id: true,
                sequence: true,
                trigger: true,
                status: true,
                initiatedBy: true,
                customerRespondedAt: true,
                outboundMessage: {
                  select: {
                    id: true,
                    conversationId: true,
                    direction: true,
                    senderType: true,
                    status: true,
                    providerMessageId: true,
                    sentAt: true,
                    providerFailureCode: true,
                    failedAt: true,
                    deliveredAt: true,
                    readAt: true,
                    providerDispatchKey: true,
                    providerDispatchAdmittedAt: true,
                    providerDispatchControlRevision: true,
                  },
                },
                deliveryRetryIntent: {
                  select: {
                    failedAttemptId: true,
                    failedMessageId: true,
                    providerFailureCode: true,
                    policy: true,
                    notBeforeAt: true,
                    expectedGeneration: true,
                    expectedLastExternalActivityAt: true,
                  },
                },
              },
            },
          },
        });
        if (
          !recovery ||
          recovery.shopId !== existing.shopId ||
          recovery.checkoutToken !== existing.checkoutToken ||
          recovery.generation !== existing.generation
        )
          return "unchanged";
        const failed = canSupersedeFailedRecovery(recovery, activityAt);
        if (!failed) {
          if (!canSupersedeSentRecovery(recovery, activityAt)) return "unchanged";
          const unresolved = await tx.conversationMessage.findFirst({
            where: {
              conversationId,
              direction: "OUTBOUND",
              OR: [
                { status: "PENDING", providerDispatchAdmittedAt: { not: null } },
                { deliveryParts: { some: { state: { in: ["ADMITTED", "UNKNOWN"] } } } },
              ],
            },
            select: { id: true },
          });
          if (unresolved) return "unchanged";
        }
        const latest = await tx.checkoutRecovery.findFirst({
          where: {
            shopId: recovery.shopId,
            checkoutToken: recovery.checkoutToken,
          },
          orderBy: [{ generation: "desc" }, { id: "desc" }],
          select: { id: true },
        });
        if (latest?.id !== recovery.id) return "unchanged";
        // No late provider send may be admitted after the recovery is closed.
        const changed = await tx.checkoutRecovery.updateMany({
          where: {
            id: recovery.id,
            generation: recovery.generation,
            status: recovery.status,
            lastExternalActivityAt: recovery.lastExternalActivityAt,
            completedAt: null,
            expiredAt: null,
          },
          data: { status: "CANCELLED", lastExternalActivityAt: activityAt },
        });
        if (changed.count !== 1)
          throw new Error("Failed recovery resumption compare-and-set lost");
        await cancelSupersededRetryIntents(tx, recovery.id, activityAt);
        await tx.checkoutRecoveryStatusHistory.create({
          data: {
            checkoutRecoveryId: recovery.id,
            fromStatus: recovery.status,
            toStatus: "CANCELLED",
            source: SHOPIFY_FAILED_RESUMPTION_SOURCE,
            reason: failed
              ? SHOPIFY_FAILED_RESUMPTION_REASON
              : SHOPIFY_CHECKOUT_RESUMPTION_REASON,
            metadata: {
              nextGeneration: recovery.generation + 1,
              activityAt: activityAt.toISOString(),
            },
          },
        });
        return "successor";
      },
      { isolationLevel: "ReadCommitted" },
    );
  }
}
