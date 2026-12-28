import {
  isCurrentTurnLease,
  ownsTurnLease,
  type ConversationTurnLease,
} from "../services/conversation-turn-lease.js";
import {
  captureRecoveryIdentityDecision,
  type RecoveryIdentityDecisionReceipt,
} from "./identity-terminal-presentation.js";
import { createRecoveryModel } from "./recovery-model.js";
import { makeRecoveryTerminalFinalizer } from "./recovery-terminal-finalizer.js";
import { structuredFinalizationInstructions } from "./structured-finalization-instructions.js";
import { createProductContextRepository } from "./product-context-repository.js";
import { PresentationVerificationError } from "./presentation.js";
import {
  PRODUCT_DISCOVERY_INSTRUCTION,
  shopVoiceInstruction,
} from "./product-discovery-instructions.js";
import { createRecoveryTools } from "./recovery-tools.js";
import { readRecoveryReplyExecutionLimits } from "../services/platform-configuration/consumers.js";
import { composeRecoveryResponse } from "./recovery-response.js";
import { recoveryReplyOfferAttempts } from "./recovery-reply-offers.js";
import { DETECTION_CONFIDENCE_THRESHOLD } from "../services/conversation-language.service.js";
import { recoveryReplyFallbackLocale } from "../services/recovery-template-integration/customer-outreach-locale.js";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import {
  prepareCurrentCustomerMessages,
  type CommerceCurrentCustomerMessages,
  CommerceTurnIdentitySchema,
  DEFAULT_COMMERCE_RUNNER_LIMITS,
  planCommerceVerificationBudget,
  verifyResponseContract,
} from "@modainteract/moda-interact-shared/commerce";
import {
  commerceDeadlineSignal,
  recoveryReplyGenerationDeadlineAt,
  resolveShopperReplyLanguage,
  resolvedShopperLanguageInstruction,
  runCommerceTurn,
  type CommerceModelInvoker,
} from "@modainteract/moda-interact-shared/commerce/runner";
import prisma from "../lib/db.js";
import { recoveryContactFirstName } from "../services/checkout-recovery/recovery-contact.js";
import type {
  CommerceAgentResult,
  RecoveryAgentContext,
} from "../agents/types.js";
import {
  CommerceHostError,
  CommerceMcpClient,
  mcpConfiguration,
  type McpConfiguration,
} from "./mcp-client.js";
import { hostDiagnostic, logCommerceHostFailure } from "./host-diagnostics.js";
import {
  digest,
  readGrant,
  persistGrant,
  validateRelease,
  manifestMatchesGrant,
} from "./grants.js";
import { RECOVERY_INSTRUCTIONS } from "./recovery-instructions.js";
import { loadRecommendationContext } from "./recommendations/context.js";
import { TurnRecommendationObservations } from "./recommendations/observations.js";
import { resolveModaConfigurationLocale } from "@modainteract/moda-interact-shared/internationalization";
import { resolveCommerceEnvironment } from "./model-environment.js";
import {
  resolveLiveBudget,
  LiveBudgetPolicyError,
  type ResolvedLiveBudget,
} from "./live-budget.js";
import {
  extractTrustedEvidence,
  TurnEvidenceRegistry,
  type EvidenceExtractor,
} from "./evidence.js";

export type HostDependencies = {
  model: CommerceModelInvoker;
  logger?: StructuredLogger;
  modelSelection?: {
    selectionSource: string;
    selectionShopId: string | null;
    merchantPricingPlanId: string | null;
    shopifyPlanHandle: string | null;
  };
  config?: McpConfiguration;
  signal?: AbortSignal;
  turnLease?: ConversationTurnLease;
  extractEvidence?: EvidenceExtractor;
  resolvedBudget?: ResolvedLiveBudget;
  /** Host test fixture only. Production resolves from the trusted Shop on each invocation. */
  resolvedBudgetForTest?: ResolvedLiveBudget;
};

