import {
  holdForManualApproval,
  wasManuallyApproved,
} from "../manual-recovery-approval.service.js";
import { readRecipientRetryWindow } from "../recovery-delivery-retry/recipient-window.js";
import { recoverySenderPoolService } from "../recovery-sender-pool/sender-pool.service.js";
import prisma from "../../lib/db.js";
import {
  initialFollowUpDeadline,
  RecoveryOutreachFinalizationService,
} from "../checkout-recovery/recovery-outreach-finalization.service.js";
import { recoveryOutreachAttemptService } from "../recovery-outreach-attempt.service.js";
import { recoveryPolicyService } from "../recovery-policy.service.js";
import { recoveryBillingService } from "../recovery-billing.service.js";
import { recoveryInitialOutreachSupportNoticeService } from "../checkout-recovery/recovery-initial-outreach-support-notice.service.js";
import { conversationService } from "../conversation.service.js";
import { automatedRecoveryTemplateService } from "../recovery-template-integration/automated-recovery-template.service.js";
import { wooRecoveryConsentReader } from "../woocommerce-recovery-consent.service.js";
import { isSynchronousRecipientFailure } from "../whatsapp-provider-rejection.js";
import { reconcileInitialNonDelivery } from "../recovery-delivery-compensation/initial-non-delivery.js";
import { recoveryDeliveryCompensationService } from "../recovery-delivery-compensation/reconcile.service.js";
import {
  WooRecoveryOutreachService,
  type WooOutreachDependencies,
  type WooGuardedInitialSender,
} from "./woo-recovery-outreach.service.js";
import type {
  WooCheckoutCoordinator,
  WooObservedOrderStateReader,
} from "./contracts.js";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { WooResumedOutreachSettlementAdapter } from "./woo-resumed-outreach-settlement.adapter.js";
import { initialOutreachDiagnostic } from "../outbound-whatsapp-admission/outbound-provider-failure.service.js";

/**
 * BG004's existing-service adapters. No queue, worker or provider is registered.
 * The caller MUST provide BG002's fenced checkout coordinator/order reader and
 * a reviewed ARCH-046 Woo final-send implementation. This snapshot's generic
 * outbound sender is not eligible as a WooGuardedInitialSender: it bypasses
 * Woo consent in the final SQL permit.
 */
