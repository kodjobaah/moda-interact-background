import { originalInitialOutreachScope, type InitialOutreachScope } from "../initial-outreach-gate.service.js";
import { readDeliveryTimeout } from "../platform-configuration/delivery-timeouts.js";
import { InitialOutreachEvaluationResultSchema } from "@modainteract/moda-interact-shared/commerce/outreach";
import type { PrismaClient } from "@prisma/client";
import type { CommerceEnvironment } from "@modainteract/moda-interact-shared/commerce/model";
import {
  CommerceModelInvocationFailure,
  type CommerceModelInvoker,
} from "@modainteract/moda-interact-shared/commerce/runner";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import prisma from "../../lib/db.js";
import { CommerceHostError } from "../../commerce/mcp-client.js";
import { resolveLiveBudget } from "../../commerce/live-budget.js";
import {
  DEFAULT_MAX_MCP_CALLS,
  type InitialOutreachExecutionLimits,
} from "../../agents/initial-outreach-offer.graph.js";
import { runInitialOutreachOfferAgent } from "../../agents/initial-outreach-offer.agent.js";
import type { InitialOutreachAgentResult } from "../../agents/initial-outreach-offer.types.js";
import { createProductionCommerceModelInvoker } from "../../commerce/production-model.js";
import { readCanonicalCredentialKeyring } from "../../commerce/credential-keyring.js";
import { createOpenRouterCredentialResolver } from "../../commerce/openrouter-credential.js";
import { resolveCommerceEnvironment } from "../../commerce/model-environment.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { InitialOutreachAgentContextService } from "./initial-outreach-agent-context.service.js";
import { RecoveryOutreachMcpSelectorService } from "./recovery-outreach-mcp-selector.service.js";
import {
  CurrentOutreachOfferRevalidationService,
  type CurrentOutreachOfferAdmissionToken,
} from "./current-outreach-offer-revalidation.service.js";
import { CheckoutPriceReconciliationService } from "../recovery-pricing/checkout-price-reconciliation.service.js";
import type {
  ExactProductReader,
  RecoveryPricingState,
  TrustedRecoveryAttemptReader,
} from "../recovery-pricing/checkout-price-reconciliation.types.js";
import { readRecoveryExecutionPolicy } from "../platform-configuration/consumers.js";
import {
  RECOVERY_EXECUTION_DEFAULTS,
  type RecoveryExecutionPolicy,
} from "../platform-configuration/contracts.js";

const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

type ContextBuilder = Pick<InitialOutreachAgentContextService, "build">;

export class InitialOfferEnrichmentError extends Error {
  constructor(
    readonly trigger: "AI_UNAVAILABLE" | "MCP_UNAVAILABLE",
    cause: unknown,
  ) {
    super("Initial offer enrichment failed.", { cause });
    this.name = "InitialOfferEnrichmentError";
  }
}

/** A failed Commerce read is separate from cancellation of the outreach itself. */
export function isInitialOutreachMcpFailure(error: unknown): boolean {
  if (!(error instanceof CommerceHostError)) return false;
  if (error.code === "UNAVAILABLE" && error.retryable) return true;
  const { diagnostic } = error;
  if (!diagnostic) return false;
  return (
    diagnostic.stage.startsWith("mcp.") ||
    diagnostic.reasonCode === "CONFIG_URL_INVALID" ||
    diagnostic.reasonCode === "CONFIG_ENDPOINT_INVALID"
  );
}

function optionalAgentFailure(
  error: unknown,
): "AI_UNAVAILABLE" | "MCP_UNAVAILABLE" | null {
  if (isInitialOutreachMcpFailure(error)) return "MCP_UNAVAILABLE";
  if (
    error instanceof CommerceModelInvocationFailure &&
    error.diagnostic.stage === "model.invoke"
  ) {
    return "AI_UNAVAILABLE";
  }
  return null;
}

export type InitialOutreachOfferSelectionDependencies = Readonly<{
  db?: PrismaClient;
  environment?: CommerceEnvironment;
  contextBuilder?: ContextBuilder;
  modelInvoker?: CommerceModelInvoker;
  createSelector?: (input: {
    shopId: string;
    signal: AbortSignal;
    maxCalls?: number;
    maxProductDetailReads?: number;
    maxToolResultBytes?: number;
    initialOutreach?: InitialOutreachScope;
  }) => RecoveryOutreachMcpSelectorService;
  agent?: typeof runInitialOutreachOfferAgent;
  maxMcpCalls?: number;
  readExecutionPolicy?: () => Promise<RecoveryExecutionPolicy>;
  logger?: Pick<StructuredLogger, "info" | "warn" | "error">;
  revalidator?: Pick<
    CurrentOutreachOfferRevalidationService,
    "revalidateCurrentOutreachOffer" | "validateAdmission"
  >;
}>;