export async function executeCommerceHost(
  context: RecoveryAgentContext,
  deps: HostDependencies,
): Promise<CommerceAgentResult> {
  try {
    return await execute(context, deps);
  } catch (error) {
    const failure =
      error instanceof CommerceHostError
        ? error
        : error instanceof PresentationVerificationError
          ? new CommerceHostError(
              error.code,
              false,
              hostDiagnostic(
                "presentation.verify",
                "HOST_PRESENTATION_REJECTED",
              ),
              error,
            )
          : error instanceof LiveBudgetPolicyError
            ? new CommerceHostError(
                "UNAVAILABLE",
                false,
                hostDiagnostic("host.lifecycle", "HOST_LIVE_POLICY_REJECTED"),
                error,
              )
            : deps.signal?.aborted
              ? new CommerceHostError(
                  "CANCELLED",
                  false,
                  hostDiagnostic("host.lifecycle", "HOST_CANCELLED"),
                  error,
                )
              : error instanceof Error && error.name === "TimeoutError"
                ? new CommerceHostError(
                    "DEADLINE",
                    true,
                    hostDiagnostic("host.lifecycle", "HOST_DEADLINE_EXCEEDED"),
                    error,
                  )
                : new CommerceHostError(
                    "UNAVAILABLE",
                    true,
                    hostDiagnostic(
                      "host.lifecycle",
                      "HOST_UNEXPECTED_FAILURE",
                      { cause: error },
                    ),
                    error,
                  );
    // This is an internal operational record only. No customer payload, raw
    // exception message, grant, credentials or MCP response is logged.
    try {
      const logger =
        deps.logger ??
        createLogger({
          serviceName: "moda-messaging-worker",
          environment: resolveCommerceEnvironment(),
        });
      logCommerceHostFailure(
        logger,
        failure.code,
        failure.retryable,
        failure.diagnostic ??
          hostDiagnostic("host.lifecycle", "HOST_UNEXPECTED_FAILURE"),
        {
          shopId: context.shopId,
          recoveryId: context.recovery.id,
          conversationId: context.conversation.conversationId,
          inboundVersion: context.conversation.version,
        },
        error,
      );
    } catch {
      /* Failure reporting must not modify the underlying outcome. */
    }
    throw failure;
  }
}
async function execute(
  context: RecoveryAgentContext,
  deps: HostDependencies,
): Promise<CommerceAgentResult> {
  const current = await prisma.conversation.findUnique({
    where: { id: context.conversation.conversationId },
    include: {
      checkoutRecovery: {
        include: {
          shop: {
            select: {
              id: true,
              domain: true,
              platform: true,
              defaultLanguageTag: true,
              brand: { select: { brandName: true } },
            },
          },
          customer: { select: { firstName: true } },
          outreachAttempts: recoveryReplyOfferAttempts,
        },
      },
    },
  });
  const recovery = current?.checkoutRecovery;
  if (!current)
    throw new CommerceHostError(
      "DENIED",
      false,
      hostDiagnostic("host.authorization", "HOST_CONVERSATION_MISSING"),
    );
  if (current.shopId && recovery && current.shopId !== recovery.shopId)
    throw new CommerceHostError(
      "DENIED",
      false,
      hostDiagnostic("host.authorization", "HOST_SHOP_ID_MISMATCH"),
    );
  if (!recovery)
    throw new CommerceHostError(
      "DENIED",
      false,
      hostDiagnostic("host.authorization", "HOST_RECOVERY_MISSING"),
    );
  if (recovery.id !== context.recovery.id)
    throw new CommerceHostError(
      "DENIED",
      false,
      hostDiagnostic("host.authorization", "HOST_RECOVERY_MISMATCH"),
    );
  if (["standalone", "product-only"].includes(recovery.id))
    throw new CommerceHostError(
      "DENIED",
      false,
      hostDiagnostic("host.authorization", "HOST_RECOVERY_UNSUPPORTED"),
    );
  if (recovery.shopId !== context.shopId)
    throw new CommerceHostError(
      "DENIED",
      false,
      hostDiagnostic("host.authorization", "HOST_SHOP_ID_MISMATCH"),
    );
  if (recovery.shop.domain !== context.shop)
    throw new CommerceHostError(
      "DENIED",
      false,
      hostDiagnostic("host.authorization", "HOST_SHOP_DOMAIN_MISMATCH"),
    );
  if (current.controlMode !== "AI")
    throw new CommerceHostError(
      "CANCELLED",
      false,
      hostDiagnostic("host.turn_state", "HOST_CANCELLED"),
    );
  const capturedControlRevision = current.controlRevision;
  if (
    current.inboundVersion !== context.conversation.version ||
    current.processingInboundVersion !== current.inboundVersion
  )
    throw new CommerceHostError(
      "STALE_TURN",
      false,
      hostDiagnostic("host.turn_state", "HOST_VERSION_STALE"),
    );
  if (!current.processingStartedAt)
    throw new CommerceHostError(
      "STALE_TURN",
      false,
      hostDiagnostic("host.turn_state", "HOST_PROCESSING_LEASE_MISSING"),
    );
  const lease = deps.turnLease ?? {
    conversationId: current.id,
    inboundVersion: current.inboundVersion,
    claimedAt: current.processingStartedAt,
  };
  if (lease.conversationId !== current.id || !ownsTurnLease(current, lease))
    throw processingLeaseReplaced();
  if (!isCurrentTurnLease(current, lease))
    throw new CommerceHostError(
      "STALE_TURN",
      false,
      hostDiagnostic("host.turn_state", "HOST_PROCESSING_LEASE_EXPIRED"),
    );
  let currentCustomerMessages: CommerceCurrentCustomerMessages;
  try {
    // Only the server-loaded current CUSTOMER/INBOUND window supplies objective.
    // Preserve exact roles/content; do not promote history or manufacture a fallback.
    currentCustomerMessages = prepareCurrentCustomerMessages(
      context.conversation.messages,
    );
  } catch {
    // Never retain the Zod cause: it may contain private current-message content.
    throw new CommerceHostError(
      "INVALID_INPUT",
      false,
      hostDiagnostic("host.turn_state", "HOST_CURRENT_CUSTOMER_INPUT_INVALID"),
    );
  }
  // Resolve LIVE policy once for this invocation, after trusted Shop and
  // processing-version checks. A later invocation may use updated policy;
  // no Redis key or persistent policy snapshot is created.
  let budget: ResolvedLiveBudget;
  try {
    const resolved = deps.resolvedBudget ?? deps.resolvedBudgetForTest;
    if (resolved) {
      budget = resolved;
      if (budget.environment !== resolveCommerceEnvironment())
        throw new LiveBudgetPolicyError("TEST_BUDGET_ENVIRONMENT_MISMATCH");
      if (
        budget.shopId !== recovery.shopId ||
        budget.conversationId !== current.id ||
        budget.recoveryId !== recovery.id ||
        budget.inboundVersion !== current.inboundVersion
      )
        throw new LiveBudgetPolicyError("TEST_BUDGET_IDENTITY_MISMATCH");
    } else {
      budget = await resolveLiveBudget({
        db: prisma,
        environment: resolveCommerceEnvironment(),
        shopId: recovery.shopId,
        conversationId: current.id,
        recoveryId: recovery.id,
        inboundVersion: current.inboundVersion,
      });
    }
  } catch (error) {
    if (error instanceof LiveBudgetPolicyError) {
      try {
        (
          deps.logger ??
          createLogger({
            serviceName: "moda-messaging-worker",
            environment: resolveCommerceEnvironment(),
          })
        ).error("commerce.turn.budget_rejected", {
          reasonCode: error.reasonCode,
          shopId: recovery.shopId,
          conversationId: current.id,
          inboundVersion: current.inboundVersion,
        });
      } catch {
        /* logging must not change the failure */
      }
    }
    throw error;
  }
  const replyLimits = deps.resolvedBudgetForTest
    ? DEFAULT_COMMERCE_RUNNER_LIMITS
    : await readRecoveryReplyExecutionLimits();
  const generationDeadlineAt = deps.resolvedBudget
    ? recoveryReplyGenerationDeadlineAt(lease.claimedAt.getTime(), budget.deadlineMs)
    : Date.now() + budget.deadlineMs;
  const signal = AbortSignal.any([
    commerceDeadlineSignal(Math.max(0, generationDeadlineAt - Date.now())),
    ...(deps.signal ? [deps.signal] : []),
  ]);
  const turn = CommerceTurnIdentitySchema.parse({
    contractVersion: "commerce.v1",
    shopId: recovery.shopId,
    checkoutRecoveryId: recovery.id,
    conversationId: current.id,
    inboundVersion: current.inboundVersion,
  });
  const logger =
    deps.logger ??
    createLogger({
      serviceName: "moda-messaging-worker",
      environment: resolveCommerceEnvironment(),
    });
  try {
    logger.info("commerce.turn.budget_resolved", {
      shopId: budget.shopId,
      conversationId: budget.conversationId,
      inboundVersion: budget.inboundVersion,
      environment: budget.environment,
      deadlineMs: budget.deadlineMs,
      outputTokens: budget.outputTokens,
      deadlineSource: budget.deadlineSource,
      outputTokenSource: budget.outputTokenSource,
      merchantPricingPlanId: budget.merchantPricingPlanId,
      policyEditVersions: budget.policyEditVersions,
      resolvedAt: budget.resolvedAt,
    });
  } catch {
    /* best-effort telemetry */
  }
  const productContext = await createProductContextRepository().read({
    shopId: turn.shopId,
    conversationId: turn.conversationId,
    now: Date.now(),
  });
  const config = deps.config ?? mcpConfiguration();
  let grant: Awaited<ReturnType<typeof readGrant>>;
  try {
    grant = await readGrant(turn);
  } catch (error) {
    if (error instanceof CommerceHostError && error.diagnostic) throw error;
    throw new CommerceHostError(
      error instanceof CommerceHostError ? error.code : "UNAVAILABLE",
      error instanceof CommerceHostError ? error.retryable : true,
      hostDiagnostic(
        "host.grant",
        error instanceof CommerceHostError && error.code === "DENIED"
          ? "HOST_AUTHORIZATION_DENIED"
          : "HOST_GRANT_READ_FAILED",
      ),
      error,
    );
  }
  if (!grant) {
    const resolver = new CommerceMcpClient(config, turn, signal);
    try {
      await resolver.connect();
      try {
        grant = await persistGrant(turn, await resolver.manifest());
      } catch (error) {
        if (error instanceof CommerceHostError && error.diagnostic) throw error;
        throw new CommerceHostError(
          error instanceof CommerceHostError ? error.code : "UNAVAILABLE",
          error instanceof CommerceHostError ? error.retryable : true,
          hostDiagnostic("host.grant", "HOST_GRANT_PERSIST_FAILED"),
          error,
        );
      }
    } finally {
      await resolver.close();
    }
  }
  const client = new CommerceMcpClient(config, turn, signal, grant);
  const evidence = new TurnEvidenceRegistry({
    turn,
    grantId: grant.id,
    releaseId: grant.releaseId,
  });
  const extractEvidence = deps.extractEvidence ?? extractTrustedEvidence;
  let currentDiscoveryAttempted = false;
  try {
    await client.connect();
    const manifest = await client.manifest();
    if (!manifestMatchesGrant(manifest, grant))
      throw new CommerceHostError(
        "INCOMPATIBLE_VERSION",
        false,
        hostDiagnostic("host.grant", "HOST_MANIFEST_GRANT_MISMATCH"),
      );
    try {
      await validateRelease(manifest);
    } catch (error) {
      if (error instanceof CommerceHostError && error.diagnostic) throw error;
      throw new CommerceHostError(
        error instanceof CommerceHostError ? error.code : "UNAVAILABLE",
        error instanceof CommerceHostError ? error.retryable : true,
        hostDiagnostic("host.release", "HOST_RELEASE_VALIDATION_FAILED"),
        error,
      );
    }
    let runnerHostFailure: CommerceHostError | undefined;
    let runnerOriginalError: unknown;
    const retain = (failure: CommerceHostError) => {
      runnerHostFailure = failure;
      return failure;
    };
    const observeMcp = async <T>(action: () => Promise<T>): Promise<T> => {
      try {
        return await action();
      } catch (error) {
        if (error instanceof CommerceHostError) retain(error);
        throw error;
      }
    };
    const preserveRunnerFailure = async <T>(
      action: () => Promise<T>,
    ): Promise<T> => {
      try {
        return await action();
      } catch (error) {
        if (error instanceof CommerceHostError) retain(error);
        else runnerOriginalError = error;
        throw error;
      }
    };
    const assertCurrent = async () => {
      if (deps.signal?.aborted)
        throw retain(
          new CommerceHostError(
            "CANCELLED",
            false,
            hostDiagnostic("host.lifecycle", "HOST_CANCELLED"),
          ),
        );
      signal.throwIfAborted();
      const state = await prisma.conversation
        .findUnique({
          where: { id: current.id },
          select: {
            inboundVersion: true,
            processingInboundVersion: true,
            processingStartedAt: true,
            processingLeaseExpiresAt: true,
            controlMode: true,
            controlRevision: true,
            languageTag: true,
            languageSource: true,
          },
        })
        .catch((error: unknown) => {
          throw retain(
            new CommerceHostError(
              "UNAVAILABLE",
              true,
              hostDiagnostic("host.turn_state", "HOST_STATE_LOOKUP_FAILED"),
              error,
            ),
          );
        });
      if (
        !state ||
        state.inboundVersion !== turn.inboundVersion ||
        state.processingInboundVersion !== turn.inboundVersion
      )
        throw retain(
          new CommerceHostError(
            "STALE_TURN",
            false,
            hostDiagnostic("host.turn_state", "HOST_VERSION_STALE"),
          ),
        );
      if (
        state.controlMode !== "AI" ||
        state.controlRevision !== capturedControlRevision
      )
        throw retain(
          new CommerceHostError(
            "CANCELLED",
            false,
            hostDiagnostic("host.turn_state", "HOST_CANCELLED"),
          ),
        );
      if (!state.processingStartedAt)
        throw retain(
          new CommerceHostError(
            "STALE_TURN",
            false,
            hostDiagnostic("host.turn_state", "HOST_PROCESSING_LEASE_MISSING"),
          ),
        );
      if (!ownsTurnLease(state, lease)) throw retain(processingLeaseReplaced());
      if (!isCurrentTurnLease(state, lease))
        throw retain(
          new CommerceHostError(
            "STALE_TURN",
            false,
            hostDiagnostic("host.turn_state", "HOST_PROCESSING_LEASE_EXPIRED"),
          ),
        );
      return state;
    };
    const recommendationContext = await loadRecommendationContext({
      recovery: recovery as typeof recovery & {
        shop: { platform: string; domain: string };
      },
      turn,
      grant,
      db: prisma,
      environment: resolveCommerceEnvironment(),
      signal,
      assertCurrent,
    });
    const recommendationObservations = new TurnRecommendationObservations({
      shopId: turn.shopId,
      provider: recommendationContext.provider,
      turn,
      grantId: grant.id,
      releaseId: grant.releaseId,
    });
    const { descriptors, available, toolNotGranted, tools } =
      createRecoveryTools({
        manifest,
        grant,
        client,
        signal,
        db: prisma,
        recommendationContext,
        recommendationObservations,
        logger,
        shopDomain: recovery.shop.domain,
        evidence,
        extractEvidence,
        assertCurrent,
        retain,
        observeMcp,
        preserveRunnerFailure,
        onCatalogueDiscovery: () => {
          currentDiscoveryAttempted = true;
        },
      });
    await available();
    const latestCustomerMessage = currentCustomerMessages.at(-1)?.content ?? "";
    const cheaperAlternatives =
      /\b(?:find|show|recommend|suggest)\b[^.!?]{0,160}\b(?:cheaper|cost less|lower[- ]priced)\b/iu.test(
        latestCustomerMessage,
      );
    const establishedLanguageTag = recoveryReplyFallbackLocale(
      current,
      context.customer?.phone,
      recovery.shop.defaultLanguageTag,
    );
    await assertCurrent();
    const replyLanguage = await resolveShopperReplyLanguage({
      message: latestCustomerMessage,
      fallback: {
        tag: establishedLanguageTag,
        source: current.languageSource === "CUSTOMER_EXPLICIT"
          ? "customer-explicit"
          : "platform-default",
      },
      model: deps.model,
      maxModelSteps: replyLimits.modelSteps,
      maxOutputTokens: budget.outputTokens,
      remainingMs: generationDeadlineAt - Date.now(),
      signal,
      classifyRecoveryObjective: true,
    });
    if (replyLanguage.modelStepsUsed) await assertCurrent();
    const fallbackLanguageTag = replyLanguage.language.tag ?? establishedLanguageTag;
    const explicitReply = replyLanguage.language.source === "customer-explicit";
    const language = { tag: fallbackLanguageTag, source: replyLanguage.language.source };
    if (replyLanguage.modelStepsUsed)
      logger.info("commerce.reply_language.resolved", {
        shopId: turn.shopId,
        conversationId: turn.conversationId,
        inboundVersion: turn.inboundVersion,
        languageTag: language.tag,
        languageSource: language.source,
        detectedLanguageConfidence: replyLanguage.detection?.confidence ?? null,
        objective: replyLanguage.objective?.kind ?? "UNCLASSIFIED",
      });
    const modelBridgeIdentifiers = {
      shopId: context.shopId,
      recoveryId: recovery.id,
      conversationId: current.id,
      inboundVersion: current.inboundVersion,
    };
    const finalizationInstructions = structuredFinalizationInstructions(
      verifyResponseContract(
        manifest.responseContract,
        manifest.responseContractHash,
        digest,
      ),
    );
    const identityDecisionState: {
      receipt: RecoveryIdentityDecisionReceipt | null;
    } = { receipt: null };
    let unsupportedShippingOmitted = false;
    const rawTerminalFinalizer = makeRecoveryTerminalFinalizer({
      responseContract: manifest.responseContract,
      responseContractHash: manifest.responseContractHash,
      digest,
      platform: recommendationContext.provider,
      locale: resolveModaConfigurationLocale(language.tag),
      onUnsupportedShippingOmitted: () => {
        unsupportedShippingOmitted = true;
      },
      onRejected: (reason, field, modelStep) => {
        logger.warn("commerce.response.terminal_rejected", {
          ...modelBridgeIdentifiers,
          modelStep,
          reason,
          field,
        });
      },
      hasEligibleEvidence: (ids) =>
        evidence.hasEligibleEvidence(ids, Date.now()),
    });
    const terminalFinalizer = rawTerminalFinalizer
      ? {
          ...rawTerminalFinalizer,
          project: (
            input: Parameters<typeof rawTerminalFinalizer.project>[0],
          ) => {
            unsupportedShippingOmitted = false;
            const decision = rawTerminalFinalizer.project(input);
            identityDecisionState.receipt = captureRecoveryIdentityDecision(
              input,
              decision,
              digest,
            );
            return decision;
          },
        }
      : null;
    const result = await runCommerceTurn({
      toolProtocol: "native",
      allowPartialToolResults: true,
      turn,
      productContext,
      platform: recommendationContext.provider,
      recoveryReply: {
        objective: replyLanguage.objective ?? null,
      },
      grant,
      manifest,
      signal,
      hostInstructions: [
        ...RECOVERY_INSTRUCTIONS,
        explicitReply
          ? `Reply entirely in ${fallbackLanguageTag}, the language explicitly selected by the customer. Leave both detection fields null.`
          : replyLanguage.locked
            ? resolvedShopperLanguageInstruction(fallbackLanguageTag)
          : `Use ${fallbackLanguageTag} for this reply. If the latest customer message clearly establishes a language and detection confidence is above ${DETECTION_CONFIDENCE_THRESHOLD * 100}%, use that language and report the detection. Otherwise keep ${fallbackLanguageTag} and leave both detection fields null.`,
        "When asked about stock for other options, distinguish verified variant availability from option names alone. For cheaper alternatives, verify currency and price against the selected item and include the verified product-page URL when available.",
        "Only include shipping selections or a shipping disposition when the latest request asks about shipping and the current shipping tool result supports the selection. Use product details for stock questions and select current exact variants, including the customer-selected variant when verified.",
        ...finalizationInstructions,
        PRODUCT_DISCOVERY_INSTRUCTION,
        recommendationContext.platformText,
        ...(recommendationContext.shopText
          ? [recommendationContext.shopText]
          : []),
        shopVoiceInstruction(recovery.shop.brand?.brandName),
      ],
      context: {
        recovery: {
          id: recovery.id,
          status: recovery.status,
          checkoutToken: recovery.checkoutToken,
          totalPrice: recovery.totalPrice?.toString() ?? null,
          completedAt: recovery.completedAt?.toISOString() ?? null,
        },
        customer: {
          firstName: recoveryContactFirstName(
            recovery.customer ? recovery.checkoutContactSnapshot : null,
            recovery.customer?.firstName ?? null,
            recovery.shop.platform,
          ),
        },
        conversationType: current.type,
        resolvedConversationLanguage: language.tag,
        ...(replyLanguage.objective?.productQuery
          ? { catalogueRequest: {
              subject: replyLanguage.objective.productSubject,
              query: replyLanguage.objective.productQuery,
            } }
          : {}),
        verifiedStoreDomain: recovery.shop.domain,
        commerceProvider: recommendationContext.provider,
        recoveryOfferMode: recommendationContext.policy.mode,
        authorisedDiscountIds:
          recommendationContext.policy.authorisedDiscountIds,
        basket: recommendationContext.basket,
      },
      currentCustomerMessages,
      history: context.conversation.history ?? [],
      language,
      budgets: {
        deadlineMs: Math.max(1, generationDeadlineAt - Date.now()),
        outputTokens: budget.outputTokens,
        toolExecutionTimeoutMs: await client.getRequestTimeoutMs(),
        modelSteps: replyLimits.modelSteps - replyLanguage.modelStepsUsed,
        remoteCalls: planCommerceVerificationBudget(replyLimits.remoteCalls)
          .discoveryCalls,
      },
      dependencies: {
        ...(terminalFinalizer ? { finalizeTerminal: terminalFinalizer } : {}),
        model: createRecoveryModel({
          model: deps.model,
          logger,
          modelBridgeIdentifiers,
          assertCurrent,
          preserveRunnerFailure,
          manifest,
          evidence,
        }),
        logger: logger.child({
          component: "commerce-agent-host",
          recoveryId: recovery.id,
          conversationId: current.id,
          modelSelectionSource: deps.modelSelection?.selectionSource ?? null,
          merchantPricingPlanId:
            deps.modelSelection?.merchantPricingPlanId ?? null,
          shopifyPlanHandle: deps.modelSelection?.shopifyPlanHandle ?? null,
        }),
        now: Date.now,
        digest,
        tools,
      },
    });
    if (!result.ok) {
      if (
        signal.aborted &&
        signal.reason instanceof Error &&
        signal.reason.name === "TimeoutError"
      )
        throw new CommerceHostError(
          "DEADLINE",
          true,
          hostDiagnostic("host.lifecycle", "HOST_DEADLINE_EXCEEDED"),
        );
      if (runnerHostFailure) {
        const source = runnerHostFailure.diagnostic;
        throw new CommerceHostError(
          runnerHostFailure.code,
          runnerHostFailure.retryable,
          source
            ? hostDiagnostic(source.stage, source.reasonCode, {
                ...(source.operation === undefined
                  ? {}
                  : { operation: source.operation }),
                ...(source.statusCode === undefined
                  ? {}
                  : { statusCode: source.statusCode }),
                cause: runnerHostFailure,
                ...(result.error.diagnostic
                  ? { runnerDiagnostic: result.error.diagnostic }
                  : {}),
              })
            : hostDiagnostic("host.runner_result", "HOST_RUNNER_FAILURE", {
                ...(result.error.diagnostic
                  ? { runnerDiagnostic: result.error.diagnostic }
                  : {}),
              }),
          runnerHostFailure,
          runnerHostFailure.sourceFailure,
        );
      }
      throw new CommerceHostError(
        result.error.code,
        result.error.retryable,
        hostDiagnostic("host.runner_result", "HOST_RUNNER_FAILURE", {
          ...(result.error.diagnostic
            ? { runnerDiagnostic: result.error.diagnostic }
            : {}),
        }),
        runnerOriginalError,
      );
    }
    signal.throwIfAborted();
    await assertCurrent();
    const reply = await composeRecoveryResponse({
      result,
      verification: {
        recovery,
        recommendationContext,
        recommendationObservations,
        assertCurrent,
        available,
        descriptors,
        toolNotGranted,
        client,
        signal,
        db: prisma,
        observeMcp,
        retain,
      },
      turn,
      logger,
      evidence,
      extractEvidence,
      productContext,
      latestCustomerMessage,
      fallbackLanguageTag,
      resolvedMessageLanguageTag: replyLanguage.locked ? fallbackLanguageTag : undefined,
      shopperLanguageDetection: replyLanguage.detection,
      explicitReply,
      currentLanguageTag: language.tag,
      cheaperAlternatives,
      currentDiscoveryAttempted,
      unsupportedShippingOmitted,
      identityReceipt: identityDecisionState.receipt,
      responseContractHash: manifest.responseContractHash,
      deadlineAt: generationDeadlineAt,
      maxRemoteCalls: replyLimits.remoteCalls,
      cancelled: () => deps.signal?.aborted === true,
    });
    signal.throwIfAborted();
    const leaseDeadlineAt = deps.resolvedBudget
      ? current.processingLeaseExpiresAt?.getTime()
      : undefined;
    if (leaseDeadlineAt !== undefined && reply.commercePresentation) {
      return {
        ...reply,
        commercePresentation: {
          ...reply.commercePresentation,
          deadlineAt: leaseDeadlineAt,
          signal: commerceDeadlineSignal(Math.max(0, leaseDeadlineAt - Date.now())),
        },
      };
    }
    return reply;
  } finally {
    await client.close();
  }
}

function processingLeaseReplaced(): CommerceHostError {
  return new CommerceHostError(
    "STALE_TURN",
    false,
    hostDiagnostic("host.turn_state", "HOST_PROCESSING_LEASE_REPLACED"),
  );
}
