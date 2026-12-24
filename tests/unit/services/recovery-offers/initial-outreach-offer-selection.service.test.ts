import { RECOVERY_EXECUTION_DEFAULTS } from "../../../../src/services/platform-configuration/contracts.js";
import { describe, expect, it, vi } from "vitest";
import { CommerceModelInvocationFailure } from "@modainteract/moda-interact-shared/commerce/runner";
import { CommerceHostError } from "../../../../src/commerce/mcp-client.js";
import { hostDiagnostic } from "../../../../src/commerce/host-diagnostics.js";
import { InitialOutreachOfferSelectionService } from "../../../../src/services/recovery-offers/initial-outreach-offer-selection.service.js";
import { InitialOutreachAgentContextService } from "../../../../src/services/recovery-offers/initial-outreach-agent-context.service.js";
import type { runInitialOutreachOfferAgent } from "../../../../src/agents/initial-outreach-offer.agent.js";

describe("InitialOutreachOfferSelectionService", () => {
  it("resolves current LIVE limits on every attempt after caching the production context builder", async () => {
    const platform = {
      id: "platform-budget",
      scope: "PLATFORM",
      shopId: null,
      merchantPricingPlanId: null,
      budgetSchemaVersion: 1,
      editVersion: 1,
      budget: {
        deadlineMs: 45_000,
        outputTokens: 512,
        initialOutreachToolCalls: 16,
      },
    };
    const merchant = {
      ...platform,
      id: "shopify-budget",
      scope: "SHOP",
      shopId: "shopify-shop",
      budget: {
        deadlineMs: 12_000,
        outputTokens: 180,
        initialOutreachToolCalls: 6,
      },
    };
    const pricePlan = {
      ...platform,
      id: "woo-plan-budget",
      scope: "PRICE_PLAN",
      merchantPricingPlanId: "growth-pricing",
      budget: { outputTokens: 220, initialOutreachToolCalls: 12 },
    };
    const findPolicyRows = vi
      .fn()
      .mockResolvedValueOnce([platform, merchant])
      .mockResolvedValueOnce([platform, pricePlan])
      .mockResolvedValueOnce([
        platform,
        {
          ...merchant,
          editVersion: 2,
          budget: {
            deadlineMs: 18_000,
            outputTokens: 520,
            initialOutreachToolCalls: 22,
          },
        },
      ])
      .mockResolvedValueOnce([]);
    const transaction = {
      subscription: {
        findUnique: vi.fn(
          async ({ where }: { where: { shopId: string } }) =>
            where.shopId === "woo-shop"
              ? {
                  status: "ACTIVE",
                  planId: "growth",
                  plan: { shopifyPlanHandle: "growth" },
                }
              : null,
        ),
      },
      merchantPricingPlan: {
        findUnique: vi.fn(async () => ({ id: "growth-pricing" })),
      },
      commerceModelPolicy: { findMany: findPolicyRows },
    };
    const db = {
      $transaction: vi.fn((read: (tx: typeof transaction) => unknown) =>
        read(transaction),
      ),
    };
    const agent = vi.fn<typeof runInitialOutreachOfferAgent>().mockResolvedValue({
      kind: "FAILURE",
      code: "DENIED",
      reasonCode: "OUTREACH_EVALUATION_DENIED",
      retryable: false,
      optionalEnrichmentFailure: "MCP_UNAVAILABLE",
    });
    const build = vi
      .spyOn(InitialOutreachAgentContextService.prototype, "build")
      .mockImplementation(
        async ({ shopId }) =>
          ({
            shopId,
            platform: shopId === "woo-shop" ? "WOOCOMMERCE" : "SHOPIFY",
            basket: { generation: 1 },
          }) as Awaited<ReturnType<InitialOutreachAgentContextService["build"]>>,
      );
    try {
      const service = new InitialOutreachOfferSelectionService({
        db: db as never,
        environment: "TEST",
        agent,
        readExecutionPolicy: async () => ({
          ...RECOVERY_EXECUTION_DEFAULTS,
          initialOutreachDeadlineMs: 30_000,
          initialOutreachOutputTokens: 384,
          initialOutreachMaxToolCalls: 14,
        }),
      });
      const signal = new AbortController().signal;
      const resolveAttempt = (shopId: string, sequence: number) =>
        service.resolve({
          shopId,
          checkoutRecoveryId: `${shopId}-recovery-${sequence}`,
          outreachAttemptId: `${shopId}-attempt-${sequence}`,
          signal,
        });
      await resolveAttempt("shopify-shop", 1);
      await resolveAttempt("woo-shop", 1);
      await resolveAttempt("shopify-shop", 2);

      expect(
        agent.mock.calls.map(([, { maxMcpCalls, executionLimits }]) => ({
          maxMcpCalls,
          toolCalls: executionLimits?.toolCalls,
          deadlineMs: executionLimits?.deadlineMs,
          outputTokens: executionLimits?.outputTokens,
        })),
      ).toEqual([
        { maxMcpCalls: 6, toolCalls: 6, deadlineMs: 12_000, outputTokens: 180 },
        { maxMcpCalls: 12, toolCalls: 12, deadlineMs: 30_000, outputTokens: 220 },
        { maxMcpCalls: 14, toolCalls: 14, deadlineMs: 18_000, outputTokens: 384 },
      ]);
      await expect(resolveAttempt("woo-shop", 2)).rejects.toMatchObject({
        name: "LiveBudgetPolicyError",
        reasonCode: "PLATFORM_DEFAULT_MISSING",
      });
      expect(db.$transaction).toHaveBeenCalledTimes(4);
      expect(agent).toHaveBeenCalledTimes(3);
    } finally {
      build.mockRestore();
    }
  });

  it("hands the failed MCP enrichment to the fallback without more catalogue reads", async () => {
    const failure = {
      kind: "FAILURE",
      code: "DENIED",
      reasonCode: "OUTREACH_EVALUATION_DENIED",
      retryable: false,
      optionalEnrichmentFailure: "MCP_UNAVAILABLE",
    } as const;
    const contextBuilder = { build: vi.fn(async () => ({}) as never) };
    const revalidateCurrentOutreachOffer = vi.fn();
    const service = new InitialOutreachOfferSelectionService({
      contextBuilder,
      agent: async () => failure,
      revalidator: { revalidateCurrentOutreachOffer, validateAdmission: vi.fn() },
    });

    await expect(service.resolve({
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
    })).resolves.toMatchObject({ result: failure });
    expect(contextBuilder.build).toHaveBeenCalledOnce();
    expect(revalidateCurrentOutreachOffer).not.toHaveBeenCalled();
  });

  it.each([
    { requested: 120, ceiling: 96, effective: 96 },
    { requested: 80, ceiling: 96, effective: 80 },
  ])(
    "enforces the configured outreach ceiling with %j",
    async ({ requested, ceiling, effective }) => {
      const agent = vi.fn(
        async () =>
          ({
            kind: "FAILURE",
            code: "DENIED",
            reasonCode: "TEST",
            retryable: false,
          }) as const,
      );
      const service = new InitialOutreachOfferSelectionService({
        contextBuilder: { build: async () => ({}) as never },
        agent: agent as never,
        revalidator: {
          revalidateCurrentOutreachOffer: vi.fn(
            async () =>
              ({
                kind: "FAILURE",
                reasonCode: "TEST",
                retryable: false,
              }) as const,
          ),
          validateAdmission: vi.fn(),
        },
        readExecutionPolicy: async () => ({
          ...RECOVERY_EXECUTION_DEFAULTS,
          initialOutreachToolCalls: requested,
          initialOutreachMaxToolCalls: ceiling,
          initialOutreachMaxProductDetailReads: requested + 1,
        }),
      });
      await service.resolve({
        shopId: "shop-1",
        checkoutRecoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
      });
      expect(agent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          maxMcpCalls: effective,
          executionLimits: expect.objectContaining({
            toolCalls: effective,
            maxProductDetailReads: effective,
          }),
        }),
      );
    },
  );

  it("builds BG010 input from the exact outreach attempt and returns its validated decision", async () => {
    const builtContext = {
      shopId: "shop-1",
      outreachAttemptId: "attempt-1",
    } as never;
    const agentResult = {
      kind: "NO_VERIFIED_OFFER",
      reason: "POLICY_NONE",
      discoveryIncomplete: false,
    } as never;
    const signal = new AbortController().signal;
    const contextBuilder = { build: vi.fn(async () => builtContext) };
    const modelInvoker = vi.fn();
    const agent = vi.fn(async () => agentResult);
    const admissionToken = {
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      generation: 1,
      fingerprint: "fingerprint",
      mode: "NONE",
      authorisedDiscountIds: [],
      priceReconciliation: null,
      sourceFence: null,
    };
    const revalidator = {
      revalidateCurrentOutreachOffer: vi.fn(async () => ({
        kind: "NO_VERIFIED_OFFER" as const,
        result: agentResult,
        context: builtContext,
        admissionToken,
      })),
      validateAdmission: vi.fn(async () => true),
    };
    const service = new InitialOutreachOfferSelectionService({
      environment: "TEST" as never,
      contextBuilder: contextBuilder as never,
      modelInvoker: modelInvoker as never,
      agent: agent as never,
      revalidator: revalidator as never,
    });

    const result = await service.resolve({
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      signal,
    });

    expect(contextBuilder.build).toHaveBeenCalledWith({
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      signal,
    });
    expect(contextBuilder.build).toHaveBeenCalledTimes(2);
    expect(agent).toHaveBeenCalledWith(
      builtContext,
      expect.objectContaining({ signal, modelInvoker }),
    );
    expect(revalidator.revalidateCurrentOutreachOffer).toHaveBeenCalledWith({
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      proposed: agentResult,
      signal,
      allowCheckoutValidation: true,
      readBudgetMs: 15_000,
      discountSourceReadTimeoutMs: 10_000,
      maxProductDetailReads: 5,
    });
    expect(result).toEqual({
      result: agentResult,
      context: builtContext,
      currentContext: builtContext,
      signal,
      admissionToken,
    });
  });

  it.each([
    [
      "retryable MCP unavailability",
      new CommerceHostError("UNAVAILABLE", true),
      "MCP_UNAVAILABLE",
    ],
    [
      "a denied MCP tool session",
      new CommerceHostError(
        "DENIED",
        false,
        hostDiagnostic("mcp.authorization", "MCP_HTTP_FORBIDDEN", {
          statusCode: 403,
        }),
      ),
      "MCP_UNAVAILABLE",
    ],
    [
      "typed model invocation failure",
      new CommerceModelInvocationFailure({
        stage: "model.invoke",
        reasonCode: "MODEL_INVOCATION_FAILED",
      }),
      "AI_UNAVAILABLE",
    ],
  ] as const)(
    "classifies %s as optional enrichment",
    async (_label, failure, trigger) => {
      const builtContext = {
        shopId: "shop-1",
        outreachAttemptId: "attempt-1",
      } as never;
      const contextBuilder = { build: vi.fn(async () => builtContext) };
      const service = new InitialOutreachOfferSelectionService({
        environment: "TEST" as never,
        contextBuilder: contextBuilder as never,
        agent: vi.fn(async () => {
          throw failure;
        }) as never,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });

      await expect(
        service.resolve({
          shopId: "shop-1",
          checkoutRecoveryId: "recovery-1",
          outreachAttemptId: "attempt-1",
        }),
      ).rejects.toMatchObject({
        name: "InitialOfferEnrichmentError",
        trigger,
        cause: failure,
      });
    },
  );

  it.each([
    new Error("programming failure"),
    new CommerceHostError("DENIED", false),
    new CommerceHostError("CONFIGURATION", false),
  ])(
    "propagates unclassified or mandatory agent failures unchanged",
    async (failure) => {
      const builtContext = {
        shopId: "shop-1",
        outreachAttemptId: "attempt-1",
      } as never;
      const contextBuilder = { build: vi.fn(async () => builtContext) };
      const service = new InitialOutreachOfferSelectionService({
        environment: "TEST" as never,
        contextBuilder: contextBuilder as never,
        agent: vi.fn(async () => {
          throw failure;
        }) as never,
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });

      await expect(
        service.resolve({
          shopId: "shop-1",
          checkoutRecoveryId: "recovery-1",
          outreachAttemptId: "attempt-1",
        }),
      ).rejects.toBe(failure);
    },
  );

  it("preserves cancellation of the outreach when MCP fails at the same time", async () => {
    const controller = new AbortController();
    const stop = new Error("outreach cancelled");
    const mcpError = new CommerceHostError(
      "CANCELLED",
      false,
      hostDiagnostic("mcp.connection", "HOST_CANCELLED"),
    );
    const contextBuilder = { build: vi.fn(async () => ({}) as never) };
    const service = new InitialOutreachOfferSelectionService({
      contextBuilder,
      agent: async () => {
        controller.abort(stop);
        throw mcpError;
      },
    });

    await expect(
      service.resolve({
        shopId: "shop-1",
        checkoutRecoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        signal: controller.signal,
      }),
    ).rejects.toBe(stop);
  });
});