function createTrustedRecoveryAttemptReader(
  db: PrismaClient,
): TrustedRecoveryAttemptReader {
  return {
    async read(input): Promise<RecoveryPricingState | null> {
      const [recovery, attempt] = await Promise.all([
        db.checkoutRecovery.findFirst({
          where: { id: input.checkoutRecoveryId, shopId: input.shopId },
          select: {
            id: true,
            shopId: true,
            generation: true,
            currency: true,
            lineItems: true,
            shop: { select: { platform: true } },
            status: true,
          },
        }),
        db.recoveryOutreachAttempt.findFirst({
          where: {
            id: input.outreachAttemptId,
            checkoutRecoveryId: input.checkoutRecoveryId,
          },
          select: {
            id: true,
            checkoutRecoveryId: true,
            sequence: true,
            trigger: true,
            status: true,
            initiatedBy: true,
          },
        }),
      ]);
      return recovery && attempt
        ? {
            recovery: { ...recovery, platform: recovery.shop.platform },
            attempt,
          }
        : null;
    },
  };
}

function createExactProductReader(
  createSelector: NonNullable<
    InitialOutreachOfferSelectionDependencies["createSelector"]
  >,
  stage: "INITIAL" | "FOLLOW_UP",
): ExactProductReader {
  return {
    async read(input) {
      try {
        const selector = createSelector({
          shopId: input.shopId,
          signal: input.signal,
          ...(input.initialOutreach ? { initialOutreach: input.initialOutreach } : {}),
        });
        try {
          await selector.connect();
          await selector.tools();
          const result = await selector.call(
            "commerce_get_product",
            {
              productId: input.productId,
              variantId: input.variantId,
            },
            input.signal,
          );
          if (stage === "INITIAL" && result.status === "ERROR") {
            throw new CommerceHostError(result.code, result.retryable);
          }
          return result;
        } finally {
          await selector.close();
        }
      } catch (error) {
        if (stage !== "INITIAL") throw error;
        input.signal.throwIfAborted();
        // This boundary only reads MCP. A failure may lack host diagnostics.
        throw new InitialOfferEnrichmentError("MCP_UNAVAILABLE", error);
      }
    },
  };
}

export function productionContextBuilder(
  db: PrismaClient,
  environment: CommerceEnvironment,
  createSelector: NonNullable<
    InitialOutreachOfferSelectionDependencies["createSelector"]
  >,
  stage: "INITIAL" | "FOLLOW_UP" = "INITIAL",
): ContextBuilder {
  const prices = new CheckoutPriceReconciliationService({
    stage,
    recoveryAttemptReader: createTrustedRecoveryAttemptReader(db),
    productReader: createExactProductReader(createSelector, stage),
    environment,
    logger,
  });
  return new InitialOutreachAgentContextService({
    db,
    environment,
    stage,
    priceReconciliationService: prices,
  });
}

/** Composes current trusted context, BG016 source-price evidence and BG010's validated decision. */
export class InitialOutreachOfferSelectionService {
  private readonly db: PrismaClient;
  private readonly environment: CommerceEnvironment;
  private readonly usesLiveBudget: boolean;
  private contextBuilder: ContextBuilder | null;
  private readonly createSelector: NonNullable<
    InitialOutreachOfferSelectionDependencies["createSelector"]
  >;
  private readonly agent: typeof runInitialOutreachOfferAgent;
  private readonly maxMcpCallsOverride: number | undefined;
  private readonly readExecutionPolicy: () => Promise<RecoveryExecutionPolicy>;
  private readonly logger: Pick<StructuredLogger, "info" | "warn" | "error">;
  private revalidator: Pick<
    CurrentOutreachOfferRevalidationService,
    "revalidateCurrentOutreachOffer" | "validateAdmission"
  > | null;
  private credentialResolver: ReturnType<
    typeof createOpenRouterCredentialResolver
  > | null = null;

  constructor(dependencies: InitialOutreachOfferSelectionDependencies = {}) {
    this.db = dependencies.db ?? prisma;
    this.environment = dependencies.environment ?? resolveCommerceEnvironment();
    this.createSelector =
      dependencies.createSelector ??
      ((input) => new RecoveryOutreachMcpSelectorService(input));
    // An injected context supplies isolated fixtures. Caching the production
    // context builder must not change which budget policy applies.
    this.usesLiveBudget = dependencies.contextBuilder === undefined;
    this.contextBuilder = dependencies.contextBuilder ?? null;
    this.logger = dependencies.logger ?? logger;
    this.revalidator = dependencies.revalidator ?? null;
    this.agent = dependencies.agent ?? runInitialOutreachOfferAgent;
    this.maxMcpCallsOverride = dependencies.maxMcpCalls;
    this.readExecutionPolicy =
      dependencies.readExecutionPolicy ??
      (dependencies.contextBuilder
        ? async () => RECOVERY_EXECUTION_DEFAULTS
        : readRecoveryExecutionPolicy);
    this.injectedModelInvoker = dependencies.modelInvoker;
  }

