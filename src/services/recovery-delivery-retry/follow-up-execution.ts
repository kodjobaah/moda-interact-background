import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import prisma from "../../lib/db.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { retryOutreachAttemptId } from "../../domain/recovery-outreach-identity.js";
import { followUpRetryBlockId } from "../../domain/recovery-follow-up-retry-allowance.js";
import { RecipientRetryLeaseBusyError } from "../pending-recovery-candidate/checkout-order-guard.service.js";
import { ScheduledFollowUpRetryFundingService } from "./follow-up-funding.js";
import { ScheduledFollowUpRetryOpeningService } from "./follow-up-opening.js";
import { ScheduledFollowUpRetryReconciliationService } from "./follow-up-reconciliation.js";
import { initialOutreachDiagnostic } from "./error-diagnostic.js";
import {
  scheduledFollowUpRetryExecutionPorts,
  type Ports,
} from "./follow-up-execution/ports.js";
import {
  listDueScheduledFollowUpRetries,
  readOwner,
  type Cursor,
} from "./follow-up-execution/queries.js";
import { executeLockedFollowUpRetry } from "./follow-up-execution/execute-locked.js";
import { held, type Db, type Result } from "./follow-up-execution/types.js";

export {
  scheduledFollowUpRetryExecutionPorts,
  listDueScheduledFollowUpRetries,
};

const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

/** The checkout lease coordinates with existing order/recovery owners. The
 * durable final permit, not that lease, is the sole authority to call Meta.
 * A lost permit ACK or a network error is never automatically replayed. */
export class ScheduledFollowUpRetryExecutionService {
  private readonly opening: ScheduledFollowUpRetryOpeningService;
  private readonly funding: ScheduledFollowUpRetryFundingService;
  private readonly reconciliation: ScheduledFollowUpRetryReconciliationService;

  constructor(
    private readonly db: Db = prisma,
    private readonly ports: Ports = scheduledFollowUpRetryExecutionPorts(),
    private readonly log: StructuredLogger = logger,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.opening = new ScheduledFollowUpRetryOpeningService(db, clock, log);
    this.funding = new ScheduledFollowUpRetryFundingService(db, clock, log);
    this.reconciliation = new ScheduledFollowUpRetryReconciliationService(
      db,
      clock,
      log,
    );
  }

  async execute(intentId: string): Promise<Result> {
    const attemptId = retryOutreachAttemptId(intentId);
    const blockId = followUpRetryBlockId(attemptId);
    const fields: Record<string, unknown> = {
      retryIntentId: intentId,
      outreachAttemptId: attemptId,
      allowanceBlockId: blockId,
    };
    let stage = "load_owner";
    try {
      const intent = await this.db.recoveryOutreachRetryIntent.findUnique({
        where: { id: intentId },
        select: {
          failedAttempt: {
            select: {
              checkoutRecoveryId: true,
              trigger: true,
              initiatedBy: true,
              recipient: true,
            },
          },
        },
      });
      if (
        !intent ||
        intent.failedAttempt.trigger !== "NO_RESPONSE_FOLLOW_UP" ||
        intent.failedAttempt.initiatedBy !== "AUTOMATION"
      )
        return held("intent-not-scheduled-follow-up");
      const initial = await readOwner(
        this.db,
        intent.failedAttempt.checkoutRecoveryId,
      );
      if (!initial?.conversation) return held("owner-missing");
      const recipient = intent.failedAttempt.recipient;
      const scope = {
        shopId: initial.shopId,
        recoveryId: initial.id,
        conversationId: initial.conversation.id,
        intentId,
      };
      Object.assign(fields, {
        shopId: scope.shopId,
        checkoutRecoveryId: scope.recoveryId,
        conversationId: scope.conversationId,
        platform: initial.shop.platform,
      });
      stage = "recipient_and_checkout_lease";
      const result = await this.ports.lease.withRecipientRetryLock(
        recipient,
        () =>
          this.ports.lease.withCheckoutLock(
            initial.shopId,
            initial.checkoutToken,
            () =>
              executeLockedFollowUpRetry({
                db: this.db,
                ports: this.ports,
                log: this.log,
                clock: () => this.clock(),
                opening: this.opening,
                funding: this.funding,
                reconciliation: this.reconciliation,
                scope,
                initial,
                recipient,
                attemptId,
                blockId,
                fields,
                setStage: (nextStage) => {
                  stage = nextStage;
                },
              }),
          ),
      );
      this.log.debug("recovery.delivery_retry.follow_up_execution_result", {
        ...fields,
        outcome: result.kind,
        ...("reason" in result ? { reason: result.reason } : {}),
      });
      return result;
    } catch (error) {
      if (error instanceof RecipientRetryLeaseBusyError) {
        this.log.debug("recovery.delivery_retry.recipient_preflight_held", {
          ...fields,
          reason: "recipient-retry-busy",
        });
        return held("recipient-retry-busy");
      }
      this.log.error("recovery.delivery_retry.follow_up_execution_failed", {
        ...fields,
        stage,
        sourceError: initialOutreachDiagnostic(error),
      });
      throw error;
    }
  }

  async runDuePage(input: { limit: number; after?: Cursor }) {
    const candidates = await listDueScheduledFollowUpRetries(this.db, {
      ...input,
      now: this.clock(),
    });
    const outcomes: Array<{
      intentId: string;
      kind: Result["kind"] | "error";
    }> = [];
    for (const candidate of candidates) {
      try {
        outcomes.push({
          intentId: candidate.id,
          kind: (await this.execute(candidate.id)).kind,
        });
      } catch (error) {
        this.log.error("recovery.delivery_retry.follow_up_sweep_item_failed", {
          retryIntentId: candidate.id,
          sourceError: initialOutreachDiagnostic(error),
        });
        outcomes.push({ intentId: candidate.id, kind: "error" });
      }
    }
    const last = candidates.at(-1);
    return {
      outcomes,
      next:
        candidates.length === input.limit && last?.notBeforeAt
          ? { id: last.id, notBeforeAt: last.notBeforeAt }
          : null,
    };
  }
}
