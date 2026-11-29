import { Prisma, type PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import {
  decideRecoveryOutreachRetry,
  reclassifiableRecoveryRetryCodes,
} from "../../domain/recovery-outreach-retry-policy.js";
import { readRetryFundingLineage } from "./funding-lineage.js";
import { initialOutreachDiagnostic } from "./error-diagnostic.js";

type Database = Pick<
  PrismaClient,
  "$transaction" | "recoveryOutreachRetryIntent"
>;

/** Reclassification only. Never claim, reserve credit, clear consent, create
 * an outreach or call Meta. Keyset pages prevent old unresolved rows from
 * starving later reviews. Unknown/codeless failures remain fail-closed.
 */
export class RecoveryRetryReviewReconsiderationService {
  constructor(
    private readonly db: Database,
    private readonly log: StructuredLogger,
  ) {}

  async runPage(input: { limit: number; afterId?: string }) {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 250
    )
      throw new RangeError("Invalid recovery retry review page size");
    const rows = await this.db.recoveryOutreachRetryIntent.findMany({
      where: {
        policy: "REVIEW_REQUIRED",
        cancelledAt: null,
        notBeforeAt: null,
        providerFailureCode: { in: reclassifiableRecoveryRetryCodes },
        ...(input.afterId ? { id: { gt: input.afterId } } : {}),
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: input.limit,
    });
    let changed = 0;
    let errors = 0;
    for (const { id } of rows) {
      try {
        const policy = await this.reconsider(id);
        if (policy) {
          changed++;
          this.log.info("recovery.delivery_retry.review_reclassified", {
            retryIntentId: id,
            policy,
          });
        }
      } catch (error) {
        errors++;
        this.log.error(
          "recovery.delivery_retry.review_reconsideration_failed",
          {
            retryIntentId: id,
            sourceError: initialOutreachDiagnostic(error),
          },
        );
      }
    }
    return {
      changed,
      errors,
      next: rows.length === input.limit ? rows.at(-1)!.id : null,
    };
  }

  async reconsider(intentId: string) {
    return this.db.$transaction(
      async (tx) => {
        const intent = await tx.recoveryOutreachRetryIntent.findUnique({
          where: { id: intentId },
          include: {
            failedAttempt: true,
            failedMessage: true,
          },
        });
        if (
          !intent ||
          intent.policy !== "REVIEW_REQUIRED" ||
          intent.cancelledAt ||
          intent.notBeforeAt ||
          !intent.providerFailureCode ||
          !reclassifiableRecoveryRetryCodes.includes(intent.providerFailureCode)
        )
          return null;
        const attempt = intent.failedAttempt;
        const message = intent.failedMessage;
        // A code enrichment or late positive receipt cannot be turned into a
        // fresh retry by review. The existing final permit rechecks this too.
        if (
          attempt.status !== "FAILED" ||
          attempt.initiatedBy === "HUMAN" ||
          attempt.customerRespondedAt ||
          attempt.outboundMessageId !== message.id ||
          message.status !== "FAILED" ||
          message.direction !== "OUTBOUND" ||
          message.senderType !== "AUTOMATION" ||
          !message.providerMessageId ||
          !message.failedAt ||
          message.deliveredAt ||
          message.readAt ||
          message.providerFailureCode !== intent.providerFailureCode
        )
          return null;
        let ordinal = 1;
        if (attempt.sequence >= 3) {
          const links = await readRetryFundingLineage(tx, {
            recoveryId: attempt.checkoutRecoveryId,
            conversationId: message.conversationId,
            attemptId: attempt.id,
          });
          ordinal = links.length + 1;
        } else if (!(
          (attempt.sequence === 1 && attempt.trigger === "INITIAL") ||
          (attempt.sequence === 2 &&
            attempt.trigger === "NO_RESPONSE_FOLLOW_UP" &&
            attempt.initiatedBy === "AUTOMATION")
        ))
          return null;
        const config = await tx.backgroundRuntimeConfig.findUnique({
          where: { id: "default" },
          select: {
            recoveryDeliveryTemporaryRetryDelayMinutes: true,
            recoveryDeliveryRateLimitRetryDelayMinutes: true,
            recoveryDeliveryMarketingRetryDelayMinutes: true,
            recoveryDeliveryMaxRetries: true,
          },
        });
        const decision = decideRecoveryOutreachRetry(
          intent.providerFailureCode,
          message.failedAt,
          config,
          ordinal,
        );
        if (decision.policy === "REVIEW_REQUIRED") return null;
        const result = await tx.recoveryOutreachRetryIntent.updateMany({
          where: {
            id: intent.id,
            policy: "REVIEW_REQUIRED",
            cancelledAt: null,
            notBeforeAt: null,
            providerFailureCode: intent.providerFailureCode,
            updatedAt: intent.updatedAt,
          },
          data: decision,
        });
        return result.count === 1 ? decision.policy : null;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
}
