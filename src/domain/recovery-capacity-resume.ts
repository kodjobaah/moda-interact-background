import { createHash } from "node:crypto";

export const RECOVERY_CAPACITY_RESUME_QUEUE = "recovery-capacity-resume";
export const RESUME_CAPACITY_BLOCKED_RECOVERIES_JOB =
  "resume-capacity-blocked-recoveries";

export type RecoveryCapacityResumeJob = {
  shopId: string;
  trigger: string;
  recoveryId?: string;
};

export function createRecoveryCapacityResumeJobId(
  input: RecoveryCapacityResumeJob,
): string {
  return `recovery-capacity-resume--${input.shopId}--${input.trigger}`;
}

export function createRecoveryCapacityResumeContinuation(
  input: RecoveryCapacityResumeJob,
  lastRecoveryId: string,
): RecoveryCapacityResumeJob {
  return {
    shopId: input.shopId,
    trigger: `continuation-${lastRecoveryId}`,
  };
}

export function createRecoveryCapacityResumeMaturitySuccessor(input: {
  shopId: string;
  recoveryId: string;
  lastExternalActivityAt: Date;
  currentTrigger: string;
}): RecoveryCapacityResumeJob {
  const source = createHash("sha256")
    .update(input.currentTrigger)
    .digest("hex")
    .slice(0, 12);
  return {
    shopId: input.shopId,
    recoveryId: input.recoveryId,
    trigger: `recipient-suppression-${input.recoveryId}-maturity-${input.lastExternalActivityAt.getTime()}-after-${source}`,
  };
}
/** Successor must not reuse the active BullMQ job identity. */
export function createRecoveryCapacityResumeMarketingSuccessor(input: {
  shopId: string;
  recoveryId: string;
  currentTrigger: string;
  dueAtMs: number;
}): RecoveryCapacityResumeJob {
  const source = createHash("sha256")
    .update(input.currentTrigger)
    .digest("hex")
    .slice(0, 12);
  return {
    shopId: input.shopId,
    recoveryId: input.recoveryId,
    trigger: `recipient-marketing-${input.recoveryId}-${input.dueAtMs}-after-${source}`,
  };
}

/** Reuse the capacity-resume queue for an already-targeted preparation hold. */
export function createRecoveryCapacityResumePreparationSuccessor(input: {
  shopId: string;
  recoveryId: string;
  currentTrigger: string;
  dueAtMs: number;
}): RecoveryCapacityResumeJob {
  const source = createHash("sha256")
    .update(input.currentTrigger)
    .digest("hex")
    .slice(0, 12);
  return {
    shopId: input.shopId,
    recoveryId: input.recoveryId,
    trigger: `initial-preparation-${input.recoveryId}-${input.dueAtMs}-after-${source}`,
  };
}
