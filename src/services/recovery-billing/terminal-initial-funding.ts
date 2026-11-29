import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { isUnsubmittedInitialMessage } from "../../domain/deferred-initial-funding.js";
import {
  isProvisionalInitialUsage,
  isUnusedTerminalInitialFunding,
  terminalInitialClaimKind,
  terminalInitialFundingReason,
} from "../../domain/terminal-initial-funding.js";
import { lockRecoveryContext } from "../recovery-conversation/recovery-conversation.sql.js";
import { findExactRecoveryReservationSource } from "../recovery-delivery-compensation/lineage.js";
import { removeExactAutomatedUsage } from "../recovery-delivery-compensation/automated-usage.js";
import { releaseReservedSource } from "../recovery-delivery-compensation/reserved.js";
import { requireLineage } from "../recovery-delivery-compensation/types.js";
import {
  readInitialAttempt,
  readInitialMessage,
  validateInitialMessageIdentity,
} from "./initial-outreach-credit-evidence.js";
import { initialOutreachDiagnostic } from "../recovery-delivery-retry/error-diagnostic.js";
import { transactionFailureDetails } from "../recovery-delivery-retry/transaction-resilience.js";

export type TerminalInitialFundingScope = {
  shopId: string;
  recoveryId: string;
  conversationId: string;
  outreachAttemptId: string;
};
type Result =
  | { kind: "held" | "unchanged"; reason: string }
  | {
      kind: "cancelled";
      reason: string;
      reservationId: string;
      released: boolean;
    };
const held = (reason: string): Result => ({ kind: "held", reason });
const unchanged = (reason: string): Result => ({ kind: "unchanged", reason });
type Tx = Prisma.TransactionClient;

/** SQL-only settlement. The final provider fences share the Shop and
 * Conversation locks. Never release on expiry alone: prove the exact attempt,
 * message, reservation and provisional usage before performing any write.
 * A retry's historical predecessor remains immutable even after cancellation. */
export async function reconcileTerminalInitialFunding(
  db: Pick<PrismaClient, "$transaction">,
  scope: TerminalInitialFundingScope,
  now: Date,
): Promise<Result> {
  if (!Number.isFinite(now.getTime()))
    throw new RangeError("Invalid terminal funding clock");
  return db.$transaction((tx) => reconcileLocked(tx, scope, now), {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  });
}

