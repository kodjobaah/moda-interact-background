// src/services/checkout-recovery.service.ts

import prisma from "../lib/db.js";
import { readRecipientRetryWindow } from "./recovery-delivery-retry/recipient-window.js";
import { FailedRecoveryResumptionService } from "./checkout-recovery/failed-recovery-resumption.service.js";
import { loadCommerceHistory } from "../commerce/history.js";
import type { RecoveryCheckoutSeed } from "../events/checkout-events.js";
import type {
  CheckoutCreatedContractInput,
  CartActivityContractInput,
  CheckoutUpdatedContractInput,
  OrderCompletedContractInput,
} from "../events/shopify-contract-adapter.js";
import { conversationService } from "./conversation.service.js";
import {
  recoveryBillingService,
  type RecoveryBillingService,
} from "./recovery-billing.service.js";
import { pendingRecoveryCandidateService } from "./pending-recovery-candidate.service.js";
import { shopExecutionEligibilityService } from "./shop-execution-eligibility.service.js";
import { abandonedCheckoutLookupService } from "./abandoned-checkout-lookup.service.js";
import { findLatestRecovery } from "./checkout-recovery/latest-recovery.js";
import {
  InitialOutreachHeldError,
  RecoveryInitiationService,
  noticeContextFromCheckout,
} from "./checkout-recovery/recovery-initiation.service.js";
import type { InitialOutreachProgress } from "./checkout-recovery/recovery-initiation.service.js";
export { InitialOutreachHeldError } from "./checkout-recovery/recovery-initiation.service.js";
export type { InitialOutreachProgress } from "./checkout-recovery/recovery-initiation.service.js";
import { recoveryConsentAdmissionService } from "./checkout-recovery/recovery-consent-admission.service.js";
import { RecoveryOutreachFinalizationService } from "./checkout-recovery/recovery-outreach-finalization.service.js";
import { RecoveryOutreachFollowUpProcessorService } from "./checkout-recovery/recovery-outreach-follow-up-processor.service.js";
import { recoverySnapshotBuilderService } from "./checkout-recovery/recovery-snapshot-builder.service.js";
import { RecoveryMaterializationService } from "./checkout-recovery/recovery-materialization.service.js";
import { recoveryRecipientResolverService } from "./checkout-recovery/recovery-recipient-resolver.service.js";
import type { MaturedCandidateMaterializationResult } from "./checkout-recovery/recovery-materialization.service.js";
export type { MaturedCandidateMaterializationResult } from "./checkout-recovery/recovery-materialization.service.js";
import type { PendingRecoveryCandidate } from "../domain/pending-recovery-candidate.js";
import type { RecoveryAgentContext } from "../agents/types.js";
import { CheckoutEventOrchestratorService } from "./checkout-recovery/checkout-event-orchestrator.service.js";
import type { CheckoutRefreshResult } from "./checkout-recovery/checkout-event-orchestrator.service.js";
export type { CheckoutRefreshResult } from "./checkout-recovery/checkout-event-orchestrator.service.js";
import { OrderRecoveryCorrelationService } from "./checkout-recovery/order-recovery-correlation.service.js";
import type { RecoveryOrderCompletionInput } from "./checkout-recovery/order-recovery-correlation.service.js";
import { RecoveryCapacityResumeProcessorService } from "./checkout-recovery/recovery-capacity-resume-processor.service.js";
import { RecoveryAgentContextService } from "./checkout-recovery/recovery-agent-context.service.js";
import type { RecoveryAgentContextInput } from "./checkout-recovery/recovery-agent-context.service.js";

export class CheckoutRecoveryService {
  private readonly initiationService: RecoveryInitiationService;
  private readonly finalizationService: RecoveryOutreachFinalizationService;
  private readonly followUpProcessorService: RecoveryOutreachFollowUpProcessorService;
  private readonly snapshotBuilderService = recoverySnapshotBuilderService;
  private readonly materializationService: RecoveryMaterializationService;
  private readonly checkoutEventOrchestrator: CheckoutEventOrchestratorService;
  private readonly orderRecoveryCorrelationService: OrderRecoveryCorrelationService;
  private readonly capacityResumeProcessorService: RecoveryCapacityResumeProcessorService;
  private readonly recoveryAgentContextService: RecoveryAgentContextService;

