import { wasManuallyApproved } from "../manual-recovery-approval.service.js";
import { effectiveInitialForFollowUp } from "../recovery-delivery-retry/effective-initial.js";
import { isInitialRetryId } from "../../domain/recovery-outreach-identity.js";
import prisma from "../../lib/db.js";
import type { PrismaClient } from "@prisma/client";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { recoveryOutreachAttemptService } from "../recovery-outreach-attempt.service.js";
import { recoveryOutreachFollowUpService } from "../recovery-outreach-follow-up.service.js";
import { recoveryInitialOutreachSupportNoticeService } from "./recovery-initial-outreach-support-notice.service.js";
import type { ConfirmedInitialOutreachFinalizer } from "./recovery-initial-outreach-support-notice.contracts.js";
import {
  recoveryBillingService,
  type ConfirmedInitialOutreachSettlement,
  type RecoveryBillingService,
} from "../recovery-billing.service.js";
import { initialOutreachDiagnostic } from "../outbound-whatsapp-admission/outbound-provider-failure.service.js";

type FinalizationLogger = Pick<StructuredLogger, "error">;
type FinalizationDatabase = Pick<
  PrismaClient,
  "checkoutRecovery" | "recoveryOutreachAttempt" | "$queryRaw"
>;
type FinalizationStage =
  "billing" | "support_notice" | "recovery_status" | "follow_up";

const defaultFinalizationLogger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

type ConfirmedMessage = {
  id: string;
  conversationId: string;
  status: string;
  sentAt: Date;
};

/** Use the confirmed provider send time, never the time a replay executes. */
export function initialFollowUpDeadline(
  attempt: {
    outboundMessageId?: string | null;
    sentAt?: Date | null;
    followUpDueAt?: Date | null;
  },
  message: { id: string; sentAt: Date },
  policy?: { followUpEnabled: boolean; followUpDelayMinutes: number | null },
): Date | null {
  if (
    attempt.outboundMessageId === message.id &&
    attempt.sentAt?.getTime() === message.sentAt.getTime()
  )
    return attempt.followUpDueAt ?? null;
  return policy?.followUpEnabled && policy.followUpDelayMinutes
    ? new Date(message.sentAt.getTime() + policy.followUpDelayMinutes * 60_000)
    : null;
}

export class RecoveryOutreachFinalizationService {
  constructor(
    private readonly billingService: RecoveryBillingService = recoveryBillingService,
    private readonly initialOutreachFinalizer: ConfirmedInitialOutreachFinalizer = recoveryInitialOutreachSupportNoticeService,
    private readonly logger: FinalizationLogger = defaultFinalizationLogger,
    private readonly database: FinalizationDatabase = prisma,
  ) {}

  requireConfirmedMessage(
    message: {
      id: string;
      conversationId: string;
      status: string;
      sentAt: Date | null;
    } | null,
    conversationId: string,
    attemptId: string,
  ): asserts message is ConfirmedMessage {
    if (
      !message ||
      !["SENT", "DELIVERED", "READ"].includes(message.status) ||
      !message.sentAt ||
      message.conversationId !== conversationId
    ) {
      throw new Error(
        `Recovery outreach has no confirmed durable message for attempt ${attemptId}`,
      );
    }
  }

