import { commerceDeadlineSignal } from "@modainteract/moda-interact-shared/commerce/runner";
import type { PrismaClient } from "@prisma/client";
import { resolveModaConfigurationLocale } from "@modainteract/moda-interact-shared/internationalization";
import prisma from "../lib/db.js";
import { CommerceHostError } from "../commerce/mcp-client.js";
import { mcpAvailabilityCode } from "../commerce/mcp-availability.js";
import { readFallbackBasketProduct } from "../commerce/fallback-basket-product.js";
import {
  confirmedRecoveryReplyOffers,
  recoveryReplyOfferAttempts,
} from "../commerce/recovery-reply-offers.js";
import {
  isRecoverableRecoveryRunnerFailure,
  isRecoveryReplyVerificationUnavailable,
  prepareRecoveryReplyFallback,
  resolveRecoveryReplyBasketPhoto,
  type ConversationVerifiedProducts,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import { PrismaConversationWrapperReadRepository } from "./conversation-wrappers/repository.js";
import type { WrapperReadPort } from "./conversation-wrappers/contracts.js";
import { selectedCommonLayout } from "./recovery-multipart/composition.js";

export { RECOVERY_REPLY_FAILURE_COPY as FAILURE_COPY } from "@modainteract/moda-interact-shared/commerce/presentation";

export const AI_FAILURE_MIN_PREPARATION_SEND_MS = 10_000;
export class GenerationBudgetTimeout extends Error {
  constructor(cause?: unknown) {
    super("AI generation budget exhausted", { cause });
    this.name = "GenerationBudgetTimeout";
  }
}
/** Reserve the end of the processing lease for reply delivery. */
export async function withGenerationBudget<T>(
  deadlineAt: number,
  run: (signal: AbortSignal) => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  const remaining = deadlineAt - now();
  if (!Number.isFinite(remaining) || remaining <= 0)
    throw new GenerationBudgetTimeout();
  const signal = commerceDeadlineSignal(Math.ceil(remaining));
  try {
    return await run(signal);
  } catch (error) {
    if (
      signal.aborted &&
      (error === signal.reason ||
        (error instanceof CommerceHostError &&
          error.diagnostic?.stage === "host.lifecycle" &&
          ["HOST_CANCELLED", "HOST_DEADLINE_EXCEEDED"].includes(
            error.diagnostic.reasonCode,
          )))
    )
      throw new GenerationBudgetTimeout(error);
    throw error;
  }
}
/** This is an application recovery decision, not a relaxation of the runner. */
export function eligibleGenerationFailure(error: unknown): boolean {
  if (error instanceof GenerationBudgetTimeout) return true;
  if (!(error instanceof CommerceHostError)) return false;
  if (mcpReplyFallbackMode(error)) return true;
  const diagnostic = error.diagnostic;
  if (
    [401, 403].includes(
      error.sourceFailure?.httpStatus ?? diagnostic?.statusCode ?? 0,
    )
  )
    return false;
  if (
    !diagnostic ||
    [
      "DENIED",
      "CANCELLED",
      "INVALID_INPUT",
      "CONFIGURATION",
      "INCOMPATIBLE_VERSION",
    ].includes(error.code)
  )
    return false;
  if (
    [
      "host.authorization",
      "host.turn_state",
      "host.grant",
      "host.release",
      "configuration",
    ].includes(diagnostic.stage)
  )
    return false;
  if (diagnostic.stage === "presentation.verify")
    return (
      diagnostic.reasonCode === "HOST_PRESENTATION_REJECTED" &&
      isRecoveryReplyVerificationUnavailable(error.code)
    );
  if (diagnostic.stage === "host.lifecycle")
    return diagnostic.reasonCode === "HOST_DEADLINE_EXCEEDED";
  if (diagnostic.stage === "host.runner_result")
    return (
      diagnostic.reasonCode === "HOST_UNSAFE_MODEL_REPLY" ||
      (diagnostic.reasonCode === "HOST_RUNNER_FAILURE" &&
        isRecoverableRecoveryRunnerFailure(
          error.code,
          diagnostic.runnerDiagnostic?.reasonCode,
        ))
    );
  // Only actual tool execution/transport failures, never authentication or grants.
  return (
    ["mcp.tool_call", "mcp.tool_result"].includes(diagnostic.stage) &&
    ![
      "MCP_HTTP_UNAUTHENTICATED",
      "MCP_HTTP_FORBIDDEN",
      "HOST_TOOL_GRANT_MISMATCH",
      "HOST_TOOL_NOT_GRANTED",
    ].includes(diagnostic.reasonCode)
  );
}

export function mcpReplyFallbackMode(
  error: unknown,
): "saved-text" | "acknowledgement" | undefined {
  if (!(error instanceof CommerceHostError)) return;
  if (mcpAvailabilityCode(error)) return "saved-text";
  const diagnostic = error.diagnostic;
  if (
    (diagnostic?.stage === "mcp.tool_list" &&
      [
        "MCP_TOOL_BINDINGS_UNAVAILABLE",
        "MCP_TOOL_DESCRIPTOR_INVALID",
        "MCP_TOOL_LIST_PAGINATED",
        "MCP_TOOL_LIST_TOO_LARGE",
      ].includes(diagnostic.reasonCode)) ||
    (diagnostic?.stage === "mcp.tool_result" &&
      [
        "MCP_TOOL_ERROR_FLAG_MISMATCH",
        "MCP_TOOL_RESULT_SCHEMA_INVALID",
      ].includes(diagnostic.reasonCode))
  )
    return "saved-text";
  if (
    (diagnostic?.stage === "mcp.authorization" && error.code === "DENIED") ||
    diagnostic?.reasonCode === "HOST_MANIFEST_GRANT_MISMATCH"
  )
    return "acknowledgement";
}

export type AiFailureFallback = Readonly<{
  replyText: string;
  basketProduct?: ConversationVerifiedProducts;
}>;
export type AiFailureFallbackInput = Readonly<{
  conversationId: string;
  shopId: string;
  checkoutRecoveryId: string | null;
  deadlineAt: number;
  inboundVersion?: number;
  mode?: ReturnType<typeof mcpReplyFallbackMode>;
}>;
export class AiFailureFallbackService {
  constructor(
    private readonly db: Pick<PrismaClient, "conversation"> = prisma,
    private readonly wrappers: WrapperReadPort = new PrismaConversationWrapperReadRepository(),
    private readonly now: () => number = Date.now,
    private readonly readBasketProduct = readFallbackBasketProduct,
  ) {}
  async prepare(
    input: AiFailureFallbackInput,
  ): Promise<AiFailureFallback | null> {
    // Leave a real delivery budget within the ORIGINAL claim. No renewed lease.
    if (
      !Number.isSafeInteger(input.deadlineAt) ||
      !input.checkoutRecoveryId ||
      input.deadlineAt - this.now() < AI_FAILURE_MIN_PREPARATION_SEND_MS
    )
      return null;
    const context = await this.wrappers.loadContext(input.conversationId);
    if (
      !context ||
      context === "TENANT_MISMATCH" ||
      context.shopId !== input.shopId ||
      !context.checkoutAvailable
    )
      return null;
    const selected = selectedCommonLayout(
      await this.wrappers.loadSlots(),
      context,
    );
    const row = await this.db.conversation.findUnique({
      where: { id: input.conversationId },
      select: {
        shopId: true,
        customerId: true,
        checkoutRecoveryId: true,
        checkoutRecovery: {
          select: {
            id: true,
            shopId: true,
            customerId: true,
            status: true,
            lineItems: true,
            updatedAt: true,
            outreachAttempts: recoveryReplyOfferAttempts,
            shop: { select: { platform: true, domain: true } },
          },
        },
      },
    });
    const recovery = row?.checkoutRecovery;
    if (
      !row ||
      (row.shopId !== null && row.shopId !== input.shopId) ||
      row.checkoutRecoveryId !== input.checkoutRecoveryId ||
      !recovery ||
      recovery.id !== input.checkoutRecoveryId ||
      recovery.shopId !== input.shopId ||
      !recovery.customerId ||
      (row.customerId !== null && row.customerId !== recovery.customerId) ||
      !["DETECTED", "MESSAGE_SENT", "ENGAGED"].includes(recovery.status)
    )
      return null;
    const language =
      selected?.reference.languageTag ??
      resolveModaConfigurationLocale(
        context.conversationLanguageTag ?? context.merchantLanguageTag,
      );
    const fallback = prepareRecoveryReplyFallback({
      languageTag: language,
      lineItems: recovery.lineItems,
      acknowledgementOnly: input.mode === "acknowledgement",
      offers: confirmedRecoveryReplyOffers(recovery.outreachAttempts, input.conversationId),
      now: this.now(),
    });
    if (!fallback) return null;
    if (input.mode === "acknowledgement")
      return { replyText: fallback.replyText };
    let basketProduct: ConversationVerifiedProducts | undefined;
    const platform = recovery.shop?.platform;
    if ((platform === "SHOPIFY" || platform === "WOOCOMMERCE") &&
        Array.isArray(recovery.lineItems) && recovery.updatedAt) {
      const savedPhoto = await resolveRecoveryReplyBasketPhoto({
        basket: recovery.lineItems,
        savedAt: recovery.updatedAt.toISOString(),
        hasPresentedProducts: false,
        shopId: input.shopId,
        shopDomain: recovery.shop.domain,
        platform,
      });
      basketProduct = savedPhoto?.verifiedProducts;
    }
    const lookupBudget = Math.min(
      2000,
      input.deadlineAt - this.now() - AI_FAILURE_MIN_PREPARATION_SEND_MS,
    );
    if (
      !basketProduct &&
      fallback.includesSavedBasket &&
      (platform === "SHOPIFY" || platform === "WOOCOMMERCE") &&
      input.mode !== "saved-text" &&
      input.inboundVersion !== undefined &&
      lookupBudget > 0
    ) {
      try {
        basketProduct = await this.readBasketProduct(
          {
            contractVersion: "commerce.v1",
            shopId: input.shopId,
            conversationId: input.conversationId,
            checkoutRecoveryId: recovery.id,
            inboundVersion: input.inboundVersion,
          },
          recovery.lineItems,
          platform,
          AbortSignal.timeout(lookupBudget),
          recovery.shop.domain,
        );
      } catch {
        // Product lookup is optional. Keep the complete saved text.
      }
    }
    if (input.deadlineAt - this.now() < AI_FAILURE_MIN_PREPARATION_SEND_MS)
      return null;
    return {
      ...(basketProduct && { basketProduct }),
      replyText: fallback.replyText,
    };
  }
}
