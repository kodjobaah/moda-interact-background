import type { PrismaClient } from "@prisma/client";
import type { ScheduledFollowUpRetryReconciliationService } from "../follow-up-reconciliation.js";

export type Db = Pick<
  PrismaClient,
  | "$transaction"
  | "$queryRawUnsafe"
  | "checkoutRecovery"
  | "recoveryOutreachRetryIntent"
  | "conversationAllowanceBlock"
  | "conversationMessage"
  | "merchantSupportMessage"
  | "$queryRaw"
  | "platformBillingPolicy"
>;
export type Result = Awaited<
  ReturnType<ScheduledFollowUpRetryReconciliationService["reconcile"]>
>;

export const held = (reason: string) => ({ kind: "held", reason }) as const;
