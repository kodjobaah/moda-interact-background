import type { Prisma, PrismaClient } from "@prisma/client";
import prisma from "../lib/db.js";
import { holdForManualApproval } from "./manual-recovery-approval.service.js";

const source = "initial-outreach-gate";

export type InitialOutreachScope = {
  recoveryId: string;
  outreachAttemptId: string;
};
/** Physical delivery retries have their own provider and funding permissions. */
export function originalInitialOutreachScope(
  recoveryId: string,
  outreachAttemptId: string,
): InitialOutreachScope | undefined {
  return outreachAttemptId.startsWith("retry_")
    ? undefined
    : { recoveryId, outreachAttemptId };
}

type CheckoutScope = InitialOutreachScope & { shopId: string };
type GateResult = "admitted" | "awaiting-approval" | "ineligible";

export async function hasInitialOutreachAdmission(
  scope: CheckoutScope,
  db: Pick<PrismaClient, "$queryRaw"> = prisma,
): Promise<boolean> {
  const rows = await db.$queryRaw<{ admitted: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM commerce."CheckoutRecoveryStatusHistory" h
      JOIN commerce."CheckoutRecovery" r ON r.id = h."checkoutRecoveryId"
      JOIN commerce."RecoveryOutreachAttempt" a ON a."checkoutRecoveryId" = r.id
      WHERE r.id = ${scope.recoveryId} AND r."shopId" = ${scope.shopId}
        AND r.status = 'DETECTED' AND r."completedAt" IS NULL
        AND r."expiredAt" IS NULL AND r."messageSentAt" IS NULL
        AND (r."manualApprovalRequestedAt" IS NULL
          OR r."manualApprovalRequestedAt" <= r."manualApprovalGrantedAt")
        AND a.id = ${scope.outreachAttemptId}
        AND a.sequence = 1 AND a.trigger = 'INITIAL' AND a."sentAt" IS NULL
        AND h.source = ${source} AND h.reason IN ('automatic', 'manual')
        AND h."toStatus" = 'DETECTED'
        AND h.metadata->>'outreachAttemptId' = a.id
        AND h.metadata->>'generation' = r.generation::text
    ) AS admitted
  `;
  return rows[0]?.admitted === true;
}

/** Serialize the admission decision with merchant preference saves and approval. */
export async function admitInitialOutreach(
  scope: CheckoutScope,
  transaction?: Prisma.TransactionClient,
): Promise<GateResult> {
  const decide = async (tx: Prisma.TransactionClient): Promise<GateResult> => {
    const shops = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM commerce."Shop"
      WHERE id = ${scope.shopId} AND status = 'ACTIVE'
      FOR UPDATE
    `;
    if (!shops.length) return "ineligible";
    const rows = await tx.$queryRaw<
      { generation: number; approved: boolean }[]
    >`
      SELECT r.generation,
        COALESCE(r."manualApprovalRequestedAt" <= r."manualApprovalGrantedAt", false) AS approved
      FROM commerce."CheckoutRecovery" r
      JOIN commerce."RecoveryOutreachAttempt" a ON a."checkoutRecoveryId" = r.id
      WHERE r.id = ${scope.recoveryId} AND r."shopId" = ${scope.shopId}
        AND r.status = 'DETECTED' AND r."completedAt" IS NULL
        AND r."expiredAt" IS NULL AND r."messageSentAt" IS NULL
        AND a.id = ${scope.outreachAttemptId} AND a.sequence = 1
        AND a.trigger = 'INITIAL' AND a.status IN ('PENDING', 'CAPACITY_BLOCKED')
        AND a."sentAt" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM commerce."CheckoutRecovery" newer
          WHERE newer."shopId" = r."shopId" AND newer."checkoutToken" = r."checkoutToken"
            AND newer.generation > r.generation
        )
      FOR UPDATE OF r, a
    `;
    const recovery = rows[0];
    if (!recovery) return "ineligible";
    if (await hasInitialOutreachAdmission(scope, tx)) return "admitted";
    if (
      !recovery.approved &&
      (await holdForManualApproval(scope.recoveryId, scope.shopId, tx))
    )
      return "awaiting-approval";

    await tx.checkoutRecoveryStatusHistory.create({
      data: {
        checkoutRecoveryId: scope.recoveryId,
        fromStatus: "DETECTED",
        toStatus: "DETECTED",
        source,
        reason: recovery.approved ? "manual" : "automatic",
        metadata: {
          generation: recovery.generation,
          outreachAttemptId: scope.outreachAttemptId,
        },
      },
    });
    return "admitted";
  };
  return transaction ? decide(transaction) : prisma.$transaction(decide);
}