  async finalizeConfirmedInitialOutreach(input: {
    recovery: { id: string; shopId: string; status: string };
    attempt: {
      id: string;
      sequence: number;
      status: string;
      sentAt: Date | null;
      outboundMessageId: string | null;
      followUpDueAt: Date | null;
    };
    message: ConfirmedMessage;
    policy?: { followUpEnabled: boolean; followUpDelayMinutes: number | null };
  }): Promise<
    | { kind: "finalized"; outboundMessageId: string; sentAt: Date }
    | {
        kind: "held";
        reason: Extract<
          ConfirmedInitialOutreachSettlement,
          { kind: "held" }
        >["reason"];
      }
  > {
    let stage: FinalizationStage = "billing";
    try {
      const retry = isInitialRetryId(input.attempt.id);
      if (retry ? input.attempt.sequence < 3 : input.attempt.sequence !== 1)
        return { kind: "held", reason: "lineage-conflict" };
      const settlement =
        await this.billingService.settleConfirmedInitialOutreach({
          shopId: input.recovery.shopId,
          recoveryId: input.recovery.id,
          outreachAttemptId: input.attempt.id,
          outboundMessageId: input.message.id,
        });
      if (settlement.kind === "held") return settlement;
      if (
        settlement.outboundMessageId !== input.message.id ||
        settlement.sentAt.getTime() !== input.message.sentAt.getTime()
      ) {
        return { kind: "held", reason: "lineage-conflict" };
      }

      const manuallyApproved = await wasManuallyApproved(
        input.recovery.id,
        input.recovery.shopId,
        this.database,
      );
      const followUpDueAt = manuallyApproved
        ? null
        : initialFollowUpDeadline(input.attempt, input.message, input.policy);

      stage = "support_notice";
      await this.initialOutreachFinalizer.finalizeConfirmedInitial({
        shopId: input.recovery.shopId,
        checkoutRecoveryId: input.recovery.id,
        outreachAttemptId: input.attempt.id,
        outboundMessageId: input.message.id,
        sentAt: input.message.sentAt,
        followUpDueAt,
      });

      stage = "recovery_status";
      const transitioned = await this.database.checkoutRecovery.updateMany({
        where: {
          id: input.recovery.id,
          shopId: input.recovery.shopId,
          status: "DETECTED",
        },
        data: {
          status: "MESSAGE_SENT",
          messageSentAt: input.message.sentAt,
          admissionBlockedAt: null,
          admissionBlockReason: null,
        },
      });
      if (transitioned.count !== 1) {
        const current = await this.database.checkoutRecovery.findUnique({
          where: { id: input.recovery.id },
          select: { shopId: true, status: true },
        });
        if (
          current?.shopId !== input.recovery.shopId ||
          ![
            "MESSAGE_SENT",
            "ENGAGED",
            "COMPLETED",
            "CANCELLED",
            "EXPIRED",
          ].includes(current.status)
        ) {
          throw new Error(
            `Recovery status changed during confirmed initial finalization for ${input.recovery.id}`,
          );
        }
      }

      stage = "follow_up";
      if (retry)
        await this.ensureScheduledInitialFollowUp(
          input.recovery.id,
          input.message.conversationId,
        );
      else await this.ensureScheduledInitialFollowUp(input.recovery.id);
      return {
        kind: "finalized",
        outboundMessageId: input.message.id,
        sentAt: input.message.sentAt,
      };
    } catch (error) {
      this.logConfirmedFinalizationFailure(input, stage, error);
      throw error;
    }
  }

  async finalizeConfirmedOutreach(input: {
    recovery: { id: string; shopId: string; status: string };
    attempt: {
      id: string;
      sequence: number;
      status: string;
      followUpDueAt?: Date | null;
      sentAt?: Date | null;
      outboundMessageId?: string | null;
    };
    admission: Parameters<
      RecoveryBillingService["commitSuccessfulInitiation"]
    >[0]["admission"];
    message: ConfirmedMessage;
    policy?: { followUpEnabled: boolean; followUpDelayMinutes: number | null };
  }) {
    const initial =
      input.attempt.sequence === 1 ||
      (input.attempt.sequence >= 3 && isInitialRetryId(input.attempt.id));
    const followUpDueAt = initial
      ? initialFollowUpDeadline(input.attempt, input.message, input.policy)
      : null;

    if (initial) {
      const result = await this.finalizeConfirmedInitialOutreach({
        recovery: input.recovery,
        attempt: {
          id: input.attempt.id,
          sequence: input.attempt.sequence,
          status: input.attempt.status,
          sentAt: input.attempt.sentAt ?? null,
          outboundMessageId: input.attempt.outboundMessageId ?? null,
          followUpDueAt: input.attempt.followUpDueAt ?? null,
        },
        message: input.message,
        ...(input.policy ? { policy: input.policy } : {}),
      });
      if (result.kind === "held")
        throw new Error(`INITIAL_OUTREACH_FINALIZATION_HELD:${result.reason}`);
      return;
    }

    if (input.attempt.sequence !== 2)
      throw new Error("UNSUPPORTED_OUTREACH_FINALIZATION_SEQUENCE");
    // Preserve the established billing and attempt transition behavior for sequence two.
    await this.billingService.commitSuccessfulInitiation({
      admission: input.admission,
      recoveryId: input.recovery.id,
      occurredAt: input.message.sentAt,
    });

    const transition =
      await recoveryOutreachAttemptService.markWaitingAfterConfirmedSend(
        input.attempt.id,
        {
          sentAt: input.message.sentAt,
          outboundMessageId: input.message.id,
          followUpDueAt,
        },
      );
    if (transition && transition.count === 0) {
      const current = await prisma.recoveryOutreachAttempt.findUnique({
        where: { id: input.attempt.id },
      });
      if (
        !current ||
        current.outboundMessageId !== input.message.id ||
        ["FAILED", "CANCELLED"].includes(current.status)
      ) {
        throw new Error(
          `Recovery outreach finalisation conflict for attempt ${input.attempt.id}`,
        );
      }
    }
  }

