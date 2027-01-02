import type { ResolvedLiveBudget } from "../commerce/live-budget.js";
import {
  recoveryReplyGenerationDeadlineAt,
  RECOVERY_REPLY_DELIVERY_RESERVE_MS,
} from "@modainteract/moda-interact-shared/commerce/runner";
import {
  AI_FAILURE_MIN_PREPARATION_SEND_MS,
  GenerationBudgetTimeout,
  eligibleGenerationFailure,
  mcpReplyFallbackMode,
  type AiFailureFallback,
  type AiFailureFallbackInput,
} from "./ai-failure-fallback.js";
import type { RecoveryShopHeaderReceipt } from "./conversation-wrappers/recovery-shop-header.js";
import { mergeBasketPhotoProductContext, presentedProductContext } from "../commerce/product-context-write.js";
import { CommerceHostError } from "../commerce/mcp-client.js";
import type { CommerceConversationProductContext } from "@modainteract/moda-interact-shared/commerce";
import type { CommercePresentationInput } from "./conversation-wrappers/contracts.js";
import type {
  ConversationService,
  ConversationTurnState,
} from "./conversation.service.js";
import { DelayedError } from "bullmq";
import { conversationLanguageService } from "./conversation-language.service.js";
import { supportedOutreachLocale } from "./recovery-template-integration/customer-outreach-locale.js";
import type { AiTurnOwnershipService } from "./recovery-conversation/ai-turn-ownership.service.js";
import {
  composeAiOutbound,
  type AiConversationWrapper,
} from "./conversation-wrappers/compose-ai-outbound.js";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import {
  runCommerceAgentAfterAdmission,
  type OutboundAdmissionResult,
} from "./outbound-whatsapp-admission.service.js";
import type {
  InboundAbuseAdmission,
  InboundAbuseConversationType,
} from "./inbound-whatsapp-abuse-admission.service.js";
import {
  backgroundRuntimeConfigService,
  type BackgroundRuntimeConfigSnapshot,
} from "../runtime/background-runtime-config.js";
import { resolveDeploymentEnvironmentName } from "../runtime/deployment-environment.js";
import { resolveEligibleAt } from "./conversation-ai-delay/eligibility.js";
import { readDeliveryContinuityPolicy } from "./platform-configuration/consumers.js";
import {
  agentResponseRetryDisposition,
  temporaryAgentReservationRefusal,
  temporaryShopDenial,
} from "./conversation-ai-delay/response-deferral.js";
import type { AgentTurnIdentity } from "./outbound-whatsapp-admission/agent-turn-receipt.js";
import type { OutboundAdmissionInput } from "./outbound-whatsapp-admission/outbound-whatsapp-admission.types.js";
import type { PreparedAgentTurnIdentity } from "./outbound-whatsapp-admission/prepared-agent-text.js";
import { agentTextRecipientDigest } from "./conversation-delivery-plan.js";
import type { ShopExecutionDenialReason } from "./shop-execution-eligibility.service.js";

import {
  PROCESSING_LEASE_MS,
  ownsTurnLease,
  type ConversationTurnLease,
} from "./conversation-turn-lease.js";

export { PROCESSING_LEASE_MS } from "./conversation-turn-lease.js";

type RuntimeConfigReader = {
  current(): BackgroundRuntimeConfigSnapshot;
};

function currentConversationRuntimeConfig(
  reader: RuntimeConfigReader,
): Pick<
  BackgroundRuntimeConfigSnapshot,
  "conversationQuietWindowMs" | "conversationMaxSettleWindowMs"
> {
  return reader.current();
}

export type ConversationTurnJob = {
  conversationId: string;
  observedVersion: number;
};

type QueueLike = {
  add: (
    name: string,
    data: ConversationTurnJob,
    options: {
      jobId: string;
      delay: number;
      removeOnComplete?: boolean;
    },
  ) => Promise<unknown>;
};

type ActiveTurnJob = {
  id?: string;
  token?: string;
  moveToDelayed: (timestamp: number, token?: string) => Promise<void>;
};

type Admitted = Extract<OutboundAdmissionResult, { kind: "admitted" }>;

export type LoadedConversationTurn<TContext> = {
  shopId: string;
  to: string;
  customerPhone: string;
  conversationType: InboundAbuseConversationType;
  checkoutRecoveryId: string | null;
  hasReplyContext: boolean;
  context: TContext | null;
  languageMessage: string;
  clarificationText?: string;
  handledWithoutAgent?: boolean;
  shopUnavailable?: boolean;
  shopUnavailableReason?: ShopExecutionDenialReason;
};

