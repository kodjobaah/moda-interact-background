import type { Prisma } from "@prisma/client";
import {
  releasePreparedInitialFunding,
  releaseUnusedDeferredFunding,
} from "../../recovery-billing/deferred-initial-funding.js";
import { findExactRecoveryReservationSource } from "../../recovery-delivery-compensation/lineage.js";
import { requireLineage } from "../../recovery-delivery-compensation/types.js";
import { isProvisionalInitialUsage } from "../../../domain/terminal-initial-funding.js";
import { lockRecipientRetryWindow } from "../../recovery-delivery-retry/recipient-window.js";
import type { SqlTransaction } from "../recovery-conversation.sql.js";
import type {
  DispatchInput,
  FenceClock,
  FenceLogger,
  ReadyFollowUpPermit,
  SuppressedPermit,
} from "./types.js";

/** Reuse the final recipient gate for original prepared follow-ups without
 * applying the distinct physical-retry funding release policy to them. */
export async function checkRecipientMarketingPermit(
  tx: SqlTransaction,
  input: DispatchInput,
  messageId: string,
  retry: boolean,
  followUpPermit: ReadyFollowUpPermit | undefined,
  readClock: FenceClock,
  logger: FenceLogger,
): Promise<SuppressedPermit | null> {
  const initial = input.initialOutreach;
  const followUpRetry = input.followUpRetry;
  if (input.scheduledFollowUp) {
    const window = await lockRecipientRetryWindow(tx, {
      intentId: null,
      recipient: input.recipient,
      now: readClock(),
    });
    if (window.kind === "held") {
      logger.debug("recovery.follow_up.prepared_recipient_permit_held", {
        recoveryId: input.recoveryId,
        outreachAttemptId: input.scheduledFollowUp.attemptId,
        outboundMessageId: messageId,
        reason: window.reason,
        notBeforeAt: window.notBeforeAt,
      });
      // Preserve this opener's existing funding. The owner will re-inspect the
      // original pending message; no physical-retry release policy applies.
      return { kind: "suppressed", reason: window.reason };
    }
  }
  if (initial || followUpRetry) {
    const attemptId =
      followUpRetry?.outreachAttemptId ?? initial!.outreachAttemptId;
    const window = await lockRecipientRetryWindow(tx, {
      intentId:
        retry || followUpRetry ? attemptId.slice("retry_".length) : null,
      recipient: input.recipient,
      now: readClock(),
    });
    if (window.kind === "held") {
      if (initial && window.reason === "recipient-retry-cooldown") {
        await releasePreparedInitialFunding(
          tx as Prisma.TransactionClient,
          {
            shopId: input.shopId,
            recoveryId: input.recoveryId,
            outreachAttemptId: attemptId,
            outboundMessageId: messageId,
          },
          initial.recoveryCreditSourceKey,
          readClock(),
        );
      }
      if (
        followUpRetry &&
        followUpPermit &&
        window.reason === "recipient-retry-cooldown"
      ) {
        // The exact follow-up permit gate above proved the pending claim,
        // block, immutable opener and absence of provider dispatch. The
        // owner locks are still held. Never release on unknown outcomes.
        const db = tx as Prisma.TransactionClient;
        const source = await findExactRecoveryReservationSource(
          db,
          input.shopId,
          attemptId,
        );
        const block = await db.conversationAllowanceBlock.findUnique({
          where: { id: followUpPermit.blockId },
        });
        const usage = await db.usageEvent.findUnique({
          where: { idempotencyKey: followUpRetry.idempotencyKey },
          include: {
            committedReservation: { select: { id: true } },
            compensatedReservation: { select: { id: true } },
            _count: { select: { corrections: true } },
          },
        });
        requireLineage(
          source &&
            source.reservation.status === "RESERVED" &&
            source.reservation.sourceKey ===
              followUpRetry.recoveryCreditSourceKey &&
            block?.creditReservationId === source.reservation.id &&
            usage &&
            usage.sourceId === messageId &&
            isProvisionalInitialUsage(usage, input.shopId) &&
            !(await db.recoveryOutreachRetryIntent.count({
              where: { fundingReservationId: source.reservation.id },
            })),
          "follow-up marketing deferral funding identity changed",
        );
        await releaseUnusedDeferredFunding(db, source, readClock());
      }
      logger.debug("recovery.delivery_retry.recipient_permit_held", {
        shopId: input.shopId,
        checkoutRecoveryId: input.recoveryId,
        outreachAttemptId: attemptId,
        outboundMessageId: messageId,
        reason: window.reason,
        notBeforeAt: window.notBeforeAt,
      });
      return { kind: "suppressed", reason: window.reason } as const;
    }
  }
  return null;
}
