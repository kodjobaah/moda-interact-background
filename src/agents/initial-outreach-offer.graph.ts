import { INITIAL_OUTREACH_HOST_INVARIANTS } from "./initial-outreach-offer.instructions.js";
import type {
  InitialOutreachEvaluationInput,
  InitialOutreachPorts,
} from "@modainteract/moda-interact-shared/commerce/outreach";
import { evaluateWithNeutralFallback } from "./initial-outreach-neutral-evaluation.js";
import type { CommerceModelInvoker } from "@modainteract/moda-interact-shared/commerce/runner";
import type {
  InitialOutreachAgentContext,
  InitialOutreachAgentResult,
} from "./initial-outreach-offer.types.js";
import type { RecoveryOutreachMcpSelectorService } from "../services/recovery-offers/recovery-outreach-mcp-selector.service.js";

export const MAX_MODEL_STEPS = 8;
export const DEFAULT_MAX_MCP_CALLS = 16;
export const MAX_PRODUCT_SEARCHES = 3; // historical caller compatibility; new checkout evaluator never searches
export const MAX_PRODUCT_DETAIL_READS = 5;
export const MAX_OUTREACH_DEADLINE_MS = 45_000;
export const MAX_TOOL_RESULT_BYTES = 32 * 1024;
export const MAX_TOOL_MESSAGES_BYTES = 128 * 1024;
export type InitialOutreachExecutionLimits = Readonly<{
  modelSteps: number;
  toolCalls: number;
  deadlineMs: number;
  outputTokens: number;
  maxProductDetailReads: number;
  maxToolResultBytes: number;
  maxModelRequestBytes: number;
}>;
export type InitialOutreachOfferGraphDependencies = Readonly<{
  context: InitialOutreachAgentContext;
  selector: RecoveryOutreachMcpSelectorService;
  maxMcpCalls?: number;
  executionLimits?: InitialOutreachExecutionLimits;
  modelInvoker: CommerceModelInvoker | (() => Promise<CommerceModelInvoker>);
  signal: AbortSignal;
  startedAt: number;
  now?: () => Date;
  onVerbose?: (
    event: string,
    details: Readonly<Record<string, unknown>>,
    payload: unknown,
  ) => void;
  onDiagnostic?: (
    event: Readonly<Record<string, unknown>>,
    sourceError?: unknown,
  ) => void;
  onEvent?: (
    event: "model_step" | "tool_called",
    details: Readonly<Record<string, unknown>>,
  ) => void;
}>;
/** Compatibility facade only. All checkout read/selection/revalidation decisions live in Shared. */
export function createInitialOutreachOfferGraph(
  deps: InitialOutreachOfferGraphDependencies,
) {
  return {
    async invoke() {
      const context = deps.context;
      const limits = deps.executionLimits;
      const maxMcpCalls =
        deps.maxMcpCalls ?? limits?.toolCalls ?? DEFAULT_MAX_MCP_CALLS;
      if (!Number.isSafeInteger(maxMcpCalls) || maxMcpCalls < 1)
        throw Object.assign(new Error("OUTREACH_CALL_BUDGET_INVALID"), {
          code: "BUDGET_EXHAUSTED",
        });
      let connection: Promise<Set<string>> | undefined;
      const mcpFailures = new Set<unknown>();
      let terminalMcpFailure = false;
      let model: CommerceModelInvoker | undefined;
      let publishedBehaviourPrompt = "";
      let modelSteps = 0,
        mcpCalls = 0;
      const verbose = (
        event: string,
        details: Readonly<Record<string, unknown>>,
        payload: unknown,
      ) => {
        try {
          deps.onVerbose?.(event, details, payload);
        } catch {
          /* diagnostic only */
        }
      };
      const raw = {
        schemaVersion: 1,
        runId: context.outreachAttemptId,
        shopId: context.shopId,
        platform: context.platform,
        environment: context.environment,
        checkout: {
          id: context.checkoutRecoveryId,
          generation: context.basket.generation,
          currency: context.basket.currency,
          url: context.checkoutUrl,
          lines: context.basket.items.map((line, i) => ({
            lineKey: line.lineKey,
            productId: line.productId,
            variantId: line.variantId,
            quantity: line.quantity,
            checkoutUnitPrice:
              line.checkoutUnitPrice ??
              context.priceReconciliation?.lines[i]?.checkoutUnitPrice ??
              null,
          })),
        },
        policy: {
          mode: context.mode,
          authorisedDiscountIds: context.authorisedDiscountIds,
        },
        instructions: {
          platformText: context.platformInstructions,
          platformRevisionId: context.platformInstructionRevisionId,
          merchantText: context.merchantInstructions,
          merchantRevisionId: context.merchantInstructionRevisionId,
          purposeText:
            "Evaluate only the real checkout items. Never propose another product or grant send admission.",
          purposeProfileRevisionId: "background-checkout-outreach-policy-v1",
        },
        limits: {
          deadlineMs: Math.max(
            1,
            (limits?.deadlineMs ?? MAX_OUTREACH_DEADLINE_MS) -
              ((deps.now?.() ?? new Date()).getTime() - deps.startedAt),
          ),
          modelSteps: limits?.modelSteps ?? MAX_MODEL_STEPS,
          remoteCalls: maxMcpCalls,
          outputTokens: limits?.outputTokens ?? 512,
        },
      } as InitialOutreachEvaluationInput;
      const connect = async () => {
        await deps.selector.connect();
        const listed = new Set(
          (await deps.selector.tools()).map((tool) => tool.name),
        );
        publishedBehaviourPrompt =
          deps.selector.profile?.()?.behaviourPrompt ?? "";
        return listed;
      };
      const ports: InitialOutreachPorts = {
        signal: deps.signal,
        now: deps.now ?? (() => new Date()),
        callTool: async (call) => {
          const listed = await (connection ??= connect()).catch(
            (error: unknown) => {
              mcpFailures.add(error);
              throw error;
            },
          );
          call.signal.throwIfAborted();
          if (!listed.has(call.name))
            throw Object.assign(new Error("OUTREACH_TOOL_NOT_LISTED"), {
              code: "DENIED",
              retryable: false,
            });
          const callNumber = ++mcpCalls;
          deps.onEvent?.("tool_called", {
            toolName: call.name,
            callNumber,
          });
          verbose(
            "tool.request",
            {
              toolName: call.name,
              callNumber,
              modelStep: modelSteps,
            },
            call.arguments,
          );
          const result = await deps.selector
            .call(call.name, call.arguments, call.signal)
            .catch((error: unknown) => {
              mcpFailures.add(error);
              throw error;
            });
          verbose(
            "tool.response",
            {
              toolName: call.name,
              callNumber,
              modelStep: modelSteps,
            },
            result,
          );
          if (result.status === "ERROR") {
            const error = Object.assign(
              new Error(result.renderedText ?? "OUTREACH_PROVIDER_REFUSAL"),
              {
                code: result.code,
                retryable: result.retryable,
              },
            );
            mcpFailures.add(error);
            throw error;
          }
          return result.data;
        },
        modelInvoker: {
          invoke: async (request, signal) => {
            model ??=
              typeof deps.modelInvoker === "function"
                ? await deps.modelInvoker()
                : deps.modelInvoker;
            modelSteps++;
            deps.onEvent?.("model_step", { modelStep: modelSteps });
            const trustedRequest = {
              ...request,
              instructions: [
                ...request.instructions,
                INITIAL_OUTREACH_HOST_INVARIANTS,
                ...(publishedBehaviourPrompt ? [publishedBehaviourPrompt] : []),
              ],
            };
            if (
              Buffer.byteLength(JSON.stringify(trustedRequest), "utf8") >
              (limits?.maxModelRequestBytes ?? MAX_TOOL_MESSAGES_BYTES)
            )
              throw Object.assign(
                new Error("OUTREACH_MESSAGE_BUDGET_EXHAUSTED"),
                { code: "BUDGET_EXHAUSTED" },
              );
            verbose("model.request", { modelStep: modelSteps }, trustedRequest);
            const response = await model.invoke(trustedRequest, signal);
            verbose("model.response", { modelStep: modelSteps }, response);
            return response;
          },
        },
        log: (event, sourceError?: unknown) => {
          if (event.toolName === null && event.reasonCode)
            terminalMcpFailure =
              sourceError instanceof Error && mcpFailures.has(sourceError.cause);
          deps.onDiagnostic?.(event, sourceError);
        },
      };
      const { evaluation, explicitlyNonRetryable, discountModelInvalid } =
        await evaluateWithNeutralFallback(
          raw,
          ports,
          limits?.maxProductDetailReads ?? MAX_PRODUCT_DETAIL_READS,
        );
      let finalDecision: InitialOutreachAgentResult;
      if (evaluation.kind === "refused") {
        const mcpEnrichmentUnavailable =
          terminalMcpFailure &&
          (evaluation.reasonCode !== "CANCELLED" || !deps.signal.aborted) &&
          [
            "CANCELLED",
            "DENIED",
            "PROVIDER_UNAVAILABLE",
            "DEADLINE",
            "INVALID_RESULT",
          ].includes(evaluation.reasonCode);
        const enrichmentFailure = mcpEnrichmentUnavailable
          ? "MCP_UNAVAILABLE"
          : evaluation.reasonCode === "PRICE_UNAVAILABLE" ||
              evaluation.basketVerification?.verifiedProductCount
            ? "PRICE_UNVERIFIABLE"
            : undefined;
        const code =
          evaluation.reasonCode === "PROVIDER_UNAVAILABLE"
            ? "UNAVAILABLE"
            : (
                  [
                    "DENIED",
                    "CANCELLED",
                    "DEADLINE",
                    "BUDGET_EXHAUSTED",
                  ] as string[]
                ).includes(evaluation.reasonCode)
              ? (evaluation.reasonCode as
                  "DENIED" | "CANCELLED" | "DEADLINE" | "BUDGET_EXHAUSTED")
              : "INVALID_RESULT";
        finalDecision = {
          kind: "FAILURE",
          code,
          reasonCode: discountModelInvalid
            ? "OUTREACH_DISCOUNT_MODEL_INVALID"
            : `OUTREACH_EVALUATION_${evaluation.reasonCode}${
                evaluation.reasonCode === "PROVIDER_UNAVAILABLE" &&
                explicitlyNonRetryable
                  ? "_NON_RETRYABLE"
                  : ""
              }`,
          ...(enrichmentFailure
            ? { optionalEnrichmentFailure: enrichmentFailure }
            : {}),
          retryable:
            !explicitlyNonRetryable &&
            [
              "PROVIDER_UNAVAILABLE",
              "DEADLINE",
              "BUDGET_EXHAUSTED",
              "CURRENT_FACTS_CHANGED",
            ].includes(evaluation.reasonCode),
        };
      } else if (evaluation.offerDecision.kind === "NO_VERIFIED_OFFER") {
        finalDecision = {
          kind: "NO_VERIFIED_OFFER",
          reason: evaluation.offerDecision.reasonCode,
          discoveryIncomplete: evaluation.offerDecision.discoveryIncomplete,
          evaluation,
        };
      } else {
        finalDecision = {
          ...evaluation.offerDecision,
          shopId: context.shopId,
          checkoutRecoveryId: context.checkoutRecoveryId,
          outreachAttemptId: context.outreachAttemptId,
          generation: context.basket.generation,
          fingerprint: context.basket.fingerprint,
          priceReconciliation: {
            shopId: context.shopId,
            checkoutRecoveryId: context.checkoutRecoveryId,
            outreachAttemptId: context.outreachAttemptId,
            generation: context.basket.generation,
            basketFingerprint: context.basket.fingerprint,
            evaluatedAt: evaluation.evaluatedAt,
            currentMerchandiseSubtotal: evaluation.currentMerchandiseSubtotal,
            completeness: evaluation.basketVerification ? "PARTIAL" : "COMPLETE",
            reasonCodes: [],
            lines: evaluation.lines.map((line) => ({
              lineKey: line.lineKey,
              productId: line.productId,
              variantId: line.variantId,
              quantity: line.quantity,
              checkoutUnitPrice: line.checkoutUnitPrice,
              checkoutCurrency: context.basket.currency,
              catalogueUnitPrice: line.currentProduct.unitPrice,
              catalogueCurrency: line.currentProduct.currency,
              catalogueObservedAt: line.currentProduct.observedAt,
              catalogueComparison: line.comparison,
              checkoutPriceChange: "UNVERIFIABLE",
              reasonCodes: [],
            })),
          },
          evaluation,
        };
      }
      verbose("decision", { modelStep: modelSteps }, finalDecision);
      return {
        finalDecision,
        modelSteps,
        mcpCalls,
        failure:
          finalDecision.kind === "FAILURE"
            ? { code: finalDecision.code, reasonCode: finalDecision.reasonCode }
            : null,
      };
    },
  };
}
