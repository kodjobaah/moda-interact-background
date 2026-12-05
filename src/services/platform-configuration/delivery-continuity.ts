import { InitialPreparationDeferred } from "../../domain/initial-preparation-deferral.js";
import {
  isScheduledFollowUpDeferralReason,
  scheduledFollowUpDeferral,
  type FollowUpDeferral,
} from "../../domain/recovery-outreach-follow-up.js";
import { readDeliveryContinuityPolicy } from "./consumers.js";

/** Capture current policy only when a known preparation refusal needs a retry. */
export async function configuredInitialPreparationDeferral(reason: string) {
  const policy = await readDeliveryContinuityPolicy();
  return new InitialPreparationDeferred(
    reason,
    policy.initialPreparationRetryDelayMs,
  );
}

/** A configuration read never broadens the existing eligible refusal set. */
export async function configuredScheduledFollowUpDeferral(
  stage: FollowUpDeferral["stage"],
  reason: string,
): Promise<FollowUpDeferral | null> {
  if (!isScheduledFollowUpDeferralReason(stage, reason)) return null;
  const policy = await readDeliveryContinuityPolicy();
  return scheduledFollowUpDeferral(
    stage,
    reason,
    policy.scheduledFollowUpRetryDelayMs,
  );
}