  private logFinalizationFailure(
    input: Parameters<
      RecoveryOutreachFinalizationService["finalizeConfirmedOutreach"]
    >[0],
    stage: FinalizationStage,
    error: unknown,
  ): void {
    try {
      this.logger.error(
        "recovery.initial_outreach_support_notice.shopify_finalization_failed",
        {
          shopId: input.recovery.shopId,
          checkoutRecoveryId: input.recovery.id,
          outreachAttemptId: input.attempt.id,
          outboundMessageId: input.message.id,
          stage,
          sourceError: initialOutreachDiagnostic(error),
        },
      );
    } catch {
      // A failing logger sink must not mask the original Shopify finalisation error.
    }
  }

  private logConfirmedFinalizationFailure(
    input: Parameters<
      RecoveryOutreachFinalizationService["finalizeConfirmedInitialOutreach"]
    >[0],
    stage: FinalizationStage,
    error: unknown,
  ): void {
    try {
      this.logger.error(
        "recovery.initial_outreach_support_notice.shopify_finalization_failed",
        {
          shopId: input.recovery.shopId,
          checkoutRecoveryId: input.recovery.id,
          outreachAttemptId: input.attempt.id,
          outboundMessageId: input.message.id,
          stage,
          sourceError: initialOutreachDiagnostic(error),
        },
      );
    } catch {
      // Preserve the finalization exception if the logging sink fails.
    }
  }

  async ensureScheduledInitialFollowUp(
    recoveryId: string,
    conversationId?: string,
  ) {
    const recovery = await this.database.checkoutRecovery.findUnique({
      where: { id: recoveryId },
      include: { outreachAttempts: { orderBy: { sequence: "asc" } } },
    });
    if (!recovery) return;
    const hasRetry = recovery.outreachAttempts?.some(
      (item) => item.sequence >= 3,
    );
    const ownerId =
      hasRetry && !conversationId
        ? (
            await this.database.checkoutRecovery.findUnique({
              where: { id: recoveryId },
              select: { conversation: { select: { id: true } } },
            })
          )?.conversation?.id
        : conversationId;
    const initial = await effectiveInitialForFollowUp(
      this.database,
      recoveryId,
      ownerId ?? null,
      recovery.outreachAttempts ?? [],
    );
    if (
      !recovery ||
      !["MESSAGE_SENT", "ENGAGED"].includes(recovery.status) ||
      !initial ||
      initial.status !== "WAITING_FOR_RESPONSE" ||
      !initial.sentAt ||
      !initial.followUpDueAt ||
      initial.customerRespondedAt ||
      recovery.outreachAttempts.some(
        (item) =>
          ["WAITING_FOR_RESPONSE", "ENGAGED"].includes(item.status) &&
          item.sequence === 2,
      )
    )
      return;
    await recoveryOutreachFollowUpService.schedule(
      { checkoutRecoveryId: recovery.id, sequence: 2 },
      initial.followUpDueAt,
    );
  }
}
