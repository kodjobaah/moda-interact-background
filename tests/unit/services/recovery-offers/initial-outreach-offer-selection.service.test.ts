import { RECOVERY_EXECUTION_DEFAULTS } from "../../../../src/services/platform-configuration/contracts.js";
import { describe, expect, it, vi } from "vitest";
import { CommerceModelInvocationFailure } from "@modainteract/moda-interact-shared/commerce/runner";
import { CommerceHostError } from "../../../../src/commerce/mcp-client.js";
import { hostDiagnostic } from "../../../../src/commerce/host-diagnostics.js";
import { InitialOutreachOfferSelectionService } from "../../../../src/services/recovery-offers/initial-outreach-offer-selection.service.js";

describe("InitialOutreachOfferSelectionService", () => {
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
