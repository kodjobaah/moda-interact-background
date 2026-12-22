import { Prisma, type PrismaClient } from "@prisma/client";
import { SHOPIFY_FAILED_RESUMPTION_SOURCE } from "../../domain/failed-recovery-resumption.js";
import { SHOPIFY_CHECKOUT_RESUMPTION_REASON } from "../../domain/sent-recovery-resumption.js";

type CheckoutCycle = {
  id: string;
  shopId: string;
  checkoutToken: string;
  generation: number;
};

function unsentApprovalCheckout(cycle: CheckoutCycle, activityAt: Date) {
  return Prisma.sql`
    r.id = ${cycle.id} AND r."shopId" = ${cycle.shopId}
    AND r."checkoutToken" = ${cycle.checkoutToken} AND r.generation = ${cycle.generation}
    AND r.status = 'DETECTED' AND r."manualApprovalRequestedAt" IS NOT NULL
    AND r."manualApprovalGrantedAt" IS NULL AND r."messageSentAt" IS NULL
    AND r."completedAt" IS NULL AND r."expiredAt" IS NULL
    AND r."lastExternalActivityAt" < ${activityAt} AND r."detectedAt" < ${activityAt}
    AND NOT EXISTS (
      SELECT 1 FROM whatsapp."Conversation" c WHERE c."checkoutRecoveryId" = r.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM commerce."RecoveryOutreachAttempt" a WHERE a."checkoutRecoveryId" = r.id
        AND (a."sentAt" IS NOT NULL OR a."outboundMessageId" IS NOT NULL
             OR a.status NOT IN ('PENDING', 'CANCELLED'))
    )
    AND NOT EXISTS (
      SELECT 1 FROM commerce."CheckoutRecovery" newer
      WHERE newer."shopId" = r."shopId" AND newer."checkoutToken" = r."checkoutToken"
        AND newer.generation > r.generation
    )
  `;
}

/** The initial gate and manual approvals share the Shop lock. A cycle waiting
 * for approval has no provider admission, so the unsent draft can close. */
export async function closeUnsentApprovalCheckout(
  db: Pick<PrismaClient, "$queryRaw" | "$transaction">,
  cycle: CheckoutCycle,
  activityAt: Date,
) {
  const predicate = unsentApprovalCheckout(cycle, activityAt);
  const possible = await db.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM commerce."CheckoutRecovery" r WHERE ${predicate}
  `;
  if (!possible.length) return false;
  return db.$transaction(async (tx) => {
    const shops = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM commerce."Shop"
      WHERE id = ${cycle.shopId} AND platform = 'SHOPIFY' AND status = 'ACTIVE'
      FOR UPDATE
    `;
    if (!shops.length) return false;
    const changed = await tx.$queryRaw<{ id: string }[]>`
      UPDATE commerce."CheckoutRecovery" r
      SET status = 'CANCELLED', "lastExternalActivityAt" = ${activityAt},
        "updatedAt" = CURRENT_TIMESTAMP
      WHERE ${predicate} RETURNING id
    `;
    if (changed.length !== 1) return false;
    await tx.recoveryOutreachAttempt.updateMany({
      where: {
        checkoutRecoveryId: cycle.id,
        status: "PENDING",
        sentAt: null,
        outboundMessageId: null,
      },
      data: { status: "CANCELLED", closedAt: activityAt },
    });
    await tx.checkoutRecoveryStatusHistory.create({
      data: {
        checkoutRecoveryId: cycle.id,
        fromStatus: "DETECTED",
        toStatus: "CANCELLED",
        reason: SHOPIFY_CHECKOUT_RESUMPTION_REASON,
        source: SHOPIFY_FAILED_RESUMPTION_SOURCE,
        metadata: {
          nextGeneration: cycle.generation + 1,
          activityAt: activityAt.toISOString(),
        },
      },
    });
    return true;
  });
}
