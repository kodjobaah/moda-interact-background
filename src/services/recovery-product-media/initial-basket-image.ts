import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { initialOutreachDiagnostic } from "../outbound-whatsapp-admission/outbound-provider-failure.service.js";
import { readDeliveryTimeout } from "../platform-configuration/delivery-timeouts.js";
import type {
  OutreachProductImageRequest,
  PreparedOutreachProductMedia,
  RecoveryProductImageResolver,
} from "./recovery-product-image-resolver.js";

/** Give each remaining basket item a share of the media budget. An offer
 * timeout has no bearing on this independent, optional preparation. */
export async function prepareInitialBasketImage<Result>(
  requests: readonly OutreachProductImageRequest[],
  resolver: Pick<RecoveryProductImageResolver, "prepareForBinding">,
  bind: (
    request: OutreachProductImageRequest,
    product: PreparedOutreachProductMedia,
    signal: AbortSignal,
  ) => Promise<Result | null>,
  logger: Pick<StructuredLogger, "warn">,
): Promise<Result | null> {
  if (requests.length === 0) return null;
  const budgetMs = await readDeliveryTimeout(
    "outreachCompositeMediaMaxBudgetMs",
  );
  const deadline = performance.now() + budgetMs;
  for (const [index, request] of requests.entries()) {
    const remainingMs = Math.floor(deadline - performance.now());
    if (remainingMs <= 0) {
      logger.warn("recovery.outreach.basket_image_budget_exhausted", {
        shopId: request.shopId,
        recoveryId: request.checkoutRecoveryId,
        outreachAttemptId: request.outreachAttemptId,
        remainingCandidates: requests.length - index,
      });
      return null;
    }
    const timeShare = Math.max(
      1,
      Math.floor(remainingMs / (requests.length - index)),
    );
    const signal = AbortSignal.timeout(timeShare);
    // The resolver only returns a verified composite source for a scoped stage.
    const initialRequest = { ...request, stage: "INITIAL" } as const;
    const product = await resolver
      .prepareForBinding(initialRequest, signal)
      .catch((error: unknown) => {
        logger.warn("recovery.outreach.basket_image_lookup_failed", {
          shopId: request.shopId,
          recoveryId: request.checkoutRecoveryId,
          outreachAttemptId: request.outreachAttemptId,
          candidateIndex: index,
          sourceError: initialOutreachDiagnostic(error),
        });
        return null;
      });
    if (product?.result.kind !== "READY" || signal.aborted) continue;
    const result = await bind(initialRequest, product, signal);
    if (result !== null) return result;
  }
  return null;
}