  constructor(
    private readonly billingService: RecoveryBillingService = recoveryBillingService,
  ) {
    this.finalizationService = new RecoveryOutreachFinalizationService(
      this.billingService,
    );
    this.followUpProcessorService =
      new RecoveryOutreachFollowUpProcessorService(
        this.billingService,
        this.finalizationService,
      );
    this.initiationService = new RecoveryInitiationService(
      this.billingService,
      this.finalizationService,
      {
        upsertRecovery: (event, generation, customerId, recipient) =>
          this.upsertRecovery(event, generation, customerId, recipient),
        resolveRecipient: (event) => this.resolveRecipient(event),
        markRecoveryCapacityBlocked: (recoveryId) =>
          this.markRecoveryCapacityBlocked(recoveryId),
        marketingWindow: (recipient, now) =>
          readRecipientRetryWindow(prisma, { intentId: null, recipient, now }),
      },
    );
    const failedResumption = new FailedRecoveryResumptionService(prisma);
    this.materializationService = new RecoveryMaterializationService({
      failedResumption,
      marketingWindow: (recipient, now) =>
        readRecipientRetryWindow(prisma, { intentId: null, recipient, now }),
      executionEligibility: shopExecutionEligibilityService,
      abandonedCheckoutLookup: abandonedCheckoutLookupService,
      pendingRecoveryCandidate: pendingRecoveryCandidateService,
      findLatestRecovery,
      snapshotBuilder: this.snapshotBuilderService,
      recipientResolver: recoveryRecipientResolverService,
      continueInitialOutreach: (input) => this.continueInitialOutreach(input),
      initiate: (seed, generation, recipient, resolvedCustomerId) =>
        this.handleCheckoutCreated(
          seed,
          generation,
          recipient,
          undefined,
          undefined,
          resolvedCustomerId,
        ),
      noticeMissingRecipient: (shopId, checkoutToken, seed) =>
        recoveryConsentAdmissionService.notifyMissingRecipient({
          shopId,
          checkoutToken,
          ...(seed ? { noticeContext: noticeContextFromCheckout(seed) } : {}),
        }),
    });
    this.checkoutEventOrchestrator = new CheckoutEventOrchestratorService(
      prisma,
      pendingRecoveryCandidateService,
      shopExecutionEligibilityService,
      findLatestRecovery,
      abandonedCheckoutLookupService,
      this.snapshotBuilderService,
      undefined,
      undefined,
      failedResumption,
    );
    this.orderRecoveryCorrelationService = new OrderRecoveryCorrelationService(
      prisma,
      pendingRecoveryCandidateService,
    );
    this.capacityResumeProcessorService =
      new RecoveryCapacityResumeProcessorService(
        prisma,
        pendingRecoveryCandidateService,
        shopExecutionEligibilityService,
        abandonedCheckoutLookupService,
        this.snapshotBuilderService,
        (seed, generation, recipient, wakeupTrigger, admissionGate) =>
          this.handleCheckoutCreated(
            seed,
            generation,
            recipient,
            wakeupTrigger,
            admissionGate,
          ),
      );
    this.recoveryAgentContextService = new RecoveryAgentContextService(
      prisma,
      conversationService,
      loadCommerceHistory,
    );
  }

  async handleCheckoutCreatedContract(event: CheckoutCreatedContractInput) {
    return this.checkoutEventOrchestrator.handleCheckoutCreatedContract(event);
  }

  async materializeMaturedCandidate(
    candidate: PendingRecoveryCandidate,
    options?: { jobId?: string; retrySuppressionAdmission?: boolean },
  ): Promise<MaturedCandidateMaterializationResult> {
    return this.materializationService.materialize(candidate, options);
  }

  async recordExternalActivity(recoveryId: string, activityAt: Date) {
    return this.checkoutEventOrchestrator.recordExternalActivity(
      recoveryId,
      activityAt,
    );
  }

