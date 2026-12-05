import { Queue } from "bullmq";
import {
  RECOVERY_OUTREACH_FOLLOW_UP_JOB,
  RECOVERY_OUTREACH_FOLLOW_UP_QUEUE,
  createRecoveryOutreachFollowUpJobId,
  type RecoveryOutreachFollowUpJob,
} from "../domain/recovery-outreach-follow-up.js";
import { connectionRedis } from "../lib/redis.js";

let queue: Queue<RecoveryOutreachFollowUpJob> | null = null;

function getQueue() {
  queue ??= new Queue(RECOVERY_OUTREACH_FOLLOW_UP_QUEUE, {
    connection: connectionRedis,
  });
  return queue;
}

export const recoveryOutreachFollowUpService = {
  async schedule(
    input: RecoveryOutreachFollowUpJob,
    dueAt: Date,
  ): Promise<string> {
    const jobId = createRecoveryOutreachFollowUpJobId(input, dueAt);
    await getQueue().add(RECOVERY_OUTREACH_FOLLOW_UP_JOB, input, {
      jobId,
      delay: Math.max(0, dueAt.getTime() - Date.now()) + 1_000,
      removeOnComplete: 100,
      removeOnFail: 100,
    });
    return jobId;
  },
  /** Only called after durable pre-message eligibility discovery. Retain live
   * jobs, never re-open a completed job or change its persisted payload. */
  async repairScheduled(
    input: RecoveryOutreachFollowUpJob,
    dueAt: Date,
  ): Promise<"scheduled" | "retried" | "retained"> {
    const jobId = createRecoveryOutreachFollowUpJobId(input, dueAt);
    const previous = await getQueue().getJob(jobId);
    if (!previous) {
      await this.schedule(input, dueAt);
      return "scheduled";
    }
    if (
      previous.name !== RECOVERY_OUTREACH_FOLLOW_UP_JOB ||
      previous.data.checkoutRecoveryId !== input.checkoutRecoveryId ||
      previous.data.sequence !== input.sequence
    )
      throw new Error("Scheduled follow-up job identity mismatch");
    if ((await previous.getState()) !== "failed") return "retained";
    try {
      await previous.retry("failed", {
        resetAttemptsMade: true,
        resetAttemptsStarted: true,
      });
      return "retried";
    } catch (error) {
      // Another scheduler or operator may already have redriven this job.
      let stateAfterRetry: string;
      try {
        stateAfterRetry = await previous.getState();
      } catch {
        throw error;
      }
      if (stateAfterRetry !== "failed") return "retained";
      throw error;
    }
  },
  async close(): Promise<void> {
    await queue?.close();
    queue = null;
  },
};
