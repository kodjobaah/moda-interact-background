import { isInitialOutreachIdentity } from "./recovery-outreach-identity.js";
import { isUnusedInitialFunding } from "./deferred-initial-funding.js";

export function terminalInitialFundingReason(recovery: {
  status: string;
  completedAt: Date | null;
  expiredAt: Date | null;
}): string | null {
  if (recovery.status === "COMPLETED" || recovery.completedAt)
    return "checkout-completed";
  if (recovery.status === "EXPIRED" || recovery.expiredAt)
    return "checkout-expired";
  if (recovery.status === "CANCELLED") return "checkout-cancelled";
  return null;
}

/** Terminal recovery is not itself proof of non-dispatch. Only the original
 * automated initial claim or a physical initial retry may be reclaimed here.
 * An already linked, explicit pre-provider refusal is also safe to reconcile. */
export function terminalInitialClaimKind(attempt: {
  id: string;
  sequence: number;
  trigger: string;
  status: string;
  initiatedBy: string | null;
  sentAt: Date | null;
  outboundMessageId: string | null;
  failureCode: string | null;
  closedAt: Date | null;
  customerRespondedAt: Date | null;
  followUpDueAt: Date | null;
}): "unlinked" | "refused" | null {
  if (
    !isInitialOutreachIdentity(attempt) ||
    (attempt.initiatedBy !== null && attempt.initiatedBy !== "AUTOMATION") ||
    attempt.sentAt ||
    attempt.customerRespondedAt ||
    attempt.followUpDueAt
  )
    return null;
  if (
    ["PENDING", "CAPACITY_BLOCKED", "CANCELLED"].includes(attempt.status) &&
    !attempt.outboundMessageId &&
    !attempt.failureCode &&
    (!attempt.closedAt || attempt.status === "CANCELLED")
  )
    return "unlinked";
  if (
    ["FAILED", "CANCELLED"].includes(attempt.status) &&
    attempt.outboundMessageId &&
    attempt.failureCode === "PRE_PROVIDER_REFUSED" &&
    attempt.closedAt
  )
    return "refused";
  return null;
}

/** A period-close release may already have returned the capacity. Never
 * release it again or clear its historical release reason. */
export function isUnusedTerminalInitialFunding(
  source: Parameters<typeof isUnusedInitialFunding>[0],
): boolean {
  return (
    isUnusedInitialFunding(source) ||
    (source.status === "RELEASED" &&
      source.releaseReason === "PERIOD_CLOSED" &&
      isUnusedInitialFunding({ ...source, releaseReason: null }))
  );
}

/** Provisional automation usage is not a debit, refund, report or correction.
 * Refuse deletion if another accounting owner already references the row. */
export function isProvisionalInitialUsage(
  usage: {
    shopId: string;
    sourceId: string | null;
    metric: string;
    sourceType: string | null;
    quantity: unknown;
    committedReservation: unknown;
    compensatedReservation: unknown;
    correctionOfUsageEventId: string | null;
    _count: { corrections: number };
    shopifyReportState: string;
    shopifyIdempotencyKey: string | null;
  },
  shopId: string,
): boolean {
  return (
    !!usage.sourceId &&
    usage.shopId === shopId &&
    usage.metric === "OUTBOUND_AUTOMATED_MESSAGE" &&
    usage.sourceType === "OUTBOUND_AUTOMATED_MESSAGE" &&
    Number(usage.quantity) === 1 &&
    !usage.committedReservation &&
    !usage.compensatedReservation &&
    !usage.correctionOfUsageEventId &&
    usage._count.corrections === 0 &&
    usage.shopifyReportState === "NOT_APPLICABLE" &&
    !usage.shopifyIdempotencyKey
  );
}
