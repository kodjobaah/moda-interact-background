import {
  resumePreparedScheduledFollowUp,
  retainedScheduledFollowUpRefusal,
} from "./prepared-follow-up-continuity.js";
import { inspectPreparedScheduledFollowUp } from "../recovery-allowance/prepared-scheduled-follow-up.js";
import { AllowanceHeld } from "../recovery-allowance/storage.js";
import { configuredScheduledFollowUpDeferral } from "../platform-configuration/delivery-continuity.js";
import { effectiveInitialForFollowUp } from "../recovery-delivery-retry/effective-initial.js";
import {
  recoveryAllowanceService,
  type RecoveryAllowanceService,
} from "../recovery-allowance/renewal.service.js";
import prisma from "../../lib/db.js";
import { connectionRedis } from "../../lib/redis.js";
import { WooCheckoutLeaseGuard } from "../pending-recovery-candidate/checkout-order-guard.service.js";
import { WooOrderTerminalEvidenceStore } from "../woocommerce-recovery/woo-order-reconciliation.service.js";
import type { WooObservedOrderStateReader } from "../woocommerce-recovery/contracts.js";
import { wooRecoveryConsentReader } from "../woocommerce-recovery-consent.service.js";
import { outboundWhatsAppAdmissionService } from "../outbound-whatsapp-admission.service.js";
import { isSynchronousRecipientFailure } from "../whatsapp-provider-rejection.js";
import { recoveryOutreachAttemptService } from "../recovery-outreach-attempt.service.js";
import { recoveryOutreachFollowUpService } from "../recovery-outreach-follow-up.service.js";
import { recoveryPolicyService } from "../recovery-policy.service.js";
import {
  recoveryBillingService,
  type RecoveryBillingService,
} from "../recovery-billing.service.js";
import { pendingRecoveryCandidateService } from "../pending-recovery-candidate.service.js";
import { shopExecutionEligibilityService } from "../shop-execution-eligibility.service.js";
import { automatedRecoveryTemplateService } from "../recovery-template-integration/automated-recovery-template.service.js";
import {
  recoveryStoredConsentService,
  type StoredRecoveryConsentReader,
} from "../recovery-conversation/recovery-stored-consent.service.js";
import { conversationMessageService } from "../conversation.message.service.js";
import { RecoveryOutreachFinalizationService } from "./recovery-outreach-finalization.service.js";
import { recoveryRecipientResolverService } from "./recovery-recipient-resolver.service.js";
import { recoveryRecipientSuppressionAdmissionService } from "./recovery-recipient-suppression-admission.service.js";
import { classifyWhatsAppProviderFailure } from "../../domain/whatsapp-recipient-failure.js";
import { RecoveryFollowUpPolicyService } from "../recovery-conversation/recovery-follow-up-policy.service.js";
import { AiTurnOwnershipService } from "../recovery-conversation/ai-turn-ownership.service.js";

export class RecoveryOutreachFollowUpProcessorService {
  constructor(
    private readonly billingService: RecoveryBillingService = recoveryBillingService,
    private readonly finalizationService: RecoveryOutreachFinalizationService = new RecoveryOutreachFinalizationService(
      billingService,
    ),
    private readonly followUpPolicy = new RecoveryFollowUpPolicyService(),
    private readonly ownership = new AiTurnOwnershipService(),
    private readonly storedConsent: StoredRecoveryConsentReader = recoveryStoredConsentService,
    private readonly allowance: Pick<
      RecoveryAllowanceService,
      | "limits"
      | "beginFollowUp"
      | "attachFollowUp"
      | "resumeScheduledFollowUpFunding"
    > = recoveryAllowanceService,
    private readonly wooLock: Pick<
      WooCheckoutLeaseGuard,
      "withCheckoutLock"
    > = new WooCheckoutLeaseGuard(),
    private readonly wooOrders: WooObservedOrderStateReader = new WooOrderTerminalEvidenceStore(
      connectionRedis,
    ),
  ) {}