export type ConversationTurnProcessorDependencies<TContext, TResult> = {
  queue: QueueLike;
  currentRouteActive?: (conversationId: string) => Promise<boolean>;
  conversation: Pick<
    ConversationService,
    | "getTurnState"
    | "claimTurn"
    | "completeTurn"
    | "releaseTurn"
    | "suppressStaleTurn"
    | "hasChanged"
    | "applyDetectedLanguage"
  >;
  resolveAgentBudget?: (input: {
    shopId: string;
    recoveryId: string;
    conversationId: string;
    inboundVersion: number;
  }) => Promise<ResolvedLiveBudget>;
  admission: {
    /** A duplicate reservation alone is not evidence that the response arrived. */
    hasConfirmedAgentTurnReceipt?: (
      input: AgentTurnIdentity,
    ) => Promise<boolean>;
    resumePreparedAgentTurn?: (
      input: PreparedAgentTurnIdentity,
    ) => Promise<OutboundAdmissionResult | null>;
    reserve: (
      input: OutboundAdmissionInput,
    ) => Promise<OutboundAdmissionResult>;
    sendPreparedText: (
      input: Admitted & {
        to: string;
        text: string;
        prepareRecoveryFooter?: true;
        recoveryShopHeader?: RecoveryShopHeaderReceipt;
        expectedControlRevision?: number;
        expectedInboundVersion?: number;
        turnLease?: ConversationTurnLease;
        productContextUpdate?: CommerceConversationProductContext;
        agentTextReplay?: import("./conversation-delivery-plan.js").AgentTextReplayIdentity;
      },
    ) => Promise<OutboundAdmissionResult>;
    sendPreparedConversation?: (
      input: Admitted & {
        compositeReceipt?: import("./recovery-multipart/composite.js").CompositeReceipt;
        commonLayout?: import("./recovery-multipart/common-layout.js").CommonLayoutReceipt;
        multipartPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").RecoveryCompositeMultipartDeliveryPlanV2;
        brandMediaPolicy?: import("./conversation-brand-media.js").BrandMediaPolicyRef;
        deliveryPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").ConversationMediaDeliveryPlan;
        presentationReceipt?: import("./conversation-delivery-plan.js").ConversationDeliveryReceipt;
        to: string;
        text: string;
        prepareRecoveryFooter?: true;
        recoveryShopHeader?: RecoveryShopHeaderReceipt;
        expectedControlRevision?: number;
        expectedInboundVersion?: number;
        turnLease?: ConversationTurnLease;
        productContextUpdate?: CommerceConversationProductContext;
        agentTextReplay?: import("./conversation-delivery-plan.js").AgentTextReplayIdentity;
      },
    ) => Promise<OutboundAdmissionResult>;
    failPrepared: (
      messageId: string,
      lease: ConversationTurnLease,
    ) => Promise<void>;
  };
  ownership?: Pick<
    AiTurnOwnershipService,
    "readTurnOwnership" | "checkAutomatedTurn"
  >;
  /** Installed by the production worker, before agent context loading. */
  moderation?: {
    moderatePending: (
      conversationId: string,
      pendingTurnStartedAt: Date,
      processingLeaseExpiresAt?: Date,
    ) => Promise<"allowed" | "suppressed" | "retry">;
  };
  abuseAdmission: {
    admitSettledTurn: (input: {
      conversationId: string;
      observedVersion: number;
      shopId: string;
      customerPhone: string;
      conversationType: InboundAbuseConversationType;
      hasReplyContext: boolean;
      checkoutRecoveryId: string | null;
    }) => Promise<InboundAbuseAdmission>;
  };
  loadTurn: (
    conversationId: string,
    pendingTurnStartedAt: Date,
  ) => Promise<LoadedConversationTurn<TContext>>;
  runAgent: (
    context: TContext,
    options: Readonly<{
      lease: ConversationTurnLease;
      deadlineAt?: number;
      resolvedBudget?: ResolvedLiveBudget;
    }>,
  ) => Promise<TResult>;
  prepareFailureFallback?: (
    input: AiFailureFallbackInput,
  ) => Promise<AiFailureFallback | null>;
  /** BG005 prepared wrapper; required even when no active slot is configured. */
  aiWrapper: AiConversationWrapper;
  getResult: (result: TResult) => {
    replyText: string;
    detectedLanguageTag: string | null;
    detectedLanguageConfidence: number | null;
    hostComposedReplyCandidates?: readonly string[];
    commercePresentation?: CommercePresentationInput;
    productContextUpdate?: CommerceConversationProductContext;
  };
  now?: () => Date;
  runtimeConfig?: RuntimeConfigReader;
  logger?: StructuredLogger;
};

export class ConversationTurnProcessor<TContext, TResult> {
  private readonly now: () => Date;
  private readonly runtimeConfig: RuntimeConfigReader;
  private readonly logger: StructuredLogger;

  constructor(
    private readonly dependencies: ConversationTurnProcessorDependencies<
      TContext,
      TResult
    >,
  ) {
    this.now = dependencies.now ?? (() => new Date());
    this.runtimeConfig =
      dependencies.runtimeConfig ?? backgroundRuntimeConfigService;
    this.logger =
      dependencies.logger ??
      createLogger({
        serviceName: "moda-messaging-worker",
        environment: resolveDeploymentEnvironmentName(),
      });
  }

  async enqueue(
    conversationId: string,
    observedVersion: number,
  ): Promise<void> {
    this.logger.debug("whatsapp.turn.enqueue_requested", {
      conversationId,
      observedVersion,
    });
    const state =
      await this.dependencies.conversation.getTurnState(conversationId);
    if (!state.pendingTurnStartedAt || !state.lastInboundAt) {
      this.logger.debug("whatsapp.turn.enqueue_skipped", {
        conversationId,
        observedVersion,
        inboundVersion: state.inboundVersion,
        lastProcessedVersion: state.lastProcessedVersion,
        reason: !state.pendingTurnStartedAt
          ? "no-pending-turn"
          : "no-last-inbound-at",
      });
      return;
    }

    const now = this.now().getTime();
    const delay = settleDelay(
      state,
      now,
      currentConversationRuntimeConfig(this.runtimeConfig),
    );
    await this.schedule(conversationId, observedVersion, delay);
  }

