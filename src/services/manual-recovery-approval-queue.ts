import { Queue } from "bullmq";
import { PENDING_RECOVERY_CANDIDATE_QUEUE } from "../domain/pending-recovery-candidate.js";
import { connectionRedis } from "../lib/redis.js";
import prisma from "../lib/db.js";

export const MANUAL_RECOVERY_APPROVED_JOB = "manual-recovery-approved-v1";
export type ManualRecoveryApprovedJob = {
  shopId: string;
  recoveryId: string;
};

let queue: Queue<ManualRecoveryApprovedJob> | undefined;

export function manualRecoveryApprovedJobId(recoveryId: string): string {
  return "manual-recovery-approved-" + recoveryId;
}

/** SQL is the durable handoff; Redis publication can be retried safely. */
export async function enqueueApprovedRecoveries(limit: number): Promise<void> {
  const pending = await prisma.$queryRaw<ManualRecoveryApprovedJob[]>`
    SELECT id AS "recoveryId", "shopId"
    FROM "commerce"."CheckoutRecovery"
    WHERE status = 'DETECTED'
      AND "manualApprovalGrantedAt" IS NOT NULL AND "manualApprovalQueuedAt" IS NULL
    ORDER BY "manualApprovalGrantedAt", id
    LIMIT ${limit}
  `;
  if (!pending.length) return;
  queue ??= new Queue(PENDING_RECOVERY_CANDIDATE_QUEUE, {
    connection: connectionRedis,
  });
  for (const recovery of pending) {
    await queue.add(MANUAL_RECOVERY_APPROVED_JOB, recovery, {
      jobId: manualRecoveryApprovedJobId(recovery.recoveryId),
      attempts: 5,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: { age: 86400 },
      removeOnFail: { age: 86400 },
    });
    await prisma.$executeRaw`
      UPDATE "commerce"."CheckoutRecovery" SET "manualApprovalQueuedAt" = CURRENT_TIMESTAMP
      WHERE id = ${recovery.recoveryId} AND "shopId" = ${recovery.shopId}
        AND "manualApprovalGrantedAt" IS NOT NULL AND "manualApprovalQueuedAt" IS NULL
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
