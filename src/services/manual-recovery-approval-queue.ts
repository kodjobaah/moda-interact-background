import { Queue } from "bullmq";
import { PENDING_RECOVERY_CANDIDATE_QUEUE } from "../domain/pending-recovery-candidate.js";
import { connectionRedis } from "../lib/redis.js";
import prisma from "../lib/db.js";

export const MANUAL_RECOVERY_APPROVED_JOB = "manual-recovery-approved-v1";
export type ManualRecoveryApprovedJob = {
  shopId: string;
  recoveryId: string;
  approvedAtMs?: number;
};

let queue: Queue<ManualRecoveryApprovedJob> | undefined;

export function manualRecoveryApprovedJobId(
  recoveryId: string,
  approvedAtMs?: number,
): string {
  const base = "manual-recovery-approved-" + recoveryId;
  return approvedAtMs === undefined ? base : `${base}-${approvedAtMs}`;
}

/** SQL is the durable handoff; Redis publication can be retried safely. */
export async function enqueueApprovedRecoveries(limit: number): Promise<void> {
  const pending = await prisma.$queryRaw<
    (ManualRecoveryApprovedJob & { approvedAt: Date })[]
  >`
    SELECT r.id AS "recoveryId", r."shopId", r."manualApprovalGrantedAt" AS "approvedAt"
    FROM "commerce"."CheckoutRecovery" r
    WHERE r.status = 'DETECTED'
      AND r."manualApprovalGrantedAt" IS NOT NULL AND r."manualApprovalQueuedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM billing."AdminRecoveryRepair" a
        WHERE a."recoveryId" = r.id AND a."shopId" = r."shopId"
      )
    ORDER BY r."manualApprovalGrantedAt", r.id
    LIMIT ${limit}
  `;
  if (!pending.length) return;
  queue ??= new Queue(PENDING_RECOVERY_CANDIDATE_QUEUE, {
    connection: connectionRedis,
  });
  for (const { recoveryId, shopId, approvedAt } of pending) {
    const approvedAtMs = approvedAt.getTime();
    await queue.add(
      MANUAL_RECOVERY_APPROVED_JOB,
      { recoveryId, shopId, approvedAtMs },
      {
        jobId: manualRecoveryApprovedJobId(recoveryId, approvedAtMs),
        attempts: 5,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: { age: 86400 },
        removeOnFail: { age: 86400 },
      },
    );
    await prisma.$executeRaw`
      UPDATE "commerce"."CheckoutRecovery" SET "manualApprovalQueuedAt" = CURRENT_TIMESTAMP
      WHERE id = ${recoveryId} AND "shopId" = ${shopId}
        AND "manualApprovalGrantedAt" = ${approvedAt} AND "manualApprovalQueuedAt" IS NULL
    `;
  }
}

export async function closeManualRecoveryApprovalQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}

export function startManualRecoveryApprovalPublisher(
  onError: (error: unknown) => void,
) {
  let pending: Promise<void> | undefined;
  const publish = () => {
    if (pending) return;
    pending = enqueueApprovedRecoveries(50)
      .catch(onError)
      .finally(() => {
        pending = undefined;
      });
  };
  const timer = setInterval(publish, 5000);
  timer.unref();
  publish();
  return async () => {
    clearInterval(timer);
    await pending;
    await closeManualRecoveryApprovalQueue();
  };
}
