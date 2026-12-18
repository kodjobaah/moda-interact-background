import type { PrismaClient } from "@prisma/client";
import type { EffectiveBillingPolicy } from "../effective-billing-policy.service.js";
import { hasInitialOutreachAdmission } from "../initial-outreach-gate.service.js";
import { hasInitialRecoveryApproval } from "../manual-recovery-approval.service.js";

const featureKey = "checkout_recovery";

export async function recoveryFundingFeatureEnabled(
  policy: EffectiveBillingPolicy,
  scope: { shopId: string; recoveryId: string; outreachAttemptId?: string },
  original: boolean,
  db?: Pick<PrismaClient, "$queryRaw">,
): Promise<boolean> {
  // An admitted original attempt uses the saved decision while the plan
  // continues to offer checkout recovery. Other flows use the current policy.
  if (original && policy.checkoutRecoveryOffered && scope.outreachAttemptId) {
    if (
      await hasInitialOutreachAdmission(
        {
          shopId: scope.shopId,
          recoveryId: scope.recoveryId,
          outreachAttemptId: scope.outreachAttemptId,
        },
        db,
      )
    )
      return true;
  }
  if (policy.features.has(featureKey)) return true;
  return Boolean(
    original &&
    policy.checkoutRecoveryOffered &&
    (db
      ? await hasInitialRecoveryApproval(scope, db)
      : await hasInitialRecoveryApproval(scope)),
  );
}