async function reconcileLocked(
  tx: Tx,
  scope: TerminalInitialFundingScope,
  now: Date,
): Promise<Result> {
  const owner = await lockRecoveryContext(tx, scope.conversationId, {
    shopId: scope.shopId,
    recoveryId: scope.recoveryId,
    contention: "nowait",
  });
  if (!owner) return held("owner-mismatch");
  const locked = await tx.$queryRaw<
    Array<{ id: string }>
  >`SELECT id FROM commerce."CheckoutRecovery" WHERE id=${scope.recoveryId} FOR UPDATE NOWAIT`;
  if (locked.length !== 1) return held("recovery-missing");
  const recovery = await tx.checkoutRecovery.findUniqueOrThrow({
    where: { id: scope.recoveryId },
    select: {
      shopId: true,
      status: true,
      completedAt: true,
      expiredAt: true,
      shop: { select: { platform: true } },
    },
  });
  if (
    recovery.shopId !== scope.shopId ||
    !["SHOPIFY", "WOOCOMMERCE"].includes(recovery.shop.platform)
  )
    return held("recovery-owner-mismatch");
  const reason = terminalInitialFundingReason(recovery);
  if (!reason) return held("recovery-not-terminal");
  await tx.$queryRaw`SELECT id FROM commerce."RecoveryOutreachAttempt" WHERE id=${scope.outreachAttemptId} FOR UPDATE NOWAIT`;
  const attempt = await tx.recoveryOutreachAttempt.findUnique({
    where: { id: scope.outreachAttemptId },
    include: {
      deliveryRetryIntent: { select: { id: true } },
    },
  });
  if (
    !attempt ||
    attempt.checkoutRecoveryId !== scope.recoveryId ||
    attempt.deliveryRetryIntent
  )
    return held("attempt-identity-mismatch");
  const claim = terminalInitialClaimKind(attempt);
  if (!claim) return held("attempt-has-outreach-progress");
  const identity = await readInitialAttempt(tx, scope);
  if (identity.checkoutRecovery.conversation?.id !== scope.conversationId)
    return held("attempt-conversation-mismatch");
  if (
    await tx.merchantConversationSendCommand.findFirst({
      where: { recoveryOutreachAttemptId: attempt.id },
      select: { id: true },
    })
  )
    return held("merchant-command-exists");

  const source = await findExactRecoveryReservationSource(
    tx,
    scope.shopId,
    attempt.id,
  );
  if (!source) return unchanged("reservation-absent");
  const r = source.reservation;
  if (!isUnusedTerminalInitialFunding(r))
    return held("reservation-has-financial-evidence");
  // Releasing a reservation bound to an allowance or a different failed
  // delivery would bypass its accounting owner. Follow-up funding has its
  // own reconciliation service and is not handled by this path.
  if (
    (await tx.conversationAllowanceBlock.count({
      where: { creditReservationId: r.id },
    })) ||
    (await tx.recoveryOutreachRetryIntent.count({
      where: { fundingReservationId: r.id },
    }))
  )
    return held("reservation-already-attributed");

  const usage = await tx.usageEvent.findUnique({
    where: { idempotencyKey: `recovery-outreach:${attempt.id}` },
    include: {
      committedReservation: { select: { id: true } },
      compensatedReservation: { select: { id: true } },
      _count: { select: { corrections: true } },
    },
  });
  if (
    usage &&
    (!isProvisionalInitialUsage(usage, scope.shopId) ||
      (attempt.outboundMessageId &&
        attempt.outboundMessageId !== usage.sourceId))
  )
    return held("usage-not-provisional");
  const messageId = usage?.sourceId ?? attempt.outboundMessageId;
  // Stable attempt permits survive deletion of a provisional UsageEvent.
  const stableKey =
    recovery.shop.platform === "WOOCOMMERCE"
      ? `arch046-woo-initial-${createHash("sha256").update(scope.shopId).update("\0").update(attempt.id).digest("hex")}`
      : attempt.sequence >= 3
        ? `recovery-retry-${createHash("sha256").update(attempt.id).digest("hex")}`
        : null;
  if (
    stableKey &&
    (await tx.conversationMessage.findUnique({
      where: { providerDispatchKey: stableKey },
      select: { id: true },
    }))
  )
    return held("provider-permit-exists");
  if (messageId) {
    await tx.$queryRaw`SELECT id FROM whatsapp."ConversationMessage" WHERE id=${messageId} FOR UPDATE NOWAIT`;
    const message = await tx.conversationMessage.findUnique({
      where: { id: messageId },
      include: {
        deliveryRetryIntent: { select: { id: true } },
        _count: { select: { deliveryParts: true } },
      },
    });
    if (
      !message ||
      message.conversationId !== scope.conversationId ||
      message.deliveryRetryIntent ||
      (claim === "refused"
        ? message.status !== "FAILED"
        : message.status !== "PENDING") ||
      !isUnsubmittedInitialMessage({
        ...message,
        status: "PENDING",
        deliveryPartCount: message._count.deliveryParts,
      })
    )
      return held("provider-outcome-not-proven-unsent");
    const evidence = await readInitialMessage(tx, message.id);
    requireLineage(evidence, "terminal initial message evidence missing");
    const exact = await validateInitialMessageIdentity(
      tx,
      scope,
      identity,
      evidence,
      claim === "unlinked" || !!usage,
    );
    requireLineage(
      exact?.id === usage?.id,
      "terminal initial usage identity mismatch",
    );
    if (
      claim === "refused" &&
      !usage &&
      r.status === "RELEASED" &&
      !r.marketingDeferredAt
    )
      return unchanged("already-settled");
    // All proof is complete. Preserve the message as an explicitly unsent
    // historical refusal. Do not manufacture a provider failure timestamp.
    if (claim === "unlinked")
      await tx.conversationMessage.update({
        where: { id: message.id },
        data: { status: "FAILED" },
      });
    await removeExactAutomatedUsage(tx, scope.shopId, message.id, exact);
  } else {
    // No canonical usage does not imply that no message was created. Hold
    // if any unlinked outbound automation in this conversation could own it.
    if (
      await tx.conversationMessage.findFirst({
        where: {
          conversationId: scope.conversationId,
          direction: "OUTBOUND",
          senderType: "AUTOMATION",
          recoveryOutreachAttempt: null,
        },
        select: { id: true },
      })
    )
      return held("unlinked-outbound-exists");
    if (
      attempt.status === "CANCELLED" &&
      r.status === "RELEASED" &&
      !r.marketingDeferredAt
    )
      return unchanged("already-settled");
  }
  const released = r.status === "RESERVED";
  if (released) await releaseReservedSource(tx, source);
  if (r.marketingDeferredAt) {
    const cleared = await tx.usageReservation.updateMany({
      where: {
        id: r.id,
        status: "RELEASED",
        marketingDeferredAt: r.marketingDeferredAt,
      },
      data: { marketingDeferredAt: null },
    });
    requireLineage(
      cleared.count === 1,
      "terminal initial funding marker changed",
    );
  }
  const changed = await tx.recoveryOutreachAttempt.updateMany({
    where: {
      id: attempt.id,
      checkoutRecoveryId: scope.recoveryId,
      status: attempt.status,
      outboundMessageId: attempt.outboundMessageId,
      sentAt: null,
    },
    data: {
      status: messageId ? "FAILED" : "CANCELLED",
      closedAt: attempt.closedAt ?? now,
      followUpDueAt: null,
      ...(messageId
        ? { outboundMessageId: messageId, failureCode: "PRE_PROVIDER_REFUSED" }
        : {}),
    },
  });
  requireLineage(changed.count === 1, "terminal initial attempt changed");
  if (attempt.sequence >= 3)
    await tx.recoveryOutreachRetryIntent.updateMany({
      where: {
        id: attempt.id.slice("retry_".length),
        cancelledAt: null,
        failedAttempt: { checkoutRecoveryId: scope.recoveryId },
      },
      data: { cancelledAt: now },
    });
  return { kind: "cancelled", reason, reservationId: r.id, released };
}

