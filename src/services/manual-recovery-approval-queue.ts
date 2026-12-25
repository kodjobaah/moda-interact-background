import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { Queue } from "bullmq";
import { PENDING_RECOVERY_CANDIDATE_QUEUE } from "../domain/pending-recovery-candidate.js";
import { connectionRedis } from "../lib/redis.js";
import prisma from "../lib/db.js";
import {
  WOO_INITIAL_DISPATCH_JOB,
  wooInitialDispatchJobId,
  type WooInitialDispatchJob,
} from "./woocommerce-recovery/woo-initial-dispatch.queue.js";

export const MANUAL_RECOVERY_APPROVED_JOB = "manual-recovery-approved-v1";
export type ManualRecoveryApprovedJob = {
  shopId: string;
  recoveryId: string;
  approvedAtMs?: number;
};

type ApprovalQueueJob = ManualRecoveryApprovedJob | WooInitialDispatchJob;
type PublishedApproval = ManualRecoveryApprovedJob & {
  approvedAt: Date;
  platform: "SHOPIFY" | "WOOCOMMERCE";
  attemptId: string | null;
};

let queue: Queue<ApprovalQueueJob> | undefined;

function approvalQueue() {
  return (queue ??= new Queue(PENDING_RECOVERY_CANDIDATE_QUEUE, {
    connection: connectionRedis,
  }));
}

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
  for (const { recoveryId, shopId, approvedAt } of pending) {
    const approvedAtMs = approvedAt.getTime();
    await approvalQueue().add(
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

const reopenableApproval = Prisma.sql`
  r.status = 'DETECTED' AND s.status = 'ACTIVE'
  AND r."manualApprovalRequestedAt" <= r."manualApprovalGrantedAt"
  AND r."manualApprovalQueuedAt" IS NOT NULL
  AND r."messageSentAt" IS NULL AND r."completedAt" IS NULL AND r."expiredAt" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM commerce."CheckoutRecovery" newer
    WHERE newer."shopId" = r."shopId" AND newer."checkoutToken" = r."checkoutToken"
      AND newer.generation > r.generation
  )
  AND NOT EXISTS (
    SELECT 1 FROM commerce."RecoveryOutreachAttempt" a
    WHERE a."checkoutRecoveryId" = r.id
      AND (a.sequence <> 1 OR a.trigger <> 'INITIAL' OR a.status <> 'PENDING'
        OR a."sentAt" IS NOT NULL OR a."outboundMessageId" IS NOT NULL)
  )
  AND NOT EXISTS (
    SELECT 1 FROM whatsapp."Conversation" c
    JOIN whatsapp."ConversationMessage" m ON m."conversationId" = c.id
    WHERE c."checkoutRecoveryId" = r.id AND m.direction = 'OUTBOUND'
  )
  AND NOT EXISTS (
    SELECT 1 FROM billing."AdminRecoveryRepair" repair
    WHERE repair."recoveryId" = r.id AND repair."shopId" = r."shopId"
  )
`;

async function failedApprovalJob(approval: PublishedApproval) {
  const { recoveryId, shopId, approvedAt, platform, attemptId } = approval;
  const approvedAtMs = approvedAt.getTime();
  if (platform === "WOOCOMMERCE" && attemptId) {
    // Versioned jobs bind the failure to the approval without comparing the
    // worker's clock with PostgreSQL. Keep the old check for queued legacy jobs.
    for (const version of [approvedAtMs, undefined]) {
      const jobId = wooInitialDispatchJobId({
        source: "woocommerce",
        recoveryId,
        attemptId,
        ...(version === undefined ? {} : { approvedAtMs: version }),
      });
      const dispatch = await approvalQueue().getJob(jobId);
      if (!dispatch) continue;

      const data = dispatch.data as WooInitialDispatchJob;
      if (
        dispatch.name !== WOO_INITIAL_DISPATCH_JOB ||
        data.source !== "woocommerce" ||
        data.recoveryId !== recoveryId ||
        data.attemptId !== attemptId ||
        data.approvedAtMs !== version
      ) {
        return null;
      }
      return (version !== undefined || (dispatch.finishedOn ?? 0) >= approvedAtMs) &&
        (await dispatch.getState()) === "failed"
        ? jobId
        : null;
    }
  }

  const jobId = manualRecoveryApprovedJobId(recoveryId, approvedAtMs);
  const job = await approvalQueue().getJob(jobId);
  if (!job || job.name !== MANUAL_RECOVERY_APPROVED_JOB) return null;
  const data = job.data as ManualRecoveryApprovedJob;
  return data.recoveryId === recoveryId &&
    data.shopId === shopId &&
    data.approvedAtMs === approvedAtMs &&
    (await job.getState()) === "failed"
    ? jobId
    : null;
}

/** Reopen a retained, terminal queue failure only when there is no outbound
 * message to reconcile. The merchant can release the same first attempt again. */
export async function reopenFailedManualApprovals(
  limit: number,
  afterId: string | null = null,
): Promise<string | null> {
  const approvals = await prisma.$queryRaw<PublishedApproval[]>`
    SELECT r.id AS "recoveryId", r."shopId", r."manualApprovalGrantedAt" AS "approvedAt",
      s.platform::text AS platform, a.id AS "attemptId"
    FROM commerce."CheckoutRecovery" r
    JOIN commerce."Shop" s ON s.id = r."shopId"
    LEFT JOIN commerce."RecoveryOutreachAttempt" a
      ON a."checkoutRecoveryId" = r.id AND a.sequence = 1
    WHERE s.platform IN ('SHOPIFY', 'WOOCOMMERCE') AND ${reopenableApproval}
      AND r.id > ${afterId ?? ""}
    ORDER BY r.id LIMIT ${limit}
  `;
  for (const approval of approvals) {
    const jobId = await failedApprovalJob(approval);
    if (!jobId) continue;
    await prisma.$executeRaw`
      WITH reopened AS (
        UPDATE commerce."CheckoutRecovery" r
        SET "manualApprovalGrantedAt" = NULL, "manualApprovalQueuedAt" = NULL
        FROM commerce."Shop" s
        WHERE r.id = ${approval.recoveryId} AND r."shopId" = ${approval.shopId}
          AND s.id = r."shopId" AND r."manualApprovalGrantedAt" = ${approval.approvedAt}
          AND (
            SELECT a.id FROM commerce."RecoveryOutreachAttempt" a
            WHERE a."checkoutRecoveryId" = r.id AND a.sequence = 1
          ) IS NOT DISTINCT FROM ${approval.attemptId}::text
          AND ${reopenableApproval}
        RETURNING r.id
      )
      INSERT INTO commerce."CheckoutRecoveryStatusHistory"
        (id, "checkoutRecoveryId", "fromStatus", "toStatus", reason, source, metadata)
      SELECT ${randomUUID()}, id, 'DETECTED'::commerce."CheckoutRecoveryStatus",
        'DETECTED'::commerce."CheckoutRecoveryStatus",
        'INITIAL_DISPATCH_FAILED', 'manual-recovery-approval',
        ${JSON.stringify({ jobId, approvedAt: approval.approvedAt })}::jsonb
      FROM reopened
    `;
  }
  return approvals.length === limit
    ? (approvals.at(-1)?.recoveryId ?? null)
    : null;
}

export async function closeManualRecoveryApprovalQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}

export function startManualRecoveryApprovalPublisher(
  onError: (error: unknown) => void,
) {
  let pending: Promise<void> | undefined;
  let reopenCursor: string | null = null;
  const publish = () => {
    if (pending) return;
    pending = enqueueApprovedRecoveries(50)
      .then(async () => {
        reopenCursor = await reopenFailedManualApprovals(50, reopenCursor);
      })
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
