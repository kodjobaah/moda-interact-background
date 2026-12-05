import { DELIVERY_CONTINUITY_BOUNDS } from "../platform-configuration/delivery-continuity-policy.js";
import { isPreparedScheduledFollowUpRepairable } from "../recovery-allowance/prepared-scheduled-follow-up.js";
import type { PrismaClient } from "@prisma/client";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import prisma from "../../lib/db.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { readRecipientRetryWindow } from "../recovery-delivery-retry/recipient-window.js";
import { initialOutreachDiagnostic } from "../recovery-delivery-retry/error-diagnostic.js";
import { isCheckoutRecoveryWithinLifetime } from "../recovery-lifetime/checkout-recovery-lifetime.js";
import { recoveryStoredConsentService } from "../recovery-conversation/recovery-stored-consent.service.js";
import { shopExecutionEligibilityService } from "../shop-execution-eligibility.service.js";
import { recoveryOutreachFollowUpService } from "../recovery-outreach-follow-up.service.js";
import { recoveryRecipientSuppressionAdmissionService } from "./recovery-recipient-suppression-admission.service.js";

type Candidate = {
  id: string;
  recoveryId: string;
  shopId: string;
  recipient: string;
  followUpDueAt: Date;
  lastExternalActivityAt: Date;
  conversationId: string;
  controlRevision: number;
  preparedAttemptId: string | null;
};
type RepairDatabase = Pick<
  PrismaClient,
  "$queryRaw" | "$queryRawUnsafe" | "$transaction"
>;
const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

/** Redis repair is only a wake-up, never a provider permit. Restrict discovery
 * to the original initial/sequence-two chain. Prepared candidates require
 * the exact read-only pre-permit proof before a queue repair. Retry chains
 * retain their separate owners. The worker repeats all mutable eligibility. */
export class ScheduledFollowUpJobRepair {
  private afterId: string | null = null;

  constructor(
    private readonly db: RepairDatabase = prisma,
    private readonly queue: Pick<
      typeof recoveryOutreachFollowUpService,
      "repairScheduled"
    > = recoveryOutreachFollowUpService,
    private readonly consent: Pick<
      typeof recoveryStoredConsentService,
      "preflight"
    > = recoveryStoredConsentService,
    private readonly execution: Pick<
      typeof shopExecutionEligibilityService,
      "isShopExecutionActive"
    > = shopExecutionEligibilityService,
    private readonly suppression: Pick<
      typeof recoveryRecipientSuppressionAdmissionService,
      "evaluate"
    > = recoveryRecipientSuppressionAdmissionService,
    private readonly log: Pick<StructuredLogger, "error"> = logger,
    private readonly recipientWindow = readRecipientRetryWindow,
    private readonly preparedProof = isPreparedScheduledFollowUpRepairable,
  ) {}

  async runPage(input: {
    limit: number;
    checkoutRecoveryLifetimeDays: number;
    now?: Date;
  }) {
    const now = input.now ?? new Date();
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit >
        DELIVERY_CONTINUITY_BOUNDS.scheduledFollowUpRepairBatchSize[1] ||
      !Number.isFinite(now.getTime()) ||
      !Number.isSafeInteger(input.checkoutRecoveryLifetimeDays) ||
      input.checkoutRecoveryLifetimeDays < 0
    )
      throw new RangeError("Invalid scheduled follow-up repair page");