/** Revisit historical terminal rows as well as newly expired ones. Cursor is
 * a bounded scan hint, not ownership; every write repeats all proof under
 * locks. Runs inside the existing recovery capacity-repair lease, regardless
 * of whether delivery-retry execution is enabled. */
export class TerminalInitialFundingCleanup {
  private afterId: string | undefined;
  private readonly db: Pick<
    PrismaClient,
    "$transaction" | "recoveryOutreachAttempt"
  >;
  private readonly log: StructuredLogger;

  constructor(
    db: Pick<PrismaClient, "$transaction" | "recoveryOutreachAttempt">,
    log: StructuredLogger,
  ) {
    this.db = db;
    this.log = log;
  }

  async runPage(limit = 50, now = new Date()) {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 250 ||
      !Number.isFinite(now.getTime())
    )
      throw new RangeError("Invalid terminal funding page");
    const attempts = await this.db.recoveryOutreachAttempt.findMany({
      where: {
        ...(this.afterId ? { id: { gt: this.afterId } } : {}),
        trigger: "INITIAL",
        sentAt: null,
        checkoutRecovery: {
          conversation: { isNot: null },
          OR: [
            { status: { in: ["COMPLETED", "EXPIRED", "CANCELLED"] } },
            { completedAt: { not: null } },
            { expiredAt: { not: null } },
          ],
        },
        OR: [
          {
            status: { in: ["PENDING", "CAPACITY_BLOCKED", "CANCELLED"] },
            outboundMessageId: null,
          },
          {
            status: { in: ["FAILED", "CANCELLED"] },
            failureCode: "PRE_PROVIDER_REFUSED",
            outboundMessageId: { not: null },
          },
        ],
      },
      orderBy: { id: "asc" },
      take: limit,
      select: {
        id: true,
        checkoutRecovery: {
          select: {
            id: true,
            shopId: true,
            conversation: { select: { id: true } },
          },
        },
      },
    });
    const counts = {
      scanned: attempts.length,
      cancelled: 0,
      held: 0,
      unchanged: 0,
      errors: 0,
    };
    for (const attempt of attempts) {
      const recovery = attempt.checkoutRecovery;
      if (!recovery.conversation) {
        counts.held++;
        continue;
      }
      const scope = {
        shopId: recovery.shopId,
        recoveryId: recovery.id,
        conversationId: recovery.conversation.id,
        outreachAttemptId: attempt.id,
      };
      try {
        const result = await reconcileTerminalInitialFunding(
          this.db,
          scope,
          now,
        );
        counts[result.kind]++;
        if (result.kind === "cancelled")
          this.log.info("recovery.terminal_initial_funding.cancelled", {
            ...scope,
            ...result,
          });
        else if (result.kind === "held")
          this.log.debug("recovery.terminal_initial_funding.held", {
            ...scope,
            reason: result.reason,
          });
      } catch (error) {
        counts.errors++;
        this.log.error("recovery.terminal_initial_funding.failed", {
          ...scope,
          ...transactionFailureDetails(error),
          sourceError: initialOutreachDiagnostic(error),
        });
      }
    }
    this.afterId = attempts.length === limit ? attempts.at(-1)!.id : undefined;
    return counts;
  }
}
