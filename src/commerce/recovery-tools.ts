import {
  canonicalJson,
  CommerceToolOutputs,
  isBuiltInTool,
  isTrustedCommerceBuiltInDescriptor,
  isTrustedCommerceBuiltInGrant,
  type CommerceConversationGrant,
  type CommerceManifest,
  type CommerceToolResult,
} from "@modainteract/moda-interact-shared/commerce";
import type { RunnerTool } from "@modainteract/moda-interact-shared/commerce/runner";
import type prisma from "../lib/db.js";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { isCatalogueDiscoveryTool } from "./discovery-factuality.js";
import type { EvidenceExtractor, TurnEvidenceRegistry } from "./evidence.js";
import { digest } from "./grants.js";
import { hostDiagnostic } from "./host-diagnostics.js";
import { mcpAvailabilityCode } from "./mcp-availability.js";
import { CommerceHostError, type CommerceMcpClient } from "./mcp-client.js";
import { filterMerchantKnowledgeAvailability } from "./merchant-knowledge-availability.js";
import {
  refreshRecommendationPolicy,
  type RecommendationContext,
} from "./recommendations/context.js";
import type { TurnRecommendationObservations } from "./recommendations/observations.js";

export function createRecoveryTools({
  manifest,
  grant,
  client,
  signal,
  db,
  recommendationContext,
  recommendationObservations,
  logger,
  evidence,
  extractEvidence,
  assertCurrent,
  retain,
  observeMcp,
  preserveRunnerFailure,
  onCatalogueDiscovery,
}: {
  manifest: CommerceManifest;
  grant: CommerceConversationGrant;
  client: CommerceMcpClient;
  signal: AbortSignal;
  db: typeof prisma;
  recommendationContext: RecommendationContext;
  recommendationObservations: TurnRecommendationObservations;
  logger: Pick<StructuredLogger, "info">;
  evidence: TurnEvidenceRegistry;
  extractEvidence: EvidenceExtractor;
  assertCurrent: () => Promise<unknown>;
  retain: (failure: CommerceHostError) => CommerceHostError;
  observeMcp: <T>(action: () => Promise<T>) => Promise<T>;
  preserveRunnerFailure: <T>(action: () => Promise<T>) => Promise<T>;
  onCatalogueDiscovery: () => void;
}) {
  const publishedDescriptors = [
    ...new Map(
      manifest.capabilities.map((capability) => [
        capability.toolDescriptor.name,
        capability.toolDescriptor,
      ]),
    ).values(),
  ];
  const descriptors = [...publishedDescriptors, ...manifest.builtInTools];
  // Recovery MCP calls use capability keys; the runner and grant use tool names.
  const advertisedDescriptors = new Map<string, (typeof descriptors)[number]>([
    ...manifest.capabilities.map(
      ({ key, toolDescriptor }) => [key, toolDescriptor] as const,
    ),
    ...manifest.builtInTools.map((tool) => [tool.name, tool] as const),
  ]);
  const invocationByToolName = new Map<string, string>();
  for (const [name, descriptor] of advertisedDescriptors) {
    if (!invocationByToolName.has(descriptor.name)) {
      invocationByToolName.set(descriptor.name, name);
    }
  }
  const available = async (requestSignal = signal) => {
    await assertCurrent();
    const listed = await observeMcp(() => client.tools(requestSignal));
    for (const entry of listed) {
      const descriptor = advertisedDescriptors.get(entry.name);
      if (!descriptor)
        throw retain(
          new CommerceHostError(
            "DENIED",
            false,
            hostDiagnostic("host.authorization", "HOST_TOOL_NOT_GRANTED"),
          ),
        );
      const builtin = "kind" in descriptor ? descriptor : undefined;
      const expectedGrant = builtin
        ? grant.grantedTools.find(
            (candidate) =>
              isBuiltInTool(candidate) &&
              candidate.toolName === builtin.name &&
              candidate.definitionVersion === builtin.definitionVersion &&
              isTrustedCommerceBuiltInGrant(candidate),
          )
        : grant.grantedTools.find(
            (candidate) =>
              !isBuiltInTool(candidate) &&
              "toolId" in descriptor &&
              candidate.toolId === descriptor.toolId &&
              candidate.toolRevisionId === descriptor.toolRevisionId &&
              candidate.toolName === descriptor.name &&
              candidate.definitionVersion === descriptor.definitionVersion &&
              candidate.capabilityKeys.includes(entry.name),
          );
      if (!expectedGrant)
        throw retain(
          new CommerceHostError(
            "DENIED",
            false,
            hostDiagnostic("host.authorization", "HOST_TOOL_GRANT_MISMATCH"),
          ),
        );
      if (builtin && !isTrustedCommerceBuiltInDescriptor(builtin))
        throw retain(
          new CommerceHostError(
            "INCOMPATIBLE_VERSION",
            false,
            hostDiagnostic(
              "host.authorization",
              "HOST_TOOL_DESCRIPTOR_CHANGED",
            ),
          ),
        );
      // Published capability descriptions can differ from tool descriptions.
      // Only the pinned descriptor's description is used by the model.
      if (
        canonicalJson(entry.inputSchema) !==
          canonicalJson(descriptor.inputSchema) ||
        (builtin && entry.description !== descriptor.description)
      )
        throw retain(
          new CommerceHostError(
            "DENIED",
            false,
            hostDiagnostic(
              "host.authorization",
              "HOST_TOOL_DESCRIPTOR_CHANGED",
            ),
          ),
        );
    }
    if (new Set(listed.map((t) => t.name)).size !== listed.length)
      throw retain(
        new CommerceHostError(
          "INVALID_INPUT",
          false,
          hostDiagnostic("mcp.tool_list", "HOST_TOOL_LIST_DUPLICATE"),
        ),
      );
    if (
      listed.length !==
      manifest.capabilities.length + manifest.builtInTools.length
    )
      throw retain(
        new CommerceHostError(
          "DENIED",
          false,
          hostDiagnostic("host.authorization", "HOST_TOOL_LIST_UNAUTHORIZED"),
        ),
      );
    const invocations = new Map(invocationByToolName);
    const names = new Set(invocations.keys());
    if (
      recommendationContext.policy.mode === "NONE" ||
      (recommendationContext.policy.mode === "FIXED" &&
        recommendationContext.policy.authorisedDiscountIds.length === 0)
    ) {
      names.delete("commerce_get_discount_options");
      names.delete("commerce_get_discount_details");
    }
    await filterMerchantKnowledgeAvailability(db, grant.shopId, names);
    for (const name of invocations.keys()) {
      if (!names.has(name)) invocations.delete(name);
    }
    return invocations;
  };
  const toolNotGranted = () =>
    retain(
      new CommerceHostError(
        "DENIED",
        false,
        hostDiagnostic("host.authorization", "HOST_TOOL_NOT_GRANTED"),
      ),
    );
  const tools: RunnerTool[] = descriptors.map((descriptor) => ({
    descriptor,
    isAuthorized: async (authorizedGrant, toolSignal) =>
      preserveRunnerFailure(async () => {
        toolSignal.throwIfAborted();
        if (!(await available(toolSignal)).has(descriptor.name)) return false;
        return grant.grantedTools.some(
          (candidate) =>
            canonicalJson(candidate) === canonicalJson(authorizedGrant) &&
            (isBuiltInTool(candidate)
              ? isTrustedCommerceBuiltInGrant(candidate) &&
                manifest.builtInTools.some(
                  (builtin) =>
                    builtin.name === descriptor.name &&
                    builtin.definitionVersion === candidate.definitionVersion,
                )
              : "toolId" in descriptor &&
                candidate.toolId === descriptor.toolId &&
                candidate.toolRevisionId === descriptor.toolRevisionId &&
                candidate.toolName === descriptor.name &&
                candidate.definitionVersion === descriptor.definitionVersion),
        );
      }),
    execute: async (args, toolSignal): Promise<CommerceToolResult> =>
      preserveRunnerFailure(async () => {
        toolSignal.throwIfAborted();
        await assertCurrent();
        const invocation = (await available(toolSignal)).get(descriptor.name);
        if (!invocation) throw toolNotGranted();
        const builtin = "kind" in descriptor;
        const isDiscount =
          builtin &&
          (descriptor.name === "commerce_get_discount_options" ||
            descriptor.name === "commerce_get_discount_details");
        if (isDiscount) {
          await refreshRecommendationPolicy({
            context: recommendationContext,
            db,
            signal: toolSignal,
            assertCurrent,
          });
          if (descriptor.name === "commerce_get_discount_details") {
            const offerId = args.offerId;
            const options = recommendationObservations.all(
              "commerce_get_discount_options",
            );
            const permitted = options.some((observation) => {
              const output = observation.output as ReturnType<
                typeof CommerceToolOutputs.commerce_get_discount_options.parse
              >;
              return (
                !("outcome" in output) &&
                output.offers.some((offer) => offer.offerId === offerId) &&
                (recommendationContext.policy.mode !== "FIXED" ||
                  recommendationContext.policy.authorisedDiscountIds.includes(
                    String(offerId),
                  ))
              );
            });
            if (typeof offerId !== "string" || !permitted)
              throw retain(
                new CommerceHostError(
                  "DENIED",
                  false,
                  hostDiagnostic("host.authorization", "HOST_TOOL_NOT_GRANTED"),
                ),
              );
          }
        }
        // Shared validated arguments and authorization before execute; the
        // host has just rechecked current scope and tool availability.
        if (isCatalogueDiscoveryTool(descriptor.name)) onCatalogueDiscovery();
        const traceKnowledge =
          descriptor.name === "merchant_knowledge_lookup" &&
          recommendationContext.turn.conversationId ===
            process.env.COMMERCE_MERCHANT_KNOWLEDGE_TRACE_CONVERSATION_ID;
        if (traceKnowledge) {
          try {
            logger.info("commerce.merchant_knowledge.lookup_request", {
              shopId: recommendationContext.shopId,
              conversationId: recommendationContext.turn.conversationId,
              inboundVersion: recommendationContext.turn.inboundVersion,
              releaseId: recommendationContext.releaseId,
              capabilityKey: invocation,
              query:
                typeof args.query === "string"
                  ? args.query.slice(0, 1000)
                  : null,
              purposes: Array.isArray(args.purposes)
                ? args.purposes
                    .filter((purpose) => typeof purpose === "string")
                    .slice(0, 10)
                : null,
            });
          } catch {
            // Diagnostics must not interrupt the tool call.
          }
        }
        const result = await observeMcp(async () => {
          try {
            return await client.call(invocation, args, toolSignal);
          } catch (error) {
            const code = mcpAvailabilityCode(error);
            if (!code) throw error;
            toolSignal.throwIfAborted();
            try {
              logger.info("commerce.turn.tool.unavailable", {
                conversationId: recommendationContext.turn.conversationId,
                inboundVersion: recommendationContext.turn.inboundVersion,
                toolName: descriptor.name,
                reasonCode: (error as CommerceHostError).diagnostic?.reasonCode,
              });
            } catch {
              // Diagnostic sinks cannot change the result of the tool call.
            }
            return {
              contractVersion: "commerce.v1",
              status: "ERROR",
              code,
              retryable: false,
            } as const;
          }
        });
        if (isDiscount)
          await refreshRecommendationPolicy({
            context: recommendationContext,
            db,
            signal: toolSignal,
            assertCurrent,
          });
        if (result.status === "OK") {
          const observationTool = descriptor.name as string;
          if (
            [
              "commerce_get_product",
              "commerce_search_products",
              "commerce_get_discount_options",
              "commerce_get_discount_details",
              "commerce_get_shipping_information",
            ].includes(observationTool)
          ) {
            const toolName = observationTool as Parameters<
              typeof recommendationObservations.record
            >[0]["toolName"];
            const parsed = CommerceToolOutputs[toolName].safeParse(result.data);
            if (!parsed.success)
              throw retain(
                new CommerceHostError(
                  "INCOMPATIBLE_VERSION",
                  false,
                  hostDiagnostic(
                    "mcp.tool_result",
                    "MCP_TOOL_RESULT_SCHEMA_INVALID",
                  ),
                  parsed.error,
                ),
              );
            if (
              isDiscount &&
              descriptor.name === "commerce_get_discount_options" &&
              "mode" in parsed.data &&
              parsed.data.mode !== recommendationContext.policy.mode
            ) {
              throw retain(
                new CommerceHostError(
                  "DENIED",
                  false,
                  hostDiagnostic("host.authorization", "HOST_TOOL_NOT_GRANTED"),
                ),
              );
            }
            if (
              isDiscount &&
              descriptor.name === "commerce_get_discount_details" &&
              "details" in parsed.data
            ) {
              const requested = args.offerId;
              if (
                parsed.data.details &&
                parsed.data.details.offer.offerId !== requested
              )
                throw retain(
                  new CommerceHostError(
                    "INCOMPATIBLE_VERSION",
                    false,
                    hostDiagnostic(
                      "mcp.tool_result",
                      "MCP_TOOL_RESULT_SCHEMA_INVALID",
                    ),
                  ),
                );
            }
            recommendationObservations.record({
              toolName,
              descriptorIdentity: canonicalJson(descriptor),
              arguments: args,
              output: parsed.data,
            });
          }
        }
        if ("toolRevisionId" in descriptor)
          evidence.record(descriptor, args, result, extractEvidence);
        if (descriptor.name === "merchant_knowledge_lookup") {
          const { conversationId, inboundVersion } = recommendationContext.turn;
          const data = result.status === "OK" ? result.data : undefined;
          const matches =
            typeof data === "object" &&
            data !== null &&
            "matches" in data &&
            Array.isArray(data.matches)
              ? data.matches
              : null;
          try {
            logger.info("commerce.merchant_knowledge.lookup_result", {
              shopId: recommendationContext.shopId,
              conversationId,
              inboundVersion,
              releaseId: recommendationContext.releaseId,
              status: result.status,
              matchCount: matches?.length ?? null,
              ...(traceKnowledge && matches
                ? {
                    resultDigest: digest(canonicalJson(result)),
                    matchPreviews: matches.slice(0, 5).map((match) => {
                      const content = match?.content;
                      return typeof content === "string"
                        ? {
                            text: content.slice(0, 1200),
                            length: content.length,
                          }
                        : null;
                    }),
                  }
                : {}),
            });
          } catch {
            // Diagnostics must not change the result handed to the runner.
          }
        }
        return result;
      }),
    extractEvidence,
  }));
  return { descriptors, available, toolNotGranted, tools };
}
