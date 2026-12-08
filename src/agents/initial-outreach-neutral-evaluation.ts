import {
  evaluateInitialOutreach,
  type InitialOutreachEvaluationInput,
  type InitialOutreachEvaluationResult,
  type InitialOutreachPorts,
} from "@modainteract/moda-interact-shared/commerce/outreach";

/** Explicitly selected no-offer evaluation; never an assertion that the
 * original discount discovery succeeded. */
export const OPTIONAL_ENRICHMENT_FALLBACK = "OPTIONAL_ENRICHMENT_FALLBACK";

function neutralDecision(
  evaluation: Extract<InitialOutreachEvaluationResult, { kind: "ready" }>,
): InitialOutreachEvaluationResult {
  return {
    ...evaluation,
    offerDecision: {
      kind: "NO_VERIFIED_OFFER",
      reasonCode: OPTIONAL_ENRICHMENT_FALLBACK,
      // The neutral pass intentionally does not discover discounts.
      discoveryIncomplete: false,
    },
  };
}

/** Reuse Shared's exact-product evaluator without inventing price or product
 * evidence. Both passes share the original signal, deadline and read budgets.
 * Identity, denial and cancellation refusals never degrade. An empty discount
 * details request or a token-limited response without a tool call can degrade. */
export async function evaluateWithNeutralFallback(
  input: InitialOutreachEvaluationInput,
  ports: InitialOutreachPorts,
  maxProductDetailReads: number,
): Promise<{
  evaluation: InitialOutreachEvaluationResult;
  explicitlyNonRetryable: boolean;
  discountModelInvalid: boolean;
}> {
  const deadlineAt = ports.now().getTime() + input.limits.deadlineMs;
  let explicitlyNonRetryable = false;
  let incompleteDiscountModelStep = false;
  const diagnosticPorts: InitialOutreachPorts = {
    ...ports,
    modelInvoker: {
      async invoke(request, signal) {
        const step = await ports.modelInvoker.invoke(request, signal);
        const call = Array.isArray(step.calls) ? step.calls[0] : undefined;
        const emptyDiscountDetailsCall =
          step.calls?.length === 1 &&
          call?.name === "commerce_get_discount_details" &&
          call.arguments !== null &&
          typeof call.arguments === "object" &&
          !Array.isArray(call.arguments) &&
          Object.keys(call.arguments).length === 0;
        incompleteDiscountModelStep =
          emptyDiscountDetailsCall ||
          (Array.isArray(step.calls) &&
            step.calls.length === 0 &&
            step.providerSummary?.finishReason === "length");
        return step;
      },
    },
    log(event, sourceError) {
      if (
        event.reasonCode === "PROVIDER_UNAVAILABLE" &&
        sourceError &&
        typeof sourceError === "object" &&
        "retryable" in sourceError &&
        sourceError.retryable === false
      ) {
        explicitlyNonRetryable = true;
      }
      ports.log(event, sourceError);
    },
  };
  const result = (evaluation: InitialOutreachEvaluationResult) => ({
    evaluation,
    explicitlyNonRetryable,
    discountModelInvalid:
      evaluation.kind === "refused" &&
      evaluation.stage === "OFFER_SELECT" &&
      evaluation.reasonCode === "INVALID_RESULT" &&
      incompleteDiscountModelStep,
  });
  const evaluated = await evaluateInitialOutreach(input, diagnosticPorts);
  if (input.policy.mode === "NONE" || ports.signal.aborted)
    return result(evaluated);
  if (evaluated.kind === "ready") {
    // Product evidence was already fully revalidated by Shared. An incomplete
    // discount search need not block a message which makes no discount claim.
    return result(
      evaluated.offerDecision.kind === "NO_VERIFIED_OFFER" &&
        evaluated.offerDecision.discoveryIncomplete
        ? neutralDecision(evaluated)
        : evaluated,
    );
  }
  if (
    explicitlyNonRetryable ||
    evaluated.stage !== "OFFER_SELECT" ||
    (!["PROVIDER_UNAVAILABLE", "BUDGET_EXHAUSTED"].includes(
      evaluated.reasonCode,
    ) &&
      !(
        evaluated.reasonCode === "INVALID_RESULT" && incompleteDiscountModelStep
      ))
  )
    return result(evaluated);

  const deadlineMs = Math.floor(deadlineAt - ports.now().getTime());
  // Shared's remote-call budget includes model invocations, not just MCP.
  const remoteCalls = input.limits.remoteCalls - evaluated.toolActivity.length;
  const productReads = evaluated.toolActivity.filter(
    (activity) => activity.toolName === "commerce_get_product",
  ).length;
  const distinctProducts = new Set(
    input.checkout.lines.map((line) =>
      JSON.stringify([line.productId, line.variantId]),
    ),
  ).size;
  // The neutral evaluator reads every distinct product twice, including final
  // revalidation. Do not reset either budget to force a fallback.
  const requiredReads = distinctProducts * 2;
  if (
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs <= 0 ||
    remoteCalls < requiredReads ||
    maxProductDetailReads - productReads < requiredReads
  )
    return result(evaluated);

  const neutral = await evaluateInitialOutreach(
    {
      ...input,
      policy: { mode: "NONE", authorisedDiscountIds: [] },
      limits: { ...input.limits, deadlineMs, remoteCalls },
    },
    {
      ...diagnosticPorts,
      callTool: (call) => {
        if (call.name !== "commerce_get_product")
          throw Object.assign(new Error("NEUTRAL_OUTREACH_TOOL_DENIED"), {
            code: "DENIED",
          });
        return ports.callTool(call);
      },
      modelInvoker: {
        async invoke() {
          throw Object.assign(new Error("NEUTRAL_OUTREACH_MODEL_DENIED"), {
            code: "DENIED",
          });
        },
      },
    },
  );
  if (neutral.kind === "refused") return result(neutral);
  // A neutral pass must never return an offer, even if the evaluator contract
  // changes in a later Shared version.
  return result(
    neutral.offerDecision.kind === "NO_VERIFIED_OFFER"
      ? neutralDecision(neutral)
      : evaluated,
  );
}