  async resolve(
    input: Readonly<{
      shopId: string;
      checkoutRecoveryId: string;
      outreachAttemptId: string;
      signal?: AbortSignal;
    }>,
  ): Promise<
    Readonly<{
      result: InitialOutreachAgentResult;
      context: Awaited<ReturnType<ContextBuilder["build"]>>;
      currentContext: Awaited<ReturnType<ContextBuilder["build"]>>;
      signal: AbortSignal;
      admissionToken?: CurrentOutreachOfferAdmissionToken;
    }>
  > {
    const signal =
      input.signal ??
      AbortSignal.timeout(
        await readDeliveryTimeout("initialOfferSelectionTimeoutMs"),
      );
    const contextBuilder = this.getContextBuilder();
    const revalidator = this.getRevalidator();
    const context = await contextBuilder.build({
      shopId: input.shopId,
      checkoutRecoveryId: input.checkoutRecoveryId,
      outreachAttemptId: input.outreachAttemptId,
      signal,
    });
    const runtimePolicy = await this.readExecutionPolicy();
    const liveBudget = this.usesLiveBudget
      ? await resolveLiveBudget({
          db: this.db,
          environment: this.environment,
          shopId: input.shopId,
          conversationId: input.outreachAttemptId,
          recoveryId: input.checkoutRecoveryId,
          inboundVersion: context.basket.generation,
        })
      : null;
    const maxMcpCalls = Math.min(
      this.maxMcpCallsOverride ??
        liveBudget?.initialOutreachToolCalls ??
        runtimePolicy.initialOutreachToolCalls ??
        DEFAULT_MAX_MCP_CALLS,
      runtimePolicy.initialOutreachMaxToolCalls,
    );
    const maxProductDetailReads = Math.min(
      runtimePolicy.initialOutreachMaxProductDetailReads,
      maxMcpCalls,
    );
    const executionLimits: InitialOutreachExecutionLimits = {
      modelSteps: runtimePolicy.initialOutreachModelSteps,
      toolCalls: maxMcpCalls,
      deadlineMs: Math.min(
        runtimePolicy.initialOutreachDeadlineMs,
        liveBudget?.deadlineMs ?? runtimePolicy.initialOutreachDeadlineMs,
      ),
      outputTokens: Math.min(
        runtimePolicy.initialOutreachOutputTokens,
        liveBudget?.outputTokens ?? runtimePolicy.initialOutreachOutputTokens,
      ),
      maxProductDetailReads,
      maxToolResultBytes: runtimePolicy.initialOutreachMaxToolResultBytes,
      maxModelRequestBytes: runtimePolicy.initialOutreachMaxModelRequestBytes,
    };
    const initialOutreach = originalInitialOutreachScope(
      input.checkoutRecoveryId, input.outreachAttemptId,
    );
    let result: InitialOutreachAgentResult;
    try {
      result = await this.agent(context, {
        signal,
        ...(this.dependenciesModelInvoker
          ? { modelInvoker: this.dependenciesModelInvoker }
          : {}),
        createSelector: (options) => this.createSelector({
          ...options,
          ...(initialOutreach ? { initialOutreach } : {}),
        }),
        maxMcpCalls,
        executionLimits,
        createModelInvoker: () => this.createModelInvoker(input.shopId),
        logger: this.logger,
      });
    } catch (error) {
      input.signal?.throwIfAborted();
      const trigger = optionalAgentFailure(error);
      if (!trigger) {
        this.logger.error(
          "recovery_offer.initial_enrichment.unclassified_failure",
          {
            shopId: input.shopId,
            recoveryId: input.checkoutRecoveryId,
            attemptId: input.outreachAttemptId,
            reason: "OUTREACH_AGENT_FAILURE_NOT_CLASSIFIED_AS_OPTIONAL",
            error,
          },
        );
        throw error;
      }
      this.logger.error("recovery_offer.initial_enrichment.failed", {
        shopId: input.shopId,
        recoveryId: input.checkoutRecoveryId,
        attemptId: input.outreachAttemptId,
        trigger,
        reason: "OPTIONAL_ENRICHMENT_FAILURE",
        errorType: error instanceof Error ? error.name : "unknown",
        error,
      });
      throw new InitialOfferEnrichmentError(trigger, error);
    }
    input.signal?.throwIfAborted();
    if (result.kind === "FAILURE" && result.optionalEnrichmentFailure) {
      // The no-offer preparer re-reads the checkout and attempt from storage.
      return { result, context, currentContext: context, signal };
    }
    const currentContext = await contextBuilder.build({
      shopId: input.shopId,
      checkoutRecoveryId: input.checkoutRecoveryId,
      outreachAttemptId: input.outreachAttemptId,
      signal,
    });
    const revalidated = await revalidator.revalidateCurrentOutreachOffer({
      shopId: input.shopId,
      checkoutRecoveryId: input.checkoutRecoveryId,
      outreachAttemptId: input.outreachAttemptId,
      proposed: result,
      signal,
      allowCheckoutValidation: true,
      readBudgetMs: runtimePolicy.outreachRevalidationTimeoutMs,
      discountSourceReadTimeoutMs: runtimePolicy.discountSourceReadTimeoutMs,
      maxProductDetailReads,
    });
    if (revalidated.kind === "FAILURE") {
      return {
        result: {
          kind: "FAILURE",
          code:
            result.kind === "FAILURE" &&
            result.reasonCode === revalidated.reasonCode
              ? result.code
              : "UNAVAILABLE",
          reasonCode: revalidated.reasonCode,
          retryable: revalidated.retryable,
        },
        context,
        currentContext,
        signal,
      };
    }
    const evaluation =
      result.kind === "NO_VERIFIED_OFFER" || result.kind === "CHECKOUT_DISCOUNT"
        ? result.evaluation
        : undefined;
    const admittedResult = revalidated.result;
    // Keep the production revalidator's actual current decision; evaluation is
    // read-only catalogue/render evidence, never the admission token.
    const renderEvaluation =
      evaluation?.kind === "ready"
        ? InitialOutreachEvaluationResultSchema.parse({
            ...evaluation,
            offerDecision:
              admittedResult.kind === "NO_VERIFIED_OFFER"
                ? {
                    kind: "NO_VERIFIED_OFFER" as const,
                    reasonCode: admittedResult.reason,
                    discoveryIncomplete: admittedResult.discoveryIncomplete,
                  }
                : admittedResult.kind === "CHECKOUT_DISCOUNT"
                  ? {
                      kind: "CHECKOUT_DISCOUNT" as const,
                      offerSet: admittedResult.offerSet,
                      members: admittedResult.members,
                      group: admittedResult.group,
                      discoveryIncomplete: admittedResult.discoveryIncomplete,
                    }
                  : evaluation.offerDecision,
          })
        : undefined;
    return {
      result:
        renderEvaluation &&
        admittedResult.kind !== "ALTERNATIVE_PRODUCT_PROMOTION"
          ? { ...admittedResult, evaluation: renderEvaluation }
          : admittedResult,
      context,
      currentContext: revalidated.context,
      signal,
      admissionToken: revalidated.admissionToken,
    };
  }