  async process(
    { conversationId, observedVersion }: ConversationTurnJob,
    activeJob?: ActiveTurnJob,
  ): Promise<void> {
    this.logger.debug("whatsapp.turn.processing_started", {
      conversationId,
      observedVersion,
      jobId: activeJob?.id ?? null,
    });
    if (
      this.dependencies.currentRouteActive &&
      !(await this.dependencies.currentRouteActive(conversationId))
    )
      return;
    const state =
      await this.dependencies.conversation.getTurnState(conversationId);
    const staleReason = turnStaleReason(state, observedVersion);
    if (staleReason) {
      this.logger.debug("whatsapp.turn.stale", {
        conversationId,
        observedVersion,
        inboundVersion: state.inboundVersion,
        lastProcessedVersion: state.lastProcessedVersion,
        reason: staleReason,
      });
      return;
    }

    const checkedAt = this.now();
    const delay = settleDelay(
      state,
      checkedAt.getTime(),
      currentConversationRuntimeConfig(this.runtimeConfig),
    );
    if (delay > 0) {
      this.logger.debug("whatsapp.turn.quiet_window_wait", {
        conversationId,
        observedVersion,
        delayMs: delay,
      });
      await this.schedule(conversationId, observedVersion, delay, activeJob);
      return;
    }

    const resolvedBudget =
      state.shopId &&
      state.checkoutRecoveryId &&
      state.pendingAiControlRevision != null
        ? await this.dependencies.resolveAgentBudget?.({
            shopId: state.shopId,
            recoveryId: state.checkoutRecoveryId,
            conversationId,
            inboundVersion: observedVersion,
          })
        : undefined;
    const now = resolvedBudget ? this.now() : checkedAt;
    const lease = await this.dependencies.conversation.claimTurn(
      conversationId,
      observedVersion,
      now,
      state.pendingAiControlRevision ?? undefined,
      ...(resolvedBudget ? ([resolvedBudget.deadlineMs] as const) : []),
    );
    if (!lease) {
      const current =
        await this.dependencies.conversation.getTurnState(conversationId);
      if (
        state.pendingAiControlRevision != null &&
        (current.controlMode !== "AI" ||
          current.controlRevision !== state.pendingAiControlRevision ||
          current.pendingAiControlRevision !== state.pendingAiControlRevision)
      ) {
        const suppressed =
          await this.dependencies.conversation.suppressStaleTurn(
            conversationId,
            observedVersion,
            state.pendingAiControlRevision,
            state.processingStartedAt && state.processingInboundVersion !== null
              ? {
                  conversationId,
                  inboundVersion: state.processingInboundVersion,
                  claimedAt: state.processingStartedAt,
                }
              : undefined,
          );
        if (!suppressed) {
          const latest =
            await this.dependencies.conversation.getTurnState(conversationId);
          if (
            latest.inboundVersion > observedVersion &&
            latest.lastProcessedVersion < latest.inboundVersion &&
            latest.pendingTurnStartedAt !== null
          ) {
            await this.enqueue(conversationId, latest.inboundVersion);
          }
        }
        return;
      }
      if (
        current.inboundVersion > observedVersion &&
        current.lastProcessedVersion < current.inboundVersion &&
        current.pendingTurnStartedAt !== null
      ) {
        await this.enqueue(conversationId, current.inboundVersion);
        return;
      }
      if (turnStaleReason(current, observedVersion)) return;
      this.logger.debug("whatsapp.turn.claim_deferred", {
        conversationId,
        observedVersion,
        retryDelayMs: 250,
      });
      await this.schedule(conversationId, observedVersion, 250, activeJob);
      return;
    }

    const leaseExpiresAt =
      now.getTime() + (resolvedBudget?.deadlineMs ?? PROCESSING_LEASE_MS);
    this.logger.debug("whatsapp.turn.claimed", {
      conversationId,
      observedVersion,
      processingStartedAt: now.toISOString(),
      processingLeaseExpiresAt: new Date(leaseExpiresAt).toISOString(),
    });

    // The pending snapshot is the original revision; never recapture ownership
    // after a delay or HUMAN -> AI cycle.
    const controlRevision = state.pendingAiControlRevision ?? undefined;
    const checkControl = async (
      phase: "before-agent" | "after-await" | "before-provider",
      shopId?: string,
    ) => {
      if (
        this.dependencies.currentRouteActive &&
        !(await this.dependencies.currentRouteActive(conversationId))
      )
        return false;
      if (controlRevision === undefined || !this.dependencies.ownership)
        return true;
      const result = await this.dependencies.ownership.checkAutomatedTurn({
        conversationId,
        expectedRevision: controlRevision,
        phase,
        ...(shopId ? { shopId } : {}),
      });
      return result.kind === "allowed";
    };
    const enqueueNewerTurn = async (latest: ConversationTurnState) => {
      if (
        latest.inboundVersion > observedVersion &&
        latest.lastProcessedVersion < latest.inboundVersion &&
        latest.pendingTurnStartedAt !== null
      ) {
        await this.enqueue(conversationId, latest.inboundVersion);
      }
    };
    const completeOwnedTurn = async (suppressObsolete = true) => {
      const completed =
        controlRevision === undefined
          ? await this.dependencies.conversation.completeTurn(lease)
          : await this.dependencies.conversation.completeTurn(
              lease,
              controlRevision,
            );
      if (completed) return;
      if (suppressObsolete && controlRevision !== undefined) {
        await this.dependencies.conversation.suppressStaleTurn(
          conversationId,
          observedVersion,
          controlRevision,
          lease,
        );
      }
      await this.dependencies.conversation.releaseTurn(lease);
      if (suppressObsolete)
        await enqueueNewerTurn(
          await this.dependencies.conversation.getTurnState(conversationId),
        );
    };
    let leaseReleasedForDeferral = false;
    const deferOwnedTurn = async (reason: string, requestedDelay?: number) => {
      const delay =
        requestedDelay ??
        (await readDeliveryContinuityPolicy()).aiResponseRetryDelayMs;
      this.logger.info("whatsapp.turn.response_deferred", {
        conversationId,
        observedVersion,
        reason,
        delayMs: delay,
      });
      const released = await this.dependencies.conversation.releaseTurn(lease);
      leaseReleasedForDeferral = released;
      const latest =
        await this.dependencies.conversation.getTurnState(conversationId);
      if (latest.inboundVersion > observedVersion) {
        await enqueueNewerTurn(latest);
        return;
      }
      if (!released || turnStaleReason(latest, observedVersion)) return;
      await this.schedule(conversationId, observedVersion, delay, activeJob);
    };
    let admission: Admitted | null = null;
    let providerSendAttempted = false;
    let reservationFailed = false;
    let reservationCleanupSucceeded = false;
    const failPrepared = async (messageId: string) => {
      reservationFailed = true;
      await this.dependencies.admission.failPrepared(messageId, lease);
      reservationCleanupSucceeded = true;
    };
    const stopChangedTurn = async (sendRefused = false) => {
      const latest =
        await this.dependencies.conversation.getTurnState(conversationId);
      if (!ownsTurnLease(latest, lease)) {
        this.logger.info("whatsapp.turn.lease_lost", {
          conversationId,
          observedVersion,
          latestInboundVersion: latest.inboundVersion,
        });
        await enqueueNewerTurn(latest);
        return;
      }
      if (latest.inboundVersion !== observedVersion) {
        if (
          admission &&
          (!providerSendAttempted || sendRefused) &&
          !reservationFailed
        )
          await failPrepared(admission.messageId);
        await this.dependencies.conversation.releaseTurn(lease);
        await enqueueNewerTurn(latest);
        return;
      }
      await deferOwnedTurn("processing-lease-expired", 0);
    };
    const deferAgentDelivery = async (
      delivery: OutboundAdmissionResult,
      multipart: boolean,
    ): Promise<boolean> => {
      if (
        delivery.kind === "suppressed" &&
        delivery.reason === "turn-lease-lost"
      ) {
        await stopChangedTurn(true);
        return true;
      }
      const disposition = agentResponseRetryDisposition(delivery, multipart);
      if (disposition === null || delivery.kind !== "suppressed") return false;
      await deferOwnedTurn(
        delivery.deliveryOutcome?.reasonCode ?? delivery.reason,
        disposition === "immediate" ? 0 : undefined,
      );
      return true;
    };
    const sendPreparedText = async (
      input: Admitted & {
        to: string;
        text: string;
        prepareRecoveryFooter?: true;
        recoveryShopHeader?: RecoveryShopHeaderReceipt;
        productContextUpdate?: CommerceConversationProductContext;
        agentTextReplay?: import("./conversation-delivery-plan.js").AgentTextReplayIdentity;
        compositeReceipt?: import("./recovery-multipart/composite.js").CompositeReceipt;
        commonLayout?: import("./recovery-multipart/common-layout.js").CommonLayoutReceipt;
        multipartPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").RecoveryCompositeMultipartDeliveryPlanV2;
        brandMediaPolicy?: import("./conversation-brand-media.js").BrandMediaPolicyRef;
        deliveryPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").ConversationMediaDeliveryPlan;
        presentationReceipt?: import("./conversation-delivery-plan.js").ConversationDeliveryReceipt;
      },
    ): Promise<OutboundAdmissionResult> => {
      if (!(await checkControl("before-provider", input.shopId))) {
        await failPrepared(input.messageId);
        return { kind: "suppressed", reason: "conversation-invalid" } as const;
      }
      providerSendAttempted = true;
      if (
        (input.deliveryPlan || input.multipartPlan) &&
        !this.dependencies.admission.sendPreparedConversation
      ) {
        await failPrepared(input.messageId);
        return { kind: "suppressed", reason: "conversation-invalid" } as const;
      }
      const sender =
        input.deliveryPlan || input.multipartPlan
          ? this.dependencies.admission.sendPreparedConversation!.bind(
              this.dependencies.admission,
            )
          : this.dependencies.admission.sendPreparedText.bind(
              this.dependencies.admission,
            );
      return sender({
        ...input,
        ...(controlRevision === undefined
          ? {}
          : { expectedControlRevision: controlRevision }),
        expectedInboundVersion: observedVersion,
        turnLease: lease,
      });
    };

    try {
      if (
        this.dependencies.currentRouteActive &&
        !(await this.dependencies.currentRouteActive(conversationId))
      ) {
        await completeOwnedTurn();
        return;
      }
      if (this.dependencies.moderation) {
        const gate = await this.dependencies.moderation.moderatePending(
          conversationId,
          state.pendingTurnStartedAt as Date,
          new Date(leaseExpiresAt),
        );
        if (gate === "retry") {
          if (!(await this.dependencies.conversation.releaseTurn(lease)))
            return;
          await this.schedule(
            conversationId,
            observedVersion,
            2_000,
            activeJob,
          );
          return;
        }
        if (gate === "suppressed") {
          this.logger.info("whatsapp.turn.moderation.suppressed", {
            conversationId,
            observedVersion,
            reason: "current-objective-not-allowed",
          });
          await completeOwnedTurn();
          return;
        }
      }
      const loaded = await this.dependencies.loadTurn(
        conversationId,
        state.pendingTurnStartedAt as Date,
      );

      this.logger.debug("whatsapp.turn.context_loaded", {
        conversationId,
        observedVersion,
        conversationType: loaded.conversationType,
        checkoutRecoveryId: loaded.checkoutRecoveryId,
        handledWithoutAgent: loaded.handledWithoutAgent === true,
        clarificationRequired: Boolean(loaded.clarificationText),
        shopUnavailable: loaded.shopUnavailable === true,
      });

      if (!(await checkControl("before-agent", loaded.shopId))) {
        await completeOwnedTurn();
        return;
      }

      if (loaded.shopUnavailable) {
        if (temporaryShopDenial(loaded.shopUnavailableReason)) {
          await deferOwnedTurn(loaded.shopUnavailableReason);
          return;
        }
        await completeOwnedTurn(false);
        this.logger.debug("whatsapp.turn.completed", {
          conversationId,
          observedVersion,
          outcome: "shop-unavailable",
        });
        return;
      }

      if (loaded.checkoutRecoveryId !== null && controlRevision === undefined) {
        await completeOwnedTurn();
        return;
      }

      const abuse = await this.dependencies.abuseAdmission.admitSettledTurn({
        conversationId,
        observedVersion,
        shopId: loaded.shopId,
        customerPhone: loaded.customerPhone,
        conversationType: loaded.conversationType,
        hasReplyContext: loaded.hasReplyContext,
        checkoutRecoveryId: loaded.checkoutRecoveryId,
      });
      if (abuse.kind !== "allowed") {
        if (abuse.reason === "LIMITER_UNAVAILABLE") {
          await deferOwnedTurn(abuse.reason);
          return;
        }
        this.logger.debug("whatsapp.turn.suppressed", {
          conversationId,
          observedVersion,
          reason: abuse.reason,
        });
        await completeOwnedTurn();
        return;
      }

      if (
        await this.dependencies.conversation.hasChanged(
          lease,
          this.now().getTime(),
        )
      ) {
        await stopChangedTurn();
        return;
      }

      if (!(await checkControl("before-agent", loaded.shopId))) {
        await completeOwnedTurn();
        return;
      }

      if (loaded.handledWithoutAgent) {
        await completeOwnedTurn();
        this.logger.debug("whatsapp.turn.completed", {
          conversationId,
          observedVersion,
          outcome: "handled-without-agent",
        });
        return;
      }

      if (loaded.clarificationText) {
        const clarification = await this.dependencies.admission.reserve({
          shopId: loaded.shopId,
          conversationId,
          idempotencyKey: `clarification:${conversationId}:${observedVersion}`,
          senderType: "AGENT",
          content: loaded.clarificationText,
          clarification: true,
          turnLease: lease,
        });
        if (clarification.kind !== "admitted") {
          if (clarification.reason === "turn-lease-lost") {
            await stopChangedTurn();
            return;
          }
          if (temporaryAgentReservationRefusal(clarification)) {
            await deferOwnedTurn(clarification.reason);
            return;
          }
          const confirmed =
            clarification.reason === "duplicate" &&
            (await this.dependencies.admission.hasConfirmedAgentTurnReceipt?.({
              shopId: loaded.shopId,
              conversationId,
              observedVersion,
              purpose: "clarification",
            }));
          if (clarification.reason === "duplicate" && !confirmed) {
            await deferOwnedTurn("clarification-receipt-unconfirmed");
            return;
          }
          await completeOwnedTurn();
          this.logger.debug("whatsapp.turn.completed", {
            conversationId,
            observedVersion,
            outcome: confirmed
              ? "clarification-sent"
              : "clarification-suppressed",
          });
          return;
        }
        admission = clarification;
        if (!(await checkControl("after-await", loaded.shopId))) {
          await failPrepared(clarification.messageId);
          await completeOwnedTurn();
          return;
        }
        const delivery = await sendPreparedText({
          ...clarification,
          to: loaded.to,
          text: loaded.clarificationText,
          prepareRecoveryFooter: true,
        });
        if (
          delivery.kind === "suppressed" &&
          (delivery.reason === "duplicate" ||
            delivery.deliveryOutcome?.disposition === "RECONCILE")
        ) {
          await deferOwnedTurn("clarification-receipt-unconfirmed");
          return;
        }
        if (await deferAgentDelivery(delivery, false)) return;
        await completeOwnedTurn();
        this.logger.debug("whatsapp.turn.completed", {
          conversationId,
          observedVersion,
          outcome:
            delivery.kind === "suppressed"
              ? "clarification-suppressed"
              : delivery.deliveryState === "pending"
                ? "clarification-pending"
                : "clarification-sent",
        });
        return;
      }

      const eligibilityNow = this.now().getTime();
      const eligibleAt = resolveEligibleAt({
        pendingAiNotBeforeAt: state.pendingAiNotBeforeAt,
        lastInboundAt:
          state.lastInboundAt ?? (state.pendingTurnStartedAt as Date),
        pendingTurnStartedAt: state.pendingTurnStartedAt as Date,
        quietMs: currentConversationRuntimeConfig(this.runtimeConfig)
          .conversationQuietWindowMs,
        maxMs: currentConversationRuntimeConfig(this.runtimeConfig)
          .conversationMaxSettleWindowMs,
      });
      const eligibilityDelay = Math.max(0, eligibleAt - eligibilityNow);
      if (eligibilityDelay > 0) {
        if (!(await this.dependencies.conversation.releaseTurn(lease))) return;
        await this.schedule(
          conversationId,
          observedVersion,
          eligibilityDelay,
          activeJob,
        );
        return;
      }

      const reserved = await this.dependencies.admission.reserve({
        shopId: loaded.shopId,
        conversationId,
        idempotencyKey: `agent:${conversationId}:${observedVersion}`,
        senderType: "AGENT",
        turnLease: lease,
        ...(loaded.checkoutRecoveryId && controlRevision !== undefined
          ? {
              continuation: {
                expectedControlRevision: controlRevision,
                expectedInboundVersion: observedVersion,
              },
            }
          : {}),
      });
      if (reserved.kind !== "admitted") {
        if (reserved.reason === "turn-lease-lost") {
          await stopChangedTurn();
          return;
        }
        if (temporaryAgentReservationRefusal(reserved)) {
          await deferOwnedTurn(reserved.reason);
          return;
        }
        if (reserved.reason === "duplicate") {
          const identity = {
            shopId: loaded.shopId,
            conversationId,
            observedVersion,
          };
          let confirmed =
            await this.dependencies.admission.hasConfirmedAgentTurnReceipt?.(
              identity,
            );
          if (!confirmed) {
            const revision = controlRevision ?? state.controlRevision;
            if (
              state.controlMode === "AI" &&
              Number.isSafeInteger(revision) &&
              this.dependencies.admission.resumePreparedAgentTurn &&
              (await checkControl("before-provider", loaded.shopId)) &&
              !(await this.dependencies.conversation.hasChanged(
                lease,
                this.now().getTime(),
              ))
            ) {
              providerSendAttempted = true;
              const resumed =
                await this.dependencies.admission.resumePreparedAgentTurn({
                  ...identity,
                  expectedControlRevision: revision,
                  claimedAt: lease.claimedAt,
                  checkoutRecoveryId: loaded.checkoutRecoveryId,
                  to: loaded.to,
                });
              confirmed =
                await this.dependencies.admission.hasConfirmedAgentTurnReceipt?.(
                  identity,
                );
              if (
                resumed?.kind === "suppressed" &&
                resumed.reason === "turn-lease-lost"
              ) {
                await stopChangedTurn();
                return;
              }
              if (
                !confirmed &&
                resumed?.kind === "suppressed" &&
                resumed.deliveryOutcome?.providerDispatchState ===
                  "NOT_DISPATCHED" &&
                (resumed.deliveryOutcome.disposition === "PROHIBITED" ||
                  resumed.deliveryOutcome.disposition === "SUPERSEDED")
              ) {
                await completeOwnedTurn();
                return;
              }
              if (!confirmed) {
                await deferOwnedTurn(
                  resumed?.deliveryOutcome?.reasonCode ??
                    "agent-admission-receipt-unconfirmed",
                );
                return;
              }
            } else {
              await deferOwnedTurn("agent-admission-receipt-unconfirmed");
              return;
            }
          }
        }
        await completeOwnedTurn();
        this.logger.debug("whatsapp.turn.completed", {
          conversationId,
          observedVersion,
          outcome: "outbound-admission-suppressed",
        });
        return;
      }
      admission = reserved;
      if (reserved.replayPreparedReply) {
        // Delivery reads the frozen body and presentation from the reserved row.
        const resumed = await sendPreparedText({
          ...reserved,
          to: loaded.to,
          text: "",
        });
        if (!(await deferAgentDelivery(resumed, false)))
          await completeOwnedTurn();
        return;
      }

      if (!(await checkControl("after-await", loaded.shopId))) {
        await failPrepared(reserved.messageId);
        await completeOwnedTurn();
        return;
      }

      this.logger.debug("whatsapp.turn.agent_started", {
        conversationId,
        observedVersion,
      });

      type GenerationOutcome =
        | { kind: "agent"; result: TResult }
        | { kind: "fallback"; fallback: AiFailureFallback };
      let terminalDelivery: OutboundAdmissionResult | undefined;
      const result = await runCommerceAgentAfterAdmission<
        TContext,
        GenerationOutcome
      >({
        admission: reserved,
        to: loaded.to,
        context: loaded.context as TContext,
        runAgent: async (context) => {
          const deadlineAt = resolvedBudget
            ? recoveryReplyGenerationDeadlineAt(
                now.getTime(),
                resolvedBudget.deadlineMs,
              )
            : leaseExpiresAt - RECOVERY_REPLY_DELIVERY_RESERVE_MS;
          if (
            this.dependencies.prepareFailureFallback &&
            this.now().getTime() >= deadlineAt
          )
            throw new GenerationBudgetTimeout();
          return {
            kind: "agent",
            result: await this.dependencies.runAgent(context, {
              lease,
              ...(this.dependencies.prepareFailureFallback || resolvedBudget
                ? { deadlineAt }
                : {}),
              ...(resolvedBudget ? { resolvedBudget } : {}),
            }),
          };
        },
        recoverGenerationFailure: async (error) => {
          const mode = mcpReplyFallbackMode(error);
          if (
            !eligibleGenerationFailure(error) ||
            !this.dependencies.prepareFailureFallback ||
            leaseExpiresAt - this.now().getTime() <
              AI_FAILURE_MIN_PREPARATION_SEND_MS ||
            !(await checkControl("after-await", loaded.shopId)) ||
            (await this.dependencies.conversation.hasChanged(
              lease,
              this.now().getTime(),
            ))
          )
            return undefined;
          this.logger.warn("whatsapp.turn.agent_generation_failed", {
            conversationId,
            observedVersion,
            ...(error instanceof CommerceHostError && error.diagnostic
              ? {
                  stage: error.diagnostic.stage,
                  reasonCode: error.diagnostic.reasonCode,
                }
              : {}),
            failureKind:
              error instanceof GenerationBudgetTimeout
                ? "generation-child-timeout"
                : "commerce-host-generation-failure",
            errorCode:
              error instanceof CommerceHostError &&
              [
                "INVALID_FINAL",
                "BUDGET_EXHAUSTED",
                "UNAVAILABLE",
                "DEADLINE",
                "TOOL_ERROR",
                "MODEL_ERROR",
              ].includes(error.code)
                ? error.code
                : "OTHER_GENERATION_FAILURE",
          });
          let fallback: AiFailureFallback | null;
          try {
            fallback = await this.dependencies.prepareFailureFallback({
              conversationId,
              shopId: loaded.shopId,
              checkoutRecoveryId: loaded.checkoutRecoveryId,
              inboundVersion: observedVersion,
              deadlineAt: leaseExpiresAt,
              ...(mode ? { mode } : {}),
            });
          } catch (preparationError) {
            this.logger.error("whatsapp.turn.fallback_preparation_failed", {
              conversationId,
              observedVersion,
              reason: "preparation-error",
              errorKind:
                preparationError instanceof Error ? "error" : "non-error",
            });
            throw preparationError;
          }
          if (
            !fallback ||
            leaseExpiresAt - this.now().getTime() <
              AI_FAILURE_MIN_PREPARATION_SEND_MS
          ) {
            this.logger.warn("whatsapp.turn.fallback_refused", {
              conversationId,
              observedVersion,
              reason: fallback
                ? "original-budget-exhausted"
                : "saved-context-unavailable",
            });
            return undefined;
          }
          return { kind: "fallback", fallback };
        },
        sendPreparedText: async (input) => {
          const delivery = await sendPreparedText(input);
          terminalDelivery = delivery;
          return delivery;
        },
        failPrepared,
      });
      if (result === null) {
        if (
          terminalDelivery &&
          (await deferAgentDelivery(terminalDelivery, false))
        )
          return;
        await completeOwnedTurn();
        this.logger.debug("whatsapp.turn.completed", {
          conversationId,
          observedVersion,
          outcome: "terminal-admission-response",
        });
        return;
      }

      if (!(await checkControl("after-await", loaded.shopId))) {
        await failPrepared(reserved.messageId);
        await completeOwnedTurn();
        return;
      }

      const isFallback = result.kind === "fallback";
      const agentResult: ReturnType<
        ConversationTurnProcessorDependencies<TContext, TResult>["getResult"]
      > =
        result.kind === "agent"
          ? this.dependencies.getResult(result.result)
          : {
              replyText: result.fallback.replyText,
              detectedLanguageTag: null,
              detectedLanguageConfidence: null,
            };

      this.logger.debug(
        isFallback
          ? "whatsapp.turn.fallback_prepared"
          : "whatsapp.turn.agent_completed",
        {
          conversationId,
          observedVersion,
        },
      );

      if (
        await this.dependencies.conversation.hasChanged(
          lease,
          this.now().getTime(),
        )
      ) {
        await stopChangedTurn();
        return;
      }

      if (!isFallback)
        await this.dependencies.conversation.applyDetectedLanguage({
          lease,
          message: loaded.languageMessage,
          detectedLanguageTag: agentResult.detectedLanguageTag,
          detectedLanguageConfidence: agentResult.detectedLanguageConfidence,
        });
      if (!(await checkControl("after-await", loaded.shopId))) {
        await failPrepared(reserved.messageId);
        await completeOwnedTurn();
        return;
      }

      const recoveryLanguageFallbackRecipient =
        !isFallback &&
        loaded.checkoutRecoveryId &&
        !supportedOutreachLocale(
          conversationLanguageService.evaluateDetectedLanguage({
            currentLanguageTag: null,
            currentLanguageSource: null,
            message: loaded.languageMessage,
            detectedLanguageTag: agentResult.detectedLanguageTag,
            detectedLanguageConfidence: agentResult.detectedLanguageConfidence,
          }).languageTag,
        )
          ? loaded.to
          : undefined;

      // Compose exactly once for this reserved outbound message. The original
      // model result is unchanged, and only the composed customer-visible text
      // enters the existing durable preparation / whole-message moderation /
      // final provider permit in sendPreparedText.
      const composed = await composeAiOutbound(this.dependencies.aiWrapper, {
        conversationId,
        messageId: reserved.messageId,
        generatedResponse: agentResult.replyText,
        ...(isFallback && result.fallback.findBasketPhoto
          ? { findBasketPhoto: result.fallback.findBasketPhoto }
          : {}),
        ...(recoveryLanguageFallbackRecipient
          ? { recoveryLanguageFallbackRecipient }
          : {}),
        mediaDeadlineAt: Math.min(
          leaseExpiresAt -
            (isFallback ? AI_FAILURE_MIN_PREPARATION_SEND_MS : 0),
          agentResult.commercePresentation?.deadlineAt ?? Infinity,
        ),
        ...(agentResult.commercePresentation
          ? { commercePresentation: agentResult.commercePresentation }
          : {}),
        ...(agentResult.hostComposedReplyCandidates
          ? {
              hostComposedReplyCandidates:
                agentResult.hostComposedReplyCandidates,
            }
          : {}),
      });
      if (agentResult.commercePresentation?.signal?.aborted) {
        await failPrepared(reserved.messageId);
        await completeOwnedTurn();
        return;
      }
      if (composed.kind === "refused") {
        this.logger.warn("whatsapp.turn.ai_wrapper_refused", {
          conversationId,
          observedVersion,
          messageId: reserved.messageId,
          reason: composed.reason,
        });
        await failPrepared(reserved.messageId);
        await completeOwnedTurn();
        return;
      }
      if (composed.wrapper) {
        this.logger.info("whatsapp.turn.ai_wrapper_composed", {
          conversationId,
          observedVersion,
          messageId: reserved.messageId,
          wrapperDefinitionId: composed.wrapper.wrapperDefinitionId,
          localeId: composed.wrapper.localeId,
          contentHash: composed.wrapper.contentHash,
          slotEditVersion: composed.wrapper.slotEditVersion,
          applicationKey: composed.wrapper.applicationKey,
          replayed: composed.wrapper.replayed,
        });
      }

      // The BG005 database projection is asynchronous. A customer fragment or
      // takeover during rendering must not revive this obsolete response.
      if (!(await checkControl("after-await", loaded.shopId))) {
        await failPrepared(reserved.messageId);
        await completeOwnedTurn();
        return;
      }
      if (
        await this.dependencies.conversation.hasChanged(
          lease,
          this.now().getTime(),
        )
      ) {
        await stopChangedTurn();
        return;
      }

      // Carry the proposed snapshot only. The final permit transaction commits it
      // after moderation/control checks, atomically with durable message admission.
      const stagedProductContext =
        composed.basketPhoto && agentResult.commercePresentation?.envelope.answerKind === "ANSWER"
          ? mergeBasketPhotoProductContext(
              agentResult.productContextUpdate ?? agentResult.commercePresentation.priorProductContext,
              composed.basketPhoto,
              conversationId,
              this.now(),
            )
          : agentResult.productContextUpdate;
      const productContextUpdate =
        stagedProductContext &&
        agentResult.commercePresentation &&
        !composed.wrapper?.replayed
          ? composed.presentedPairs
            ? presentedProductContext(
                stagedProductContext,
                composed.presentedPairs,
                this.now(),
              )
            : stagedProductContext
          : undefined;

      const agentTextReplay:
        | import("./conversation-delivery-plan.js").AgentTextReplayIdentity
        | undefined =
        !composed.commonLayout &&
        !composed.multipartPlan &&
        this.dependencies.admission.resumePreparedAgentTurn &&
        (loaded.checkoutRecoveryId
          ? !!composed.recoveryShopHeader
          : !productContextUpdate &&
            !composed.presentedPairs?.length &&
            !composed.recoveryShopHeader &&
            (!composed.deliveryPlan ||
              composed.deliveryPlan.kind === "TEXT")) &&
        state.controlMode === "AI" &&
        Number.isSafeInteger(controlRevision ?? state.controlRevision)
          ? {
              ...(loaded.checkoutRecoveryId && composed.recoveryShopHeader
                ? {
                    recoveryId: loaded.checkoutRecoveryId,
                    evidence: {
                      checkoutUrl: composed.recoveryCheckoutUrl ?? null,
                      header: composed.recoveryShopHeader,
                      productContextUpdate: productContextUpdate ?? null,
                      wrapper: composed.wrapper
                        ? {
                            applicationKey: composed.wrapper.applicationKey,
                            wrapperDefinitionId:
                              composed.wrapper.wrapperDefinitionId,
                            localeId: composed.wrapper.localeId,
                            contentHash: composed.wrapper.contentHash,
                            responseDigest: composed.wrapper.responseDigest,
                            slotEditVersion: composed.wrapper.slotEditVersion,
                            bindsPlan: composed.deliveryPlan !== undefined,
                          }
                        : null,
                    },
                  }
                : { recoveryId: null }),
              recipientDigest: agentTextRecipientDigest(loaded.to),
              receipt: {
                shopId: loaded.shopId,
                conversationId,
                messageId: reserved.messageId,
                inboundVersion: observedVersion,
                controlRevision: controlRevision ?? state.controlRevision,
                firstPair: composed.presentedPairs?.[0] ?? null,
              },
            }
          : undefined;
      const deliveryResult = await sendPreparedText({
        ...reserved,
        to: loaded.to,
        text: composed.text,
        ...(composed.recoveryShopHeader
          ? { recoveryShopHeader: composed.recoveryShopHeader }
          : {}),
        ...(composed.commonLayout
          ? {
              commonLayout: composed.commonLayout,
              multipartPlan: composed.multipartPlan,
              ...(composed.compositeReceipt
                ? { compositeReceipt: composed.compositeReceipt }
                : {}),
              presentationReceipt: {
                shopId: loaded.shopId,
                conversationId,
                messageId: reserved.messageId,
                inboundVersion: observedVersion,
                controlRevision:
                  agentTextReplay?.receipt.controlRevision ??
                  controlRevision ??
                  -1,
                firstPair: composed.presentedPairs?.[0] ?? null,
                ...(composed.multipartPlan?.parts.some(
                  ({ role, plan }) =>
                    role === "PRODUCT" ||
                    (plan.kind === "CTA_URL" && Boolean(plan.image)),
                ) &&
                composed.presentedPairs
                  ? { productPairs: composed.presentedPairs }
                  : {}),
              },
            }
          : {}),
        ...(composed.brandMediaPolicy
          ? { brandMediaPolicy: composed.brandMediaPolicy }
          : {}),
        ...(composed.deliveryPlan
          ? {
              deliveryPlan: composed.deliveryPlan,
              presentationReceipt: {
                shopId: loaded.shopId,
                conversationId,
                messageId: reserved.messageId,
                inboundVersion: observedVersion,
                controlRevision:
                  agentTextReplay?.receipt.controlRevision ??
                  controlRevision ??
                  -1,
                firstPair: composed.presentedPairs?.[0] ?? null,
              },
            }
          : {}),
        ...(productContextUpdate ? { productContextUpdate } : {}),
        ...(agentTextReplay ? { agentTextReplay } : {}),
      });
      if (
        agentTextReplay &&
        deliveryResult.kind === "suppressed" &&
        (deliveryResult.reason === "duplicate" ||
          deliveryResult.deliveryOutcome?.disposition === "RECONCILE") &&
        !(await this.dependencies.admission.hasConfirmedAgentTurnReceipt?.({
          shopId: loaded.shopId,
          conversationId,
          observedVersion,
        }))
      ) {
        await deferOwnedTurn("agent-admission-receipt-unconfirmed");
        return;
      }
      if (
        await deferAgentDelivery(
          deliveryResult,
          Boolean(composed.multipartPlan || composed.commonLayout),
        )
      )
        return;
      await completeOwnedTurn();
      this.logger.debug("whatsapp.turn.completed", {
        conversationId,
        observedVersion,
        outcome: `${isFallback ? "fallback" : "agent"}-response-${deliveryResult.kind === "suppressed" ? "suppressed" : deliveryResult.deliveryState === "pending" ? "pending" : "sent"}`,
        ...(deliveryResult.kind === "suppressed"
          ? { reason: deliveryResult.reason }
          : {}),
      });
    } catch (error) {
      if (error instanceof DelayedError) throw error;
      if (
        this.now().getTime() >= leaseExpiresAt ||
        (error instanceof CommerceHostError && error.code === "STALE_TURN")
      ) {
        await stopChangedTurn();
        return;
      }
      this.logger.error("whatsapp.turn.processing_failed", {
        conversationId,
        observedVersion,
        ...boundedError(error),
        errorMessage: error instanceof Error ? error.message : String(error),
        error: error,
      });
      if (admission && !providerSendAttempted && !reservationFailed) {
        try {
          await failPrepared(admission.messageId);
        } catch (cleanupError) {
          this.logger.error("whatsapp.turn.cleanup_failed", {
            conversationId,
            observedVersion,
            ...boundedError(cleanupError),
            errorMessage:
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError),
            error: cleanupError,
          });
          await this.dependencies.conversation.releaseTurn(lease);
          throw new AggregateError(
            [error, cleanupError],
            "AI_TURN_CLEANUP_FAILED",
            { cause: cleanupError },
          );
        }
      }
      // A terminal host refusal cannot improve by replaying the same inbound.
      // The agent admission helper may already have cleaned up its reservation;
      // require confirmed cleanup, and never consume an uncertain provider send.
      if (
        error instanceof CommerceHostError &&
        !error.retryable &&
        !providerSendAttempted &&
        (!admission || reservationCleanupSucceeded)
      ) {
        try {
          await completeOwnedTurn();
        } catch (completionError) {
          await this.dependencies.conversation.releaseTurn(lease);
          throw new AggregateError(
            [error, completionError],
            "AI_TURN_TERMINAL_COMPLETION_FAILED",
            { cause: completionError },
          );
        }
        this.logger.warn("whatsapp.turn.terminal_failure", {
          conversationId,
          observedVersion,
          errorCode: error.code,
          outcome: "non-retryable-agent-failure",
        });
        return;
      }
      if (!leaseReleasedForDeferral) {
        await this.dependencies.conversation.releaseTurn(lease);
      }
      throw error;
    }
  }

  private async schedule(
    conversationId: string,
    observedVersion: number,
    delay: number,
    activeJob?: ActiveTurnJob,
  ): Promise<void> {
    const jobId = `conversation-turn__${conversationId}__${observedVersion}`;
    const boundedDelay = Math.max(0, delay);
    try {
      if (activeJob?.id === jobId) {
        await activeJob.moveToDelayed(
          Date.now() + boundedDelay,
          activeJob.token,
        );
        this.logger.debug("whatsapp.turn.rescheduled", {
          conversationId,
          observedVersion,
          jobId,
          delayMs: boundedDelay,
          schedulingMode: "active-job",
        });
        throw new DelayedError();
      }

      await this.dependencies.queue.add(
        "process-conversation-turn",
        { conversationId, observedVersion },
        {
          jobId,
          delay: boundedDelay,
          removeOnComplete: true,
        },
      );
      this.logger.debug("whatsapp.turn.scheduled", {
        conversationId,
        observedVersion,
        jobId,
        delayMs: boundedDelay,
        schedulingMode: "queue-add",
      });
    } catch (error) {
      if (error instanceof DelayedError) throw error;
      this.logger.error("whatsapp.turn.schedule_failed", {
        conversationId,
        observedVersion,
        jobId,
        delayMs: boundedDelay,
        ...boundedError(error),
        errorMessage: error instanceof Error ? error.message : String(error),
        error: error,
      });
      throw error;
    }
  }
}