  async process(recoveryId: string) {
    const lockTarget = await prisma.checkoutRecovery.findUnique({
      where: { id: recoveryId },
      select: {
        shopId: true,
        checkoutToken: true,
        shop: { select: { platform: true } },
      },
    });
    if (!lockTarget)
      return { kind: "suppressed", reason: "missing-recovery" } as const;
    const woo = lockTarget.shop.platform === "WOOCOMMERCE";
    const checkoutLock = woo ? this.wooLock : pendingRecoveryCandidateService;
    return checkoutLock.withCheckoutLock(
      lockTarget.shopId,
      lockTarget.checkoutToken,
      async () => {
        const recovery = await prisma.checkoutRecovery.findUnique({
          where: { id: recoveryId },
          include: {
            shop: { select: { domain: true, status: true, platform: true } },
            outreachAttempts: { orderBy: { sequence: "asc" } },
            conversation: true,
          },
        });
        if (
          recovery &&
          (recovery.shopId !== lockTarget.shopId ||
            recovery.checkoutToken !== lockTarget.checkoutToken ||
            recovery.shop.platform !== lockTarget.shop.platform)
        ) {
          return {
            kind: "suppressed",
            reason: "checkout-owner-changed",
          } as const;
        }
        const initial = recovery
          ? await effectiveInitialForFollowUp(
              prisma,
              recoveryId,
              recovery.conversation?.id ?? null,
              recovery.outreachAttempts,
            )
          : undefined;
        if (
          !recovery ||
          !initial ||
          !initial.sentAt ||
          !initial.followUpDueAt ||
          initial.followUpDueAt > new Date() ||
          !recovery.conversation
        ) {
          return { kind: "suppressed", reason: "not-due" } as const;
        }
        if (initial.outboundMessageId) {
          const initialMessage = await prisma.conversationMessage.findUnique({
            where: { id: initial.outboundMessageId },
            select: { status: true, providerFailureCode: true },
          });
          if (initialMessage?.status === "FAILED") {
            return {
              kind: "suppressed",
              reason:
                classifyWhatsAppProviderFailure(
                  initialMessage.providerFailureCode,
                ) === "RECIPIENT_UNDELIVERABLE"
                  ? "recipient-undeliverable"
                  : "initial-delivery-failed",
            } as const;
          }
        }
        if (["COMPLETED", "EXPIRED", "CANCELLED"].includes(recovery.status)) {
          return { kind: "suppressed", reason: "terminal" } as const;
        }
        if (
          woo &&
          (
            await this.wooOrders.read({
              shopId: recovery.shopId,
              checkoutToken: recovery.checkoutToken,
            })
          ).kind !== "none-observed"
        ) {
          return {
            kind: "suppressed",
            reason: "observed-order-terminal",
          } as const;
        }
        if (
          recovery.outreachAttempts.some(
            (item) =>
              item.sequence === 2 && item.status === "WAITING_FOR_RESPONSE",
          )
        ) {
          return { kind: "suppressed", reason: "already-sent" } as const;
        }
        const engaged = recovery.conversation
          ? await prisma.conversationMessage.findFirst({
              where: {
                conversationId: recovery.conversation.id,
                direction: "INBOUND",
                createdAt: { gte: initial.sentAt },
              },
              orderBy: { createdAt: "asc" },
            })
          : null;
        if (engaged) {
          await recoveryOutreachAttemptService.markEngagedFromInbound(
            recoveryId,
            engaged.createdAt,
          );
          return { kind: "suppressed", reason: "engaged" } as const;
        }
        const recipient = recovery.customerId
          ? woo
            ? await wooRecoveryConsentReader.resolveStoredRecipient(
                recovery.customerId,
                recovery.shopId,
              )
            : await recoveryRecipientResolverService.resolveForCustomerInShop(
                recovery.customerId,
                recovery.shopId,
              )
          : null;
        if (!recipient)
          return { kind: "suppressed", reason: "no-recipient" } as const;
        const suppression =
          await recoveryRecipientSuppressionAdmissionService.evaluate(
            recovery.shopId,
            recipient,
          );
        if (suppression.kind === "suppressed") {
          await recoveryOutreachFollowUpService.schedule(
            { checkoutRecoveryId: recoveryId, sequence: 2 },
            suppression.until,
          );
          return {
            kind: "suppressed",
            reason: "WHATSAPP_RECIPIENT_SUPPRESSED",
          } as const;
        }
        const owner = await this.ownership.readTurnOwnership(
          recovery.conversation.id,
        );
        if (!owner || owner.mode !== "AI" || owner.shopId !== recovery.shopId) {
          return { kind: "suppressed", reason: "human-controlled" } as const;
        }
        // Stored-only permission, BEFORE sequence-two claim and any recovery
        // credit reservation. Never re-read Shopify for an existing recovery.
        const permission = await this.storedConsent.preflight({
          shopId: recovery.shopId,
          recoveryId,
          recipient,
        });
        if (permission.kind !== "allowed")
          return { kind: "suppressed", reason: permission.reason } as const;
        const execution = await shopExecutionEligibilityService.evaluate(
          recovery.shopId,
          undefined,
          "recovery",
        );
        if (!execution.allowed)
          return { kind: "suppressed", reason: execution.reason } as const;
        const currentPolicy = await recoveryPolicyService.resolve(
          recovery.shopId,
        );
        // The scheduled job competes with merchant-approved templates for the
        // SAME sequence-two row. Never create an unclaimed second attempt here.
        const initiationKey = `scheduled-no-response:${recoveryId}`;
        const claim = await this.followUpPolicy.claimSequenceTwo({
          recoveryId,
          initiator: "scheduled_no_response",
          initiationKey,
          recipient,
          now: new Date(),
        });
        if (claim.kind === "suppressed" && claim.reason !== "already-claimed")
          return claim;
        const attempt = await prisma.recoveryOutreachAttempt.findUnique({
          where: {
            checkoutRecoveryId_sequence: {
              checkoutRecoveryId: recoveryId,
              sequence: 2,
            },
          },
        });
        if (
          !attempt ||
          attempt.initiatedBy !== "AUTOMATION" ||
          attempt.initiationKey !== initiationKey ||
          attempt.outboundMessageId ||
          attempt.status !== "PENDING"
        )
          return { kind: "suppressed", reason: "already-claimed" } as const;
        // Existing usage is never new funding. Only a proven original pending
        // opener can re-enter preparation; provider-admitted history stays held.
        if (
          initial.status === "NO_RESPONSE" &&
          (await this.hasExistingFollowUpEvidence(
            recovery.conversation.id,
            attempt.id,
          ))
        ) {
          return resumePreparedScheduledFollowUp({
            scope: {
              shopId: recovery.shopId,
              recoveryId,
              conversationId: recovery.conversation.id,
              attemptId: attempt.id,
              recipient,
              expectedControlRevision: owner.revision,
            },
            recovery,
            attempt,
            policy: currentPolicy,
            conversationLanguageTag: recovery.conversation.languageTag ?? null,
            finalization: this.finalizationService,
          });
        }
        // Media preparation must bind the actual claimed attempt before
        // admitting new credit.
        let selected: Awaited<
          ReturnType<typeof automatedRecoveryTemplateService.prepare>
        >;
        try {
          selected = await automatedRecoveryTemplateService.prepare({
            shopId: recovery.shopId,
            recoveryId,
            stage: "FOLLOW_UP",
            policy: currentPolicy,
            conversationLanguageTag: recovery.conversation.languageTag ?? null,
            mediaAttemptId: attempt.id,
          });
        } catch (error) {
          await this.followUpPolicy.releaseScheduledClaim({
            recoveryId,
            attemptId: attempt.id,
            initiationKey,
          });
          throw error;
        }
        if (selected.kind !== "prepared") {
          const released = await this.followUpPolicy.releaseScheduledClaim({
            recoveryId,
            attemptId: attempt.id,
            initiationKey,
          });
          const deferred = released
            ? await configuredScheduledFollowUpDeferral(
                "preparation",
                selected.reason,
              )
            : null;
          if (deferred) return deferred;
          return {
            kind: "suppressed",
            reason: "template-unavailable",
          } as const;
        }
        const claimedNoResponse =
          await recoveryOutreachAttemptService.markNoResponseIfWaiting(
            initial.id,
          );
        if (!claimedNoResponse || claimedNoResponse.count !== 1) {
          await this.followUpPolicy.releaseScheduledClaim({
            recoveryId,
            attemptId: attempt.id,
            initiationKey,
          });
          const currentAttempt =
            initial.sequence === 1
              ? await recoveryOutreachAttemptService.getOrCreate({
                  recoveryId,
                  sequence: 1,
                  policy: await recoveryPolicyService.resolve(recovery.shopId),
                  recipient: initial.recipient,
                })
              : await prisma.recoveryOutreachAttempt.findUnique({
                  where: { id: initial.id },
                });
          if (
            currentAttempt &&
            (currentAttempt.status === "ENGAGED" ||
              ("customerRespondedAt" in currentAttempt &&
                currentAttempt.customerRespondedAt))
          ) {
            return { kind: "suppressed", reason: "engaged" } as const;
          }
          return { kind: "suppressed", reason: "already-claimed" } as const;
        }
        let allowanceBlockId: Awaited<
          ReturnType<RecoveryAllowanceService["beginFollowUp"]>
        >;
        try {
          allowanceBlockId = await this.allowance.beginFollowUp({
            shopId: recovery.shopId,
            recoveryId,
            attemptId: attempt.id,
            limits: await this.allowance.limits(recovery.shopId),
          });
        } catch (error) {
          if (
            error instanceof AllowanceHeld &&
            error.reason === "follow-up-funding-leased"
          ) {
            // The current lease owner may still be working. Do not clear the
            // claim or acquire another reservation while it is live.
            return (await configuredScheduledFollowUpDeferral(
              "funding",
              error.reason,
            ))!;
          }
          throw error;
        }
        const existingFunding =
          await this.allowance.resumeScheduledFollowUpFunding({
            shopId: recovery.shopId,
            recoveryId,
            attemptId: attempt.id,
            intent: allowanceBlockId,
          });
        if (existingFunding.kind === "held") {
          // Unproven lineage or a lost funding lease is not a definitive
          // pre-provider denial. Preserve ownership for reconciliation.
          return {
            kind: "capacity-blocked",
            reason: existingFunding.reason,
          } as const;
        }
        let billing =
          existingFunding.kind === "absent"
            ? await this.billingService.admit({
                shopId: recovery.shopId,
                recoveryId,
                outreachAttemptId: attempt.id,
              })
            : existingFunding;
        if (billing.kind === "blocked") {
          const released = await this.followUpPolicy.releaseScheduledClaim({
            recoveryId,
            attemptId: attempt.id,
            initiationKey,
          });
          // No funding was admitted. Reconsider this same job only for known
          // capacity denials; reservation-in-flight requires evidence/repair.
          const deferred = released
            ? await configuredScheduledFollowUpDeferral(
                "capacity",
                billing.reason,
              )
            : null;
          if (deferred) return deferred;
          return { kind: "capacity-blocked", reason: billing.reason } as const;
        }
        const revalidated = await this.billingService.revalidateBeforeProvider({
          admission: billing.admission,
          recoveryId,
          outreachAttemptId: attempt.id,
        });
        if (revalidated.kind === "blocked") {
          // RecoveryBillingService.revalidateBeforeProvider has already
          // compensated/released the provisional credit on a blocked result.
          const released = await this.followUpPolicy.releaseScheduledClaim({
            recoveryId,
            attemptId: attempt.id,
            initiationKey,
          });
          // We have not reserved a message or called a provider. The next run
          // must prove exact unused funding under the allowance lease before
          // reactivation; an in-flight source alone never authorises a send.
          const deferred = released
            ? await configuredScheduledFollowUpDeferral(
                "funding",
                revalidated.reason,
              )
            : null;
          if (deferred) return deferred;
          return {
            kind: "capacity-blocked",
            reason: revalidated.reason,
          } as const;
        }
        billing = revalidated;
        await this.allowance.attachFollowUp(
          allowanceBlockId,
          billing.admission.sourceKey,
        );
        const content =
          conversationMessageService.buildRecoveryTemplateDescriptor({
            purpose: selected.prepared.purpose,
            templateName: selected.prepared.providerTemplateName,
            canonicalLanguageTag: selected.prepared.canonicalLanguageTag,
            providerLanguageCode: selected.prepared.providerLanguageCode,
          });
        // Physical retry chains retain their existing dispatch owner. The
        // original sequence-two opener can use the already proven resume path
        // from its first execution, so known pre-permit refusals retain it.
        const originalScope =
          initial.sequence === 1 &&
          initial.trigger === "INITIAL" &&
          initial.outboundMessageId &&
          !recovery.outreachAttempts.some((item) => item.sequence >= 3)
            ? {
                shopId: recovery.shopId,
                recoveryId,
                conversationId: recovery.conversation.id,
                attemptId: attempt.id,
                recipient: attempt.recipient,
                expectedControlRevision: owner.revision,
                sourceKey: billing.admission.sourceKey,
              }
            : null;
        let providerSendCompleted = false;
        try {
          const result = await outboundWhatsAppAdmissionService.sendTemplate({
            shopId: recovery.shopId,
            conversationId: recovery.conversation.id,
            idempotencyKey: `recovery-outreach:${attempt.id}`,
            recoveryCreditSourceKey: billing.admission.sourceKey,
            senderType: "AUTOMATION",
            expectedControlRevision: owner.revision,
            content,
            to: attempt.recipient,
            ...selected.send,
            ...(originalScope
              ? {
                  scheduledFollowUp: {
                    recoveryId,
                    attemptId: attempt.id,
                    sourceKey: originalScope.sourceKey,
                  },
                }
              : {}),
          });
          providerSendCompleted = true;
          if (result.kind === "suppressed") {
            if (originalScope) {
              const retained = await retainedScheduledFollowUpRefusal(
                originalScope,
                result,
              );
              if (retained) return retained;
            }
            if (result.reason === "duplicate") {
              const existing =
                await outboundWhatsAppAdmissionService.findExistingAdmission(
                  `recovery-outreach:${attempt.id}`,
                );
              if (
                existing?.status === "SENT" ||
                existing?.status === "DELIVERED" ||
                existing?.status === "READ"
              ) {
                this.finalizationService.requireConfirmedMessage(
                  existing,
                  recovery.conversation.id,
                  attempt.id,
                );
                await this.finalizationService.finalizeConfirmedOutreach({
                  recovery,
                  attempt,
                  admission: billing.admission,
                  message: existing,
                });
                return { kind: "sent", attemptId: attempt.id } as const;
              }
              if (existing?.status === "PENDING") {
                throw new Error(
                  `Recovery outreach send is still pending for attempt ${attempt.id}`,
                );
              }
              if (
                existing?.status === "FAILED" &&
                classifyWhatsAppProviderFailure(
                  existing.providerFailureCode,
                ) === "RECIPIENT_UNDELIVERABLE"
              ) {
                // Only persisted 131026 evidence permits this classification.
                // Keep the corrected attempt's terminal evidence intact.
                await this.billingService.releaseBeforeProvider(
                  billing.admission,
                );
                return {
                  kind: "suppressed",
                  reason: "recipient-undeliverable",
                } as const;
              }
              if (!existing) {
                throw new Error(
                  `Recovery outreach admission has no durable message for attempt ${attempt.id}`,
                );
              }
            }
            await this.billingService.releaseBeforeProvider(billing.admission);
            if (result.reason === "duplicate") {
              // A prior attempt might have committed a provider permit even if
              // its message later failed. Do not open a second send slot.
              await recoveryOutreachAttemptService.markStatus(
                attempt.id,
                "FAILED",
                { failureCode: "duplicate" },
              );
            } else {
              // This suppression happened before any provider permit, and its
              // provisional credit was just released; the slot may be reused.
              await this.followUpPolicy.releaseScheduledClaim({
                recoveryId,
                attemptId: attempt.id,
                initiationKey,
              });
            }
            return result;
          }
          const persistedMessage =
            await outboundWhatsAppAdmissionService.findExistingAdmission(
              `recovery-outreach:${attempt.id}`,
            );
          this.finalizationService.requireConfirmedMessage(
            persistedMessage,
            recovery.conversation.id,
            attempt.id,
          );
          await this.finalizationService.finalizeConfirmedOutreach({
            recovery,
            attempt,
            admission: billing.admission,
            message: persistedMessage,
          });
          return { kind: "sent", attemptId: attempt.id } as const;
        } catch (error) {
          if (!providerSendCompleted && !isSynchronousRecipientFailure(error)) {
            if (originalScope) {
              let evidence;
              try {
                evidence =
                  await inspectPreparedScheduledFollowUp(originalScope);
              } catch (inspectionError) {
                throw new AggregateError(
                  [error, inspectionError],
                  "SCHEDULED_FOLLOW_UP_FAILURE_EVIDENCE_UNAVAILABLE",
                  { cause: error },
                );
              }
              // An exception before the permit is not a provider failure.
              // Preserve the pending message and let existing queue repair
              // retry it. A real/uncertain provider outcome keeps the old
              // provider-failure path below.
              if (evidence.kind === "ready") throw error;
            }
            await this.billingService.handleProviderFailure({
              admission: billing.admission,
              error,
            });
            await recoveryOutreachAttemptService.markStatus(
              attempt.id,
              "FAILED",
              { failureCode: "PROVIDER_FAILURE" },
            );
          }
          throw error;
        }
      },
    );
  }

  private async hasExistingFollowUpEvidence(
    conversationId: string,
    attemptId: string,
  ): Promise<boolean> {
    const idempotencyKey = `recovery-outreach:${attemptId}`;
    if (
      await prisma.usageEvent.findUnique({
        where: { idempotencyKey },
        select: { id: true },
      })
    ) {
      return true;
    }
    if (
      await outboundWhatsAppAdmissionService.findExistingAdmission(
        idempotencyKey,
      )
    ) {
      return true;
    }
    // Cleanup can remove the usage event while keeping the failed message.
    return Boolean(
      await prisma.conversationMessage.findFirst({
        where: {
          conversationId,
          direction: "OUTBOUND",
          allowanceBlock: { is: { fundingKind: "FOLLOW_UP" } },
        },
        select: { id: true },
      }),
    );
  }
}