export function createWooRecoveryOutreachService(input: {
  coordinator: WooCheckoutCoordinator;
  orders: WooObservedOrderStateReader;
  guardedSender: WooGuardedInitialSender;
  enqueue: WooOutreachDependencies["enqueue"];
  logger: StructuredLogger;
}): WooRecoveryOutreachService {
  const followUpFinalizer = new RecoveryOutreachFinalizationService();
  return new WooRecoveryOutreachService({
    holdForManualApproval,
    logger: input.logger,
    marketingWindow: (recipient, now) =>
      readRecipientRetryWindow(prisma, { intentId: null, recipient, now }),
    coordinator: input.coordinator,
    orders: input.orders,
    sender: input.guardedSender,
    enqueue: input.enqueue,
    recoveries: {
      async get(recoveryId) {
        return prisma.checkoutRecovery.findUnique({
          where: { id: recoveryId },
          select: {
            id: true,
            shopId: true,
            checkoutToken: true,
            customerId: true,
            status: true,
            completedAt: true,
            shop: { select: { platform: true, status: true } },
          },
        });
      },
      currentRecipient: (customerId, shopId) =>
        wooRecoveryConsentReader.resolveStoredRecipient(customerId, shopId),
    },
    attempts: {
      async findInitial(recoveryId) {
        return prisma.recoveryOutreachAttempt.findUnique({
          where: {
            checkoutRecoveryId_sequence: {
              checkoutRecoveryId: recoveryId,
              sequence: 1,
            },
          },
          select: {
            id: true,
            sequence: true,
            recipient: true,
            status: true,
            sentAt: true,
            outboundMessageId: true,
            followUpDueAt: true,
          },
        });
      },
      getOrCreateInitial: async ({ recoveryId, recipient, policy }) =>
        recoveryOutreachAttemptService.getOrCreate({
          recoveryId,
          sequence: 1,
          recipient,
          policy,
        }),
      async setCapacityBlocked(attemptId, blocked) {
        await prisma.recoveryOutreachAttempt.updateMany({
          where: {
            id: attemptId,
            sequence: 1,
            sentAt: null,
            outboundMessageId: null,
            status: blocked
              ? { in: ["PENDING", "CAPACITY_BLOCKED"] }
              : "CAPACITY_BLOCKED",
          },
          data: { status: blocked ? "CAPACITY_BLOCKED" : "PENDING" },
        });
      },
      async markFailed(attemptId, reason) {
        const updated = await prisma.recoveryOutreachAttempt.updateMany({
          where: {
            id: attemptId,
            sequence: 1,
            sentAt: null,
            outboundMessageId: null,
            status: { in: ["PENDING", "CAPACITY_BLOCKED", "CANCELLED"] },
          },
          data: { status: "FAILED", failureCode: reason },
        });
        if (updated.count === 0) {
          const current = await prisma.recoveryOutreachAttempt.findUnique({
            where: { id: attemptId },
            select: { status: true, sentAt: true, outboundMessageId: true },
          });
          if (
            !current ||
            current.sentAt ||
            current.outboundMessageId ||
            current.status !== "FAILED"
          )
            throw new Error("WOO_ATTEMPT_FAILURE_TRANSITION_CONFLICT");
        }
      },
    },
    consent: wooRecoveryConsentReader,
    policies: recoveryPolicyService,
    templates: {
      async select(shopId, recoveryId, attemptId, policy) {
        const conversation = await prisma.conversation.findUnique({
          where: { checkoutRecoveryId: recoveryId },
          select: { languageTag: true },
        });
        const selected = await automatedRecoveryTemplateService.prepare({
          shopId,
          recoveryId,
          stage: "INITIAL",
          outreachAttemptId: attemptId,
          policy: policy ?? (await recoveryPolicyService.resolve(shopId)),
          conversationLanguageTag: conversation?.languageTag ?? null,
        });
        if (
          selected.kind === "unavailable" &&
          selected.reason === "OUTREACH_EVALUATION_DENIED"
        ) {
          const recheck =
            await recoveryOutreachAttemptService.recheckDisabledInitialRecovery(
              {
                shopId,
                recoveryId,
                outreachAttemptId: attemptId,
              },
            );
          if (recheck === "discarded") {
            return {
              kind: "unavailable" as const,
              reason: "CHECKOUT_RECOVERY_RECHECK_EXHAUSTED",
            };
          }
          if (recheck) {
            return {
              kind: "unavailable" as const,
              reason: recheck.reason,
              dueAtMs: recheck.dueAtMs,
            };
          }
        }
        if (
          selected.kind === "prepared" ||
          selected.reason === "OUTREACH_EVALUATION_DENIED"
        ) {
          await recoveryOutreachAttemptService.recordInitialPreparationDenial({
            shopId,
            recoveryId,
            outreachAttemptId: attemptId,
            denied: selected.kind !== "prepared",
          });
        }
        if (selected.kind !== "prepared") {
          return { kind: "unavailable" as const, reason: selected.reason };
        }
        return {
          kind: "selected" as const,
          template: {
            name: selected.prepared.providerTemplateName,
            languageCode: selected.prepared.providerLanguageCode,
            canonicalLanguageTag: selected.prepared.canonicalLanguageTag,
            verifiedCategory: "MARKETING" as const,
            sendFields: selected.send,
            ...(selected.admissionToken
              ? { admissionToken: selected.admissionToken }
              : {}),
          },
        };
      },
      validateAdmission: (token, signal) =>
        automatedRecoveryTemplateService.validateAdmission(token, signal),
    },
    conversations: {
      async getOrCreate(recoveryId) {
        return conversationService.getOrCreateRecoveryConversation(recoveryId);
      },
    },
    senders: recoverySenderPoolService,
    billing: recoveryBillingService,
    providerFailure: {
      reconcileInitialNonDelivery: (progress) =>
        reconcileInitialNonDelivery(
          progress,
          recoveryDeliveryCompensationService,
        ),
      async compensate(admission, error) {
        // Existing 131026 implementation already records failure evidence,
        // compensates the exact source and notifies the merchant. Do not
        // duplicate that correction in another owner.
        if (!isSynchronousRecipientFailure(error)) {
          await recoveryBillingService.handleProviderFailure({
            admission,
            error,
          });
        }
      },
      async reconcileRecorded({ admission, messageId, error }) {
        if (isSynchronousRecipientFailure(error)) {
          const result =
            await recoveryDeliveryCompensationService.reconcileMessage(
              messageId,
            );
          if (result === "not-terminal" || result === "not-recovery")
            throw new Error(
              "WOO_RECORDED_PROVIDER_FAILURE_COMPENSATION_UNRESOLVED",
            );
          return;
        }
        await recoveryBillingService.handleProviderFailure({
          admission,
          error,
        });
      },
    },
    resumedSettlement: new WooResumedOutreachSettlementAdapter(),
    finalize: {
      ensureScheduledFollowUp: (recoveryId) =>
        followUpFinalizer.ensureScheduledInitialFollowUp(recoveryId),
      async confirmed({ recovery, attempt, message }) {
        const alreadyFinalized =
          attempt.outboundMessageId === message.id &&
          attempt.sentAt?.getTime() === message.sentAt.getTime();
        if (
          attempt.sequence !== 1 ||
          (attempt.followUpDueAt !== null && !alreadyFinalized)
        )
          throw new Error("WOO_INITIAL_ATTEMPT_CONFLICT");
        if (
          message.conversationId !==
          (
            await prisma.conversation.findUnique({
              where: { checkoutRecoveryId: recovery.id },
              select: { id: true },
            })
          )?.id
        )
          throw new Error("WOO_INITIAL_MESSAGE_CONVERSATION_MISMATCH");
        let stage:
          | "billing"
          | "policy"
          | "support_notice"
          | "recovery_status"
          | "follow_up" = "billing";
        try {
          const settlement =
            await recoveryBillingService.settleConfirmedInitialOutreach({
              shopId: recovery.shopId,
              recoveryId: recovery.id,
              outreachAttemptId: attempt.id,
              outboundMessageId: message.id,
            });
          if (settlement.kind === "held") return settlement;
          if (
            settlement.outboundMessageId !== message.id ||
            settlement.sentAt.getTime() !== message.sentAt.getTime()
          ) {
            return { kind: "held", reason: "lineage-conflict" };
          }
          stage = "policy";
          const manuallyApproved = await wasManuallyApproved(
            recovery.id,
            recovery.shopId,
          );
          const policy =
            alreadyFinalized || manuallyApproved
              ? undefined
              : await recoveryPolicyService.resolve(recovery.shopId);
          const followUpDueAt = manuallyApproved
            ? null
            : initialFollowUpDeadline(attempt, message, policy);
          stage = "support_notice";
          await recoveryInitialOutreachSupportNoticeService.finalizeConfirmedInitial(
            {
              shopId: recovery.shopId,
              checkoutRecoveryId: recovery.id,
              outreachAttemptId: attempt.id,
              outboundMessageId: message.id,
              sentAt: settlement.sentAt,
              followUpDueAt,
            },
          );
          stage = "recovery_status";
          const transitioned = await prisma.checkoutRecovery.updateMany({
            where: {
              id: recovery.id,
              shopId: recovery.shopId,
              status: "DETECTED",
            },
            data: {
              status: "MESSAGE_SENT",
              messageSentAt: settlement.sentAt,
              admissionBlockedAt: null,
              admissionBlockReason: null,
            },
          });
          if (transitioned.count !== 1) {
            const current = await prisma.checkoutRecovery.findUnique({
              where: { id: recovery.id },
              select: { shopId: true, status: true },
            });
            if (
              current?.shopId !== recovery.shopId ||
              ![
                "MESSAGE_SENT",
                "ENGAGED",
                "COMPLETED",
                "CANCELLED",
                "EXPIRED",
              ].includes(current.status)
            ) {
              throw new Error("WOO_CONFIRMED_RECOVERY_STATUS_CONFLICT");
            }
          }
          stage = "follow_up";
          if (followUpDueAt)
            await followUpFinalizer.ensureScheduledInitialFollowUp(
              recovery.id,
              message.conversationId,
            );
          return {
            kind: "finalized",
            outboundMessageId: message.id,
            sentAt: settlement.sentAt,
          };
        } catch (error) {
          try {
            input.logger.error(
              "recovery.initial_outreach_support_notice.woocommerce_finalization_failed",
              {
                shopId: recovery.shopId,
                checkoutRecoveryId: recovery.id,
                outreachAttemptId: attempt.id,
                outboundMessageId: message.id,
                stage,
                sourceError: initialOutreachDiagnostic(error),
              },
            );
          } catch {
            // Preserve the original finalization failure if the logging sink fails.
          }
          throw error;
        }
      },
    },
  });
}