  async handleCheckoutUpdatedContract(
    event: CheckoutUpdatedContractInput,
  ): Promise<CheckoutRefreshResult> {
    return this.checkoutEventOrchestrator.handleCheckoutUpdatedContract(event);
  }

  async handleCartActivityContract(event: CartActivityContractInput) {
    return this.checkoutEventOrchestrator.handleCartActivityContract(event);
  }

  async handleOrderCompletedContract(event: OrderCompletedContractInput) {
    return this.handleOrderCompleted({
      shop: event.shopDomain,
      orderId: event.orderId,
      checkoutToken: event.checkoutToken,
      cartToken: event.cartToken,
      customerId: null,
      totalPrice: null,
      currency: null,
      completedAt: event.completedAt,
    });
  }

  async upsertRecovery(
    event: RecoveryCheckoutSeed,
    generation = 1,
    customerId: string | null = null,
    verifiedRecipient: string | null = null,
  ) {
    return this.initiationService.upsertRecovery(event, generation, customerId, verifiedRecipient);
  }

  async attachCustomer(recoveryId: string, customerId: string) {
    return this.initiationService.attachCustomer(recoveryId, customerId);
  }

  resolveRecipient(event: RecoveryCheckoutSeed): string {
    return this.initiationService.resolveRecipient(event);
  }

  async markRecoveryMessageSent(recoveryId: string) {
    return this.initiationService.markRecoveryMessageSent(recoveryId);
  }

  /*
   * ARCH-001-BACKGROUND-005.
   *
   * Orders are only ever processed for recovery purposes:
   *   1. a matching pending candidate is cancelled (and its aliases cleaned up);
   *   2. else a matching existing CheckoutRecovery is completed/attributed;
   *   3. else the order is discarded.
   *
   * The order path serialises against candidate materialization on a single
   * checkout via a transient Redis mutex plus an order-completion tombstone, so
   * an order that completes a checkout before a recovery message is committed
   * never triggers an inappropriate recovery message. No durable order record
   * or retained business event is created for an unrelated order.
   */
  async handleOrderCompleted(event: RecoveryOrderCompletionInput) {
    return this.orderRecoveryCorrelationService.handleOrderCompleted(event);
  }

  async handleCheckoutCreated(
    event: RecoveryCheckoutSeed,
    generation = 1,
    resolvedRecipient?: string,
    suppressionWakeupTrigger?: string,
    admissionGate?: () => Promise<boolean>,
    resolvedCustomerId?: string,
  ) {
    return this.initiationService.handleCheckoutCreated(
      event,
      generation,
      resolvedRecipient,
      suppressionWakeupTrigger,
      admissionGate,
      resolvedCustomerId,
    );
  }

  async continueInitialOutreach(input: {
    shopId: string;
    recoveryId: string;
  }): Promise<InitialOutreachProgress> {
    const progress =
      await this.initiationService.continueInitialOutreach(input);
    if (progress.kind === "held") {
      throw new InitialOutreachHeldError(
        progress.recoveryId,
        progress.reason,
        progress.creditReason,
      );
    }
    return progress;
  }

  async processRecoveryOutreachFollowUp(recoveryId: string) {
    return this.followUpProcessorService.process(recoveryId);
  }

  async markRecoveryCapacityBlocked(
    recoveryId: string,
    blockedAt = new Date(),
  ) {
    return this.initiationService.markRecoveryCapacityBlocked(
      recoveryId,
      blockedAt,
    );
  }

  async resumeCapacityBlockedRecovery(
    recoveryId: string,
    wakeupTrigger?: string,
  ) {
    return this.capacityResumeProcessorService.resume(
      recoveryId,
      wakeupTrigger,
    );
  }

  async getAgentContext(
    input: RecoveryAgentContextInput,
  ): Promise<RecoveryAgentContext> {
    return this.recoveryAgentContextService.getAgentContext(input);
  }

  async getAgentContextForStandaloneConversation(
    input: RecoveryAgentContextInput,
  ): Promise<RecoveryAgentContext> {
    return this.recoveryAgentContextService.getAgentContextForStandaloneConversation(
      input,
    );
  }
}

export const checkoutRecoveryService = new CheckoutRecoveryService();
