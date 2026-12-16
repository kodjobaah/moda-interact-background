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
    WHERE r.id = ${recoveryId} AND r."shopId" = ${shopId} AND s.id = r."shopId"
      AND r.status = 'DETECTED' AND r."manualApprovalGrantedAt" IS NULL
      AND (s."manualRecoveryApproval" OR r."manualApprovalRequestedAt" IS NOT NULL)
    RETURNING r.id
  `;
  return rows.length > 0;
}

export async function wasManuallyApproved(
  recoveryId: string,
  shopId: string,
  db: Pick<PrismaClient, "$queryRaw"> = prisma,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ approved: boolean }[]>`
    SELECT ("manualApprovalGrantedAt" IS NOT NULL) AS approved
    FROM "commerce"."CheckoutRecovery"
    WHERE id = ${recoveryId} AND "shopId" = ${shopId}
  `;
  return rows[0]?.approved === true;
}

