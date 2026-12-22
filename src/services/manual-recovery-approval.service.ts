import type { PrismaClient } from "@prisma/client";
import prisma from "../lib/db.js";

/** Capture the hold against the durable recovery, before funding or dispatch. */
export async function holdForManualApproval(
  recoveryId: string,
  shopId: string,
  db: Pick<PrismaClient, "$queryRaw"> = prisma,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    UPDATE "commerce"."CheckoutRecovery" r
    SET "manualApprovalRequestedAt" = COALESCE(r."manualApprovalRequestedAt", CURRENT_TIMESTAMP)
    FROM "commerce"."Shop" s
    WHERE r.id = ${recoveryId} AND r."shopId" = ${shopId}
      AND s.id = r."shopId" AND s.status = 'ACTIVE'
      AND r.status = 'DETECTED' AND r."manualApprovalGrantedAt" IS NULL
      AND r."completedAt" IS NULL AND r."expiredAt" IS NULL
      AND r."messageSentAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM commerce."CheckoutRecovery" newer
        WHERE newer."shopId" = r."shopId" AND newer."checkoutToken" = r."checkoutToken"
          AND newer.generation > r.generation
      )
      AND (s."manualRecoveryApproval" OR r."manualApprovalRequestedAt" IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM billing."Subscription" sub
          JOIN billing."BillingPlan" plan ON plan.id = sub."planId"
          JOIN billing."BillingPlanFeature" m ON m."planId" = plan.id AND m.enabled
          JOIN billing."Feature" f ON f.id = m."featureId"
          LEFT JOIN billing."ShopFeaturePreference" p
            ON p."shopId" = s.id AND p."featureId" = f.id
          WHERE sub."shopId" = s.id AND sub.status IN ('ACTIVE', 'TRIALING')
            AND plan.active AND f.key = 'checkout_recovery' AND f.active
            AND f."activationMode" = 'MERCHANT_OPT_IN' AND p.enabled IS NOT TRUE
        ))
    RETURNING r.id
  `;
  return rows.length > 0;
}

/** A denied initial send can be tried again only after a fresh merchant approval. */
export async function holdForLifetimeDailyCap(
  { recoveryId, shopId, outreachAttemptId }: {
    recoveryId: string;
    shopId: string;
    outreachAttemptId: string;
  },
  db: Pick<PrismaClient, "$executeRaw"> = prisma,
): Promise<void> {
  await db.$executeRaw`
    WITH held AS (
      UPDATE commerce."CheckoutRecovery" r
      SET "manualApprovalRequestedAt" = COALESCE(r."manualApprovalRequestedAt", CURRENT_TIMESTAMP),
          "manualApprovalGrantedAt" = NULL,
          "manualApprovalQueuedAt" = NULL,
          "admissionBlockReason" = CASE
            WHEN r."admissionBlockReason" = 'RECOVERY_CAPACITY_EXHAUSTED' THEN NULL
            ELSE r."admissionBlockReason"
          END
      FROM commerce."Shop" s
      WHERE r.id = ${recoveryId} AND r."shopId" = ${shopId}
        AND s.id = r."shopId" AND s.status = 'ACTIVE' AND r.status = 'DETECTED'
        AND r."completedAt" IS NULL AND r."expiredAt" IS NULL AND r."messageSentAt" IS NULL
        AND EXISTS (
          SELECT 1 FROM commerce."RecoveryOutreachAttempt" a
          WHERE a.id = ${outreachAttemptId} AND a."checkoutRecoveryId" = r.id
            AND a.sequence = 1 AND a.trigger = 'INITIAL'
            AND a.status IN ('PENDING', 'CAPACITY_BLOCKED')
            AND a."sentAt" IS NULL AND a."outboundMessageId" IS NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM commerce."CheckoutRecovery" newer
          WHERE newer."shopId" = r."shopId" AND newer."checkoutToken" = r."checkoutToken"
            AND newer.generation > r.generation
        )
      RETURNING r.id
    )
    UPDATE commerce."RecoveryOutreachAttempt" a
    SET status = 'CAPACITY_BLOCKED', "updatedAt" = CURRENT_TIMESTAMP
    FROM held
    WHERE a.id = ${outreachAttemptId} AND a."checkoutRecoveryId" = held.id
      AND a.status IN ('PENDING', 'CAPACITY_BLOCKED')
      AND a."sentAt" IS NULL AND a."outboundMessageId" IS NULL
  `;
}

export async function wasManuallyApproved(
  recoveryId: string,
  shopId: string,
  db: Pick<PrismaClient, "$queryRaw"> = prisma,
  approvedAtMs?: number,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ approved: boolean }[]>`
    SELECT ("manualApprovalGrantedAt" IS NOT NULL) AS approved
    FROM "commerce"."CheckoutRecovery"
    WHERE id = ${recoveryId} AND "shopId" = ${shopId}
      AND (${approvedAtMs === undefined} OR "manualApprovalGrantedAt" = ${approvedAtMs === undefined ? null : new Date(approvedAtMs)})
  `;
  return rows[0]?.approved === true;
}

/** An approval applies to the original first message of this checkout only. */
export async function hasInitialRecoveryApproval(
  scope: { recoveryId: string; shopId: string; outreachAttemptId?: string },
  db: Pick<PrismaClient, "$queryRaw"> = prisma,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM commerce."CheckoutRecovery" r
    WHERE r.id = ${scope.recoveryId} AND r."shopId" = ${scope.shopId}
      AND r.status = 'DETECTED'
      AND r."completedAt" IS NULL AND r."expiredAt" IS NULL
      AND r."messageSentAt" IS NULL
      AND r."manualApprovalRequestedAt" <= r."manualApprovalGrantedAt"
      AND (${scope.outreachAttemptId ?? null}::text IS NULL OR EXISTS (
        SELECT 1 FROM commerce."RecoveryOutreachAttempt" a
        WHERE a.id = ${scope.outreachAttemptId ?? null}
          AND a."checkoutRecoveryId" = r.id AND a.sequence = 1 AND a.trigger = 'INITIAL'
      ))
  `;
  return rows.length === 1;
}