  validateAdmission(
    token: CurrentOutreachOfferAdmissionToken,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.getRevalidator().validateAdmission(token, signal);
  }

  private getContextBuilder(): ContextBuilder {
    this.contextBuilder ??= productionContextBuilder(
      this.db,
      this.environment,
      this.createSelector,
    );
    return this.contextBuilder;
  }

  private getRevalidator(): Pick<
    CurrentOutreachOfferRevalidationService,
    "revalidateCurrentOutreachOffer" | "validateAdmission"
  > {
    this.revalidator ??= new CurrentOutreachOfferRevalidationService({
      contextBuilder: this.getContextBuilder(),
      createSelector: (input) => this.createSelector(input),
      logger: this.logger,
    });
    return this.revalidator;
  }

  private get dependenciesModelInvoker(): CommerceModelInvoker | undefined {
    return this.injectedModelInvoker;
  }

  private readonly injectedModelInvoker: CommerceModelInvoker | undefined;

  private async createModelInvoker(
    shopId: string,
  ): Promise<CommerceModelInvoker> {
    if (!this.credentialResolver) {
      this.credentialResolver = createOpenRouterCredentialResolver({
        db: this.db,
        keyring: await readCanonicalCredentialKeyring(),
      });
    }
    return createProductionCommerceModelInvoker({
      db: this.db,
      environment: this.environment,
      shopId,
      credentialResolver: this.credentialResolver,
      logger: this.logger as StructuredLogger,
    });
  }
}

export const initialOutreachOfferSelectionService =
  new InitialOutreachOfferSelectionService();