function turnStaleReason(
  state: ConversationTurnState,
  observedVersion: number,
): "newer-version-exists" | "already-processed" | "no-pending-turn" | null {
  if (observedVersion < state.inboundVersion) return "newer-version-exists";
  if (observedVersion <= state.lastProcessedVersion) return "already-processed";
  if (state.pendingTurnStartedAt === null) return "no-pending-turn";
  return null;
}

function boundedError(error: unknown): {
  errorName: string;
  errorMessage: string;
} {
  if (error instanceof Error) {
    return {
      errorName: error.name.slice(0, 64),
      errorMessage: error.message,
    };
  }

  return {
    errorName: "UnknownError",
    errorMessage: String(error),
  };
}

function settleDelay(
  state: ConversationTurnState,
  now: number,
  runtimeConfig: Pick<
    BackgroundRuntimeConfigSnapshot,
    "conversationQuietWindowMs" | "conversationMaxSettleWindowMs"
  >,
): number {
  if (
    runtimeConfig.conversationMaxSettleWindowMs <
    runtimeConfig.conversationQuietWindowMs
  ) {
    throw new Error(
      "Invalid background runtime configuration: max settle window must be at least the quiet window.",
    );
  }
  const quietDeadline =
    (state.lastInboundAt?.getTime() ?? now) +
    runtimeConfig.conversationQuietWindowMs;
  const maximumDeadline =
    (state.pendingTurnStartedAt?.getTime() ?? now) +
    runtimeConfig.conversationMaxSettleWindowMs;
  return Math.max(0, Math.min(quietDeadline, maximumDeadline) - now);
}