    const candidates = await this.db.$queryRaw<Candidate[]>`
      SELECT initial.id, recovery.id AS "recoveryId", recovery."shopId",
        initial.recipient, initial."followUpDueAt", recovery."lastExternalActivityAt",
        conversation.id AS "conversationId", conversation."controlRevision",
        CASE WHEN followup_usage.id IS NOT NULL THEN followup.id ELSE NULL END AS "preparedAttemptId"
      FROM commerce."RecoveryOutreachAttempt" initial
      JOIN commerce."CheckoutRecovery" recovery ON recovery.id=initial."checkoutRecoveryId"
      JOIN commerce."Shop" shop ON shop.id=recovery."shopId"
      JOIN whatsapp."Conversation" conversation ON conversation."checkoutRecoveryId"=recovery.id
      JOIN whatsapp."ConversationMessage" message ON message.id=initial."outboundMessageId"
      LEFT JOIN commerce."RecoveryOutreachAttempt" followup ON followup."checkoutRecoveryId"=recovery.id AND followup.sequence=2
      LEFT JOIN billing."UsageEvent" followup_usage ON followup_usage."idempotencyKey"='recovery-outreach:'||followup.id
      WHERE (${this.afterId}::text IS NULL OR initial.id > ${this.afterId})
        AND initial.sequence=1 AND initial.trigger='INITIAL'
        AND initial.status IN ('WAITING_FOR_RESPONSE','NO_RESPONSE')
        AND initial."sentAt" IS NOT NULL AND initial."sentAt"<=${now}
        AND initial."followUpDueAt"<=${now} AND initial."followUpDueAt">initial."sentAt"
        AND initial."customerRespondedAt" IS NULL AND initial."closedAt" IS NULL
        AND message."conversationId"=conversation.id AND message.direction='OUTBOUND'
        AND message.status IN ('SENT','DELIVERED','READ') AND message."failedAt" IS NULL
        AND message."providerMessageId" IS NOT NULL AND message."sentAt"=initial."sentAt"
        AND recovery.status='MESSAGE_SENT' AND recovery."customerId" IS NOT NULL
        AND recovery."completedAt" IS NULL AND recovery."expiredAt" IS NULL
        AND shop.status='ACTIVE' AND conversation.type='RECOVERY' AND conversation."controlMode"='AI'
        AND (conversation."shopId" IS NULL OR conversation."shopId"=recovery."shopId")
        AND (conversation."lastInboundAt" IS NULL OR conversation."lastInboundAt"<initial."sentAt")
        AND NOT EXISTS (SELECT 1 FROM whatsapp."ConversationMessage" inbound
          WHERE inbound."conversationId"=conversation.id AND inbound.direction='INBOUND'
            AND inbound."createdAt">=initial."sentAt")
        AND NOT EXISTS (SELECT 1 FROM commerce."CheckoutRecovery" newer
          WHERE newer."shopId"=recovery."shopId" AND newer."checkoutToken"=recovery."checkoutToken"
            AND newer.generation>recovery.generation)
        AND NOT EXISTS (SELECT 1 FROM commerce."RecoveryOutreachAttempt" retry
          WHERE retry."checkoutRecoveryId"=recovery.id AND retry.sequence>=3)
        AND (followup.id IS NULL OR (
          followup.status='PENDING' AND followup.trigger='NO_RESPONSE_FOLLOW_UP'
          AND followup.recipient=initial.recipient
          AND ((followup."initiatedBy" IS NULL AND followup."initiationKey" IS NULL AND followup."claimedAt" IS NULL)
            OR (followup."initiatedBy"='AUTOMATION' AND followup."initiationKey"='scheduled-no-response:'||recovery.id
              AND followup."claimedAt" IS NOT NULL))
          AND followup."outboundMessageId" IS NULL AND followup."sentAt" IS NULL
          AND followup."customerRespondedAt" IS NULL AND followup."closedAt" IS NULL
          AND followup."failureCode" IS NULL AND followup."followUpDueAt" IS NULL
          AND NOT EXISTS (SELECT 1 FROM commerce."RecoveryOutreachRetryIntent" intent
            WHERE intent."failedAttemptId"=followup.id)
          AND NOT EXISTS (SELECT 1 FROM whatsapp."MerchantConversationSendCommand" command
            WHERE command."recoveryOutreachAttemptId"=followup.id)
        ))
        AND NOT EXISTS (SELECT 1 FROM billing."ConversationAllowanceBlock" block
          WHERE block."conversationId"=conversation.id AND block."fundingKind"='FOLLOW_UP'
            AND (block.state<>'PENDING' OR block."repairDeadlineAt" IS NULL
              OR block."repairDeadlineAt"<=${now} OR block."repairLeaseUntil">${now}))
        AND (
          (followup_usage.id IS NULL AND NOT EXISTS (SELECT 1 FROM whatsapp."ConversationMessage" outbound
            JOIN billing."ConversationAllowanceBlock" block ON block.id=outbound."allowanceBlockId"
            WHERE outbound."conversationId"=conversation.id AND outbound.direction='OUTBOUND'
              AND block."fundingKind"='FOLLOW_UP'))
          OR (initial.status='NO_RESPONSE' AND followup."initiatedBy"='AUTOMATION'
            AND followup_usage."shopId"=recovery."shopId"
            AND followup_usage.metric='OUTBOUND_AUTOMATED_MESSAGE'
            AND followup_usage."sourceType"='OUTBOUND_AUTOMATED_MESSAGE'
            AND EXISTS (SELECT 1 FROM whatsapp."ConversationMessage" prepared
              JOIN billing."ConversationAllowanceBlock" block ON block.id=prepared."allowanceBlockId"
              WHERE prepared.id=followup_usage."sourceId" AND prepared."conversationId"=conversation.id
                AND prepared.direction='OUTBOUND' AND prepared."senderType"='AUTOMATION'
                AND prepared.status='PENDING' AND prepared."providerDispatchKey" IS NULL
                AND prepared."providerDispatchAdmittedAt" IS NULL AND prepared."providerMessageId" IS NULL
                AND block."conversationId"=conversation.id AND block."fundingKind"='FOLLOW_UP'
                AND block.state='PENDING' AND block."creditReservationId" IS NOT NULL))
        )
      ORDER BY initial.id ASC LIMIT ${input.limit}
    `;
    const counts = {
      scanned: candidates.length,
      scheduled: 0,
      retried: 0,
      retained: 0,
      skipped: 0,
      errors: 0,
    };
    for (const candidate of candidates) {
      // Advance even on per-candidate failure so a single blocked obligation
      // cannot starve the rest of the page. Revisit from the start next cycle.
      this.afterId = candidate.id;
      try {
        if (
          !isCheckoutRecoveryWithinLifetime({
            lastExternalActivityAt: candidate.lastExternalActivityAt,
            now,
            checkoutRecoveryLifetimeDays: input.checkoutRecoveryLifetimeDays,
          }) ||
          !(await this.execution.isShopExecutionActive(
            candidate.shopId,
            "recovery",
          )) ||
          (
            await this.consent.preflight({
              shopId: candidate.shopId,
              recoveryId: candidate.recoveryId,
              recipient: candidate.recipient,
            })
          ).kind !== "allowed" ||
          (
            await this.suppression.evaluate(
              candidate.shopId,
              candidate.recipient,
              now,
            )
          ).kind !== "allowed" ||
          (
            await this.recipientWindow(this.db, {
              intentId: null,
              recipient: candidate.recipient,
              now,
            })
          ).kind !== "ready"
        ) {
          counts.skipped++;
          continue;
        }
        if (
          candidate.preparedAttemptId &&
          !(await this.preparedProof(
            {
              shopId: candidate.shopId,
              recoveryId: candidate.recoveryId,
              conversationId: candidate.conversationId,
              attemptId: candidate.preparedAttemptId,
              recipient: candidate.recipient,
              expectedControlRevision: candidate.controlRevision,
            },
            this.db,
            now,
          ))
        ) {
          counts.skipped++;
          continue;
        }
        const result = await this.queue.repairScheduled(
          { checkoutRecoveryId: candidate.recoveryId, sequence: 2 },
          candidate.followUpDueAt,
        );
        counts[result]++;
      } catch (error) {
        counts.errors++;
        this.log.error("recovery.follow_up.job_repair_failed", {
          recoveryId: candidate.recoveryId,
          outreachAttemptId: candidate.id,
          sourceError: initialOutreachDiagnostic(error),
        });
      }
    }
    if (candidates.length < input.limit) this.afterId = null;
    return counts;
  }
}
