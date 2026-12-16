import {
  canonicalJson,
  finalResponseSchema,
  verifyResponseContract,
  type CommerceManifest,
} from "@modainteract/moda-interact-shared/commerce";
import type { CommerceModelInvoker } from "@modainteract/moda-interact-shared/commerce/runner";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type { TurnEvidenceRegistry } from "./evidence.js";
import { logFinalSelectionShape } from "./final-selection-shape.js";
import { digest } from "./grants.js";
import {
  logCommerceModelBridgeMilestone,
  observeCommerceModelBridgePhase,
  type CommerceModelBridgeIdentifiers,
} from "./model-bridge-diagnostics.js";
import { recoveryTerminalModelRequest } from "./terminal-phase-instructions.js";

export function createRecoveryModel({
  model,
  logger,
  modelBridgeIdentifiers,
  assertCurrent,
  preserveRunnerFailure,
  manifest,
  evidence,
}: {
  model: CommerceModelInvoker;
  logger: StructuredLogger;
  modelBridgeIdentifiers: CommerceModelBridgeIdentifiers;
  assertCurrent: () => Promise<unknown>;
  preserveRunnerFailure: <T>(action: () => Promise<T>) => Promise<T>;
  manifest: Pick<CommerceManifest, "responseContract" | "responseContractHash">;
  evidence: TurnEvidenceRegistry;
}): CommerceModelInvoker {
  return {
    invoke: async (request, modelSignal) =>
      preserveRunnerFailure(async () => {
        logCommerceModelBridgeMilestone(
          logger,
          modelBridgeIdentifiers,
          "turn_state_check",
        );
        await observeCommerceModelBridgePhase(
          logger,
          modelBridgeIdentifiers,
          "turn_state_check",
          assertCurrent,
        );
        logCommerceModelBridgeMilestone(
          logger,
          modelBridgeIdentifiers,
          "production_model_invoke",
        );
        const modelRequest = recoveryTerminalModelRequest(
          request,
          manifest.responseContract,
        );
        const traceKnowledge =
          modelBridgeIdentifiers.conversationId ===
          process.env.COMMERCE_MERCHANT_KNOWLEDGE_TRACE_CONVERSATION_ID;
        if (traceKnowledge) {
          try {
            const observations = modelRequest.messages.filter(
              (message): message is { tool: string; result: unknown } =>
                typeof message === "object" &&
                message !== null &&
                "tool" in message &&
                typeof message.tool === "string" &&
                "result" in message,
            );
            const knowledgeResults = observations.filter(
              ({ tool }) => tool === "merchant_knowledge_lookup",
            );
            logger.info("commerce.merchant_knowledge.model_request", {
              ...modelBridgeIdentifiers,
              observedToolNames: observations.map(({ tool }) => tool),
              knowledgeResultDigests: knowledgeResults.map(({ result }) =>
                digest(canonicalJson(result)),
              ),
            });
          } catch {
            // Diagnostics must not alter model invocation.
          }
        }
        const step = await observeCommerceModelBridgePhase(
          logger,
          modelBridgeIdentifiers,
          "production_model_invoke",
          () => model.invoke(modelRequest, modelSignal),
        );
        logFinalSelectionShape(
          logger,
          modelBridgeIdentifiers,
          step,
          request.requiredToolName === "finalResponse" ||
            request.requireToolCall === true,
          manifest.responseContractHash,
        );
        return observeCommerceModelBridgePhase(
          logger,
          modelBridgeIdentifiers,
          "response_postprocess",
          async () => {
            if (
              step.calls.length !== 1 ||
              step.calls[0]?.name !== "finalResponse"
            )
              return step;
            const responseContract = verifyResponseContract(
              manifest.responseContract,
              manifest.responseContractHash,
              digest,
            );
            const parsed = finalResponseSchema(responseContract).safeParse(
              step.calls[0].arguments,
            );
            if (
              parsed.success &&
              parsed.data.answerKind === "ANSWER" &&
              parsed.data.evidenceIds.length > 0 &&
              !evidence.hasEligibleEvidence(parsed.data.evidenceIds, Date.now())
            ) {
              return {
                ...step,
                calls: [
                  {
                    ...step.calls[0],
                    name: "finalResponse",
                    arguments: {
                      ...parsed.data,
                      answerKind: "REFER_TO_STORE",
                      referralReason: "UNVERIFIABLE_FACTS",
                      evidenceIds: [],
                      details: {},
                    },
                  },
                ],
              };
            }
            return step;
          },
        );
      }),
  };
}
