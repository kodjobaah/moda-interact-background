import { describe, expect, it, vi } from "vitest";

vi.mock(
  "../../../src/services/platform-configuration/consumers.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../src/services/platform-configuration/consumers.js")
      >();
    const { DELIVERY_CONTINUITY_DEFAULTS } =
      await import("../../../src/services/platform-configuration/delivery-continuity-policy.js");
    const { RECOVERY_EXECUTION_DEFAULTS } =
      await import("../../../src/services/platform-configuration/contracts.js");
    return {
      ...actual,
      readDeliveryContinuityPolicy: vi.fn(
        async () => DELIVERY_CONTINUITY_DEFAULTS,
      ),
      readRecoveryExecutionPolicy: vi.fn(
        async () => RECOVERY_EXECUTION_DEFAULTS,
      ),
    };
  },
);
import type {
  RenderConversationResponseInput,
  WrapperRenderResult,
} from "../../../src/services/conversation-wrappers/contracts.js";

vi.mock("../../../src/lib/db.js", () => ({ default: {} }));
vi.mock("../../../src/services/outbound-whatsapp-admission.service.js", () => ({
  runCommerceAgentAfterAdmission: async (input: any) => {
    if (input.admission.terminal) {
      await input.sendPreparedText({
        ...input.admission,
        to: input.to,
        text: "terminal response",
      });
      return null;
    }
    const result = await input.runAgent(input.context);
    return result;
  },
}));

import {
  ConversationTurnProcessor,
  PROCESSING_LEASE_MS,
} from "../../../src/services/conversation-turn-processor.service.js";

import { registerSchedulingCases } from "./conversation-turn-processor/facade-scheduling.cases.js";
import { registerClaimAndStateCases } from "./conversation-turn-processor/facade-claims-and-state.cases.js";
import { registerContextCases } from "./conversation-turn-processor/facade-context.cases.js";
import { registerAbuseAdmissionCases } from "./conversation-turn-processor/facade-abuse-admission.cases.js";
import { registerOutboundCases } from "./conversation-turn-processor/facade-outbound.cases.js";
import { registerAgentRaceCases } from "./conversation-turn-processor/facade-agent-races.cases.js";
import { registerAiWrapperCases } from "./conversation-turn-processor/ai-wrapper.cases.js";
import { registerTerminalFailureCases } from "./conversation-turn-processor/terminal-failure.cases.js";

import { registerResponseDeferralCases } from "./conversation-turn-processor/response-deferral.cases.js";

const first = new Date("2026-09-08T12:00:00.000Z");

function state(overrides: Partial<any> = {}) {
  return {
    inboundVersion: 3,
    lastProcessedVersion: 0,
    lastInboundAt: new Date(first.getTime() + 3_000),
    pendingTurnStartedAt: first,
    processingInboundVersion: null,
    processingStartedAt: null,
    ...overrides,
  };
}

function harness(overrides: Partial<any> = {}) {
  const queue = { add: vi.fn().mockResolvedValue(undefined) };
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  const conversation = {
    getTurnState: vi.fn().mockResolvedValue(state()),
    claimTurn: vi.fn(
      async (
        conversationId: string,
        inboundVersion: number,
        claimedAt: Date,
      ) => ({ conversationId, inboundVersion, claimedAt }),
    ),

    completeTurn: vi.fn().mockResolvedValue(true),
    releaseTurn: vi.fn().mockResolvedValue(true),
    suppressStaleTurn: vi.fn().mockResolvedValue(true),
    hasChanged: vi.fn().mockResolvedValue(false),
    applyDetectedLanguage: vi.fn().mockResolvedValue(true),
  };
  const admission = {
    hasConfirmedAgentTurnReceipt: vi.fn().mockResolvedValue(false),
    resumePreparedAgentTurn: vi.fn().mockResolvedValue(null),
    reserve: vi.fn().mockResolvedValue({
      kind: "admitted",
      messageId: "message-1",
      conversationId: "conversation-1",
      terminal: false,
    }),
    sendPreparedText: vi.fn().mockResolvedValue({
      kind: "admitted",
      messageId: "message-1",
      conversationId: "conversation-1",
      terminal: false,
    }),
    failPrepared: vi.fn().mockResolvedValue(undefined),
  };
  const abuseAdmission = {
    admitSettledTurn: vi.fn().mockResolvedValue({ kind: "allowed" }),
  };
  const aiWrapper = {
    renderConversationResponse: vi.fn(
      async (
        input: RenderConversationResponseInput,
      ): Promise<WrapperRenderResult> => ({
        kind: "no-wrapper" as const,
        body: input.responseBody,
        reason: "NOT_CONFIGURED" as const,
      }),
    ),
  };
  const runAgent = vi.fn().mockResolvedValue({
    replyText: "reply",
    detectedLanguageTag: null,
    detectedLanguageConfidence: null,
  });
  const loaded = {
    shopId: "shop-1",
    to: "+447700900000",
    customerPhone: "+447700900000",
    conversationType: "PRODUCT_SUPPORT" as const,
    checkoutRecoveryId: null,
    hasReplyContext: false,
    context: { conversation: { messages: [{ role: "user", content: "Hi" }] } },
    languageMessage: "Hi",
  };
  const now = overrides.now ?? (() => new Date(first.getTime() + 20_000));
  const runtimeConfig = overrides.runtimeConfig ?? {
    current: vi.fn().mockReturnValue({
      conversationQuietWindowMs: 3_000,
      conversationMaxSettleWindowMs: 10_000,
    }),
  };
  const loadTurn = vi.fn().mockResolvedValue(loaded);
  const processor = new ConversationTurnProcessor({
    currentRouteActive: overrides.currentRouteActive,
    queue,
    conversation,
    admission,
    abuseAdmission,
    loadTurn,
    runAgent,
    resolveAgentBudget: overrides.resolveAgentBudget,
    aiWrapper,
    getResult: (result: any) => result,
    now,
    runtimeConfig,
    logger,
  });

  return {
    processor,
    loadTurn,
    queue,
    conversation,
    admission,
    abuseAdmission,
    runAgent,
    aiWrapper,
    loaded,
    runtimeConfig,
    logger,
    ...overrides,
  };
}

const facadeContext = {
  harness,
  state,
  first,
  ConversationTurnProcessor,
  PROCESSING_LEASE_MS,
};

// Type-only import by case modules; no runtime cycle.
export type ConversationTurnFacadeContext = typeof facadeContext;

describe("ConversationTurnProcessor", () => {
  registerSchedulingCases(facadeContext);
  registerClaimAndStateCases(facadeContext);
  registerContextCases(facadeContext);
  registerAbuseAdmissionCases(facadeContext);
  registerOutboundCases(facadeContext);
  registerAgentRaceCases(facadeContext);
  registerAiWrapperCases(facadeContext);
  registerTerminalFailureCases(facadeContext);
  registerResponseDeferralCases(facadeContext);
});

it.each([60_000, 300_000])(
  "claims a recovery turn for exactly the configured %s milliseconds",
  async (deadlineMs) => {
    const resolvedBudget = { deadlineMs };
    const resolveAgentBudget = vi.fn().mockResolvedValue(resolvedBudget);
    const test = harness({ resolveAgentBudget });
    test.conversation.getTurnState.mockResolvedValue(state({
      pendingAiControlRevision: 7,
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
    }));
    test.loadTurn.mockResolvedValue({
      ...test.loaded,
      checkoutRecoveryId: "recovery-1",
      hasReplyContext: true,
    });
    await test.processor.process({ conversationId: "conversation-1", observedVersion: 3 });
    const claimedAt = new Date(first.getTime() + 20_000);
    const lease = { conversationId: "conversation-1", inboundVersion: 3, claimedAt };
    expect(resolveAgentBudget).toHaveBeenCalledWith({
      shopId: "shop-1",
      recoveryId: "recovery-1",
      conversationId: "conversation-1",
      inboundVersion: 3,
    });
    expect(test.conversation.claimTurn).toHaveBeenCalledWith(
      "conversation-1", 3, claimedAt, 7, deadlineMs,
    );
    expect(test.runAgent).toHaveBeenCalledWith(expect.anything(), {
      lease,
      deadlineAt: claimedAt.getTime() + deadlineMs - 15_000,
      resolvedBudget,
    });
  },
);

// Preserve the original standalone regression outside the describe block.
it("does not persist model language or send when the version/lease is stale", async () => {
  const test = harness();
  test.conversation.hasChanged
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  await test.processor.process({
    conversationId: "conversation-1",
    observedVersion: 3,
  });
  expect(test.conversation.applyDetectedLanguage).not.toHaveBeenCalled();
  expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
  expect(test.admission.failPrepared).not.toHaveBeenCalled();
});

it("re-enqueues a newer inbound before reserving an AGENT outbound", async () => {
  const test = harness();
  test.conversation.hasChanged.mockResolvedValue(true);
  test.conversation.getTurnState
    .mockResolvedValueOnce(state())
    .mockResolvedValueOnce(
      state({
        inboundVersion: 4,
        processingInboundVersion: 3,
        processingStartedAt: new Date(first.getTime() + 20_000),
      }),
    );

  await test.processor.process({
    conversationId: "conversation-1",
    observedVersion: 3,
  });

  expect(test.admission.reserve).not.toHaveBeenCalled();
  expect(test.runAgent).not.toHaveBeenCalled();
  expect(test.conversation.releaseTurn).toHaveBeenCalledWith(
    expect.objectContaining({
      conversationId: "conversation-1",
      inboundVersion: 3,
      claimedAt: expect.any(Date),
    }),
  );
  expect(test.queue.add).toHaveBeenCalledWith(
    "process-conversation-turn",
    { conversationId: "conversation-1", observedVersion: 4 },
    expect.objectContaining({ jobId: "conversation-turn__conversation-1__4" }),
  );
});

it("suppresses a recovery AI turn in HUMAN mode without losing customer ingress", async () => {
  const test = harness();
  test.conversation.getTurnState.mockResolvedValue(
    state({
      pendingAiControlRevision: 3,
      controlRevision: 3,
    }),
  );
  const ownership = {
    readTurnOwnership: vi.fn().mockResolvedValue({
      conversationId: "conversation-1",
      shopId: "shop-1",
      recoveryId: "recovery",
      mode: "HUMAN",
      revision: 3,
    }),
    checkAutomatedTurn: vi.fn().mockResolvedValue({
      kind: "suppressed",
      reason: "human-controlled",
      phase: "before-agent",
    }),
  };
  const processor = new ConversationTurnProcessor({
    queue: test.queue,
    conversation: test.conversation,
    admission: test.admission,
    abuseAdmission: test.abuseAdmission,
    ownership,
    loadTurn: vi.fn().mockResolvedValue(test.loaded),
    runAgent: test.runAgent,
    aiWrapper: test.aiWrapper,
    getResult: (result: any) => result,
    now: () => new Date(first.getTime() + 20_000),
    runtimeConfig: test.runtimeConfig,
    logger: test.logger,
  });
  await processor.process({
    conversationId: "conversation-1",
    observedVersion: 3,
  });
  expect(ownership.checkAutomatedTurn).toHaveBeenCalledWith({
    conversationId: "conversation-1",
    expectedRevision: 3,
    phase: "before-agent",
    shopId: "shop-1",
  });
  expect(test.runAgent).not.toHaveBeenCalled();
  expect(test.admission.reserve).not.toHaveBeenCalled();
  expect(test.conversation.completeTurn).toHaveBeenCalled();
});

it("does not send a model result after HUMAN takeover and subsequent AI resume", async () => {
  const test = harness();
  test.conversation.getTurnState.mockResolvedValue(
    state({
      pendingAiControlRevision: 2,
      controlRevision: 2,
    }),
  );
  const ownership = {
    readTurnOwnership: vi.fn().mockResolvedValue({
      conversationId: "conversation-1",
      shopId: "shop-1",
      recoveryId: "recovery",
      mode: "AI",
      revision: 2,
    }),
    checkAutomatedTurn: vi
      .fn()
      .mockResolvedValueOnce({ kind: "allowed", phase: "before-agent" })
      .mockResolvedValueOnce({ kind: "allowed", phase: "before-agent" })
      .mockResolvedValueOnce({ kind: "allowed", phase: "after-await" })
      .mockResolvedValueOnce({
        kind: "suppressed",
        reason: "stale-control-revision",
        phase: "after-await",
      }),
  };
  const processor = new ConversationTurnProcessor({
    queue: test.queue,
    conversation: test.conversation,
    admission: test.admission,
    abuseAdmission: test.abuseAdmission,
    ownership,
    loadTurn: vi.fn().mockResolvedValue(test.loaded),
    runAgent: test.runAgent,
    aiWrapper: test.aiWrapper,
    getResult: (result: any) => result,
    now: () => new Date(first.getTime() + 20_000),
    runtimeConfig: test.runtimeConfig,
    logger: test.logger,
  });
  await processor.process({
    conversationId: "conversation-1",
    observedVersion: 3,
  });
  expect(test.runAgent).toHaveBeenCalledOnce();
  expect(test.admission.failPrepared).toHaveBeenCalledWith(
    "message-1",
    expect.objectContaining({ claimedAt: expect.any(Date) }),
  );
  expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
  expect(ownership.checkAutomatedTurn).toHaveBeenNthCalledWith(4, {
    conversationId: "conversation-1",
    expectedRevision: 2,
    phase: "after-await",
    shopId: "shop-1",
  });
});

it("does not dispatch or replace context when media composition outlives the host turn signal", async () => {
  const test = harness();
  const controller = new AbortController();
  test.runAgent.mockResolvedValue({
    replyText: "A grounded tree answer",
    commercePresentation: { signal: controller.signal },
  });
  test.aiWrapper.renderConversationResponse.mockImplementation(async () => {
    controller.abort();
    return {
      kind: "no-wrapper",
      reason: "NOT_CONFIGURED",
      body: "A grounded tree answer",
      deliveryPlan: {
        schemaVersion: 1,
        kind: "TEXT",
        body: "A grounded tree answer",
      },
    };
  });
  await test.processor.process({
    conversationId: "conversation-1",
    observedVersion: 3,
  });
  expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
  expect(test.admission.failPrepared).toHaveBeenCalledWith(
    "message-1",
    expect.objectContaining({ claimedAt: expect.any(Date) }),
  );
});

it("a HUMAN takeover while handback moderation awaits prevents model and provider work", async () => {
  const t = harness();
  t.conversation.getTurnState.mockResolvedValue(
    state({
      pendingAiControlRevision: 3,
      controlRevision: 3,
      controlMode: "AI",
    }),
  );
  let mode = "AI";
  const ownership = {
    readTurnOwnership: vi.fn(async () => ({
      conversationId: "conversation-1",
      shopId: "shop-1",
      recoveryId: null,
      mode,
      revision: 3,
    })),
    checkAutomatedTurn: vi.fn(async () =>
      mode === "AI"
        ? { kind: "allowed", ownership: { mode: "AI", revision: 3 } }
        : {
            kind: "suppressed",
            reason: "human-controlled",
            phase: "before-agent",
          },
    ),
  };
  const processor = new ConversationTurnProcessor({
    queue: t.queue,
    conversation: t.conversation,
    admission: t.admission,
    abuseAdmission: t.abuseAdmission,
    ownership: ownership as never,
    moderation: {
      moderatePending: async (_id, _pending, deadline) => {
        expect(deadline).toEqual(
          new Date(first.getTime() + 20000 + PROCESSING_LEASE_MS),
        );
        mode = "HUMAN";
        return "allowed";
      },
    },
    loadTurn: vi.fn().mockResolvedValue(t.loaded),
    runAgent: t.runAgent,
    aiWrapper: t.aiWrapper,
    getResult: (r: any) => r,
    now: () => new Date(first.getTime() + 20000),
    runtimeConfig: t.runtimeConfig,
    logger: t.logger,
  });
  await processor.process({
    conversationId: "conversation-1",
    observedVersion: 3,
  });
  expect(t.runAgent).not.toHaveBeenCalled();
  expect(t.admission.reserve).not.toHaveBeenCalled();
  expect(t.admission.sendPreparedText).not.toHaveBeenCalled();
});

it("carries the original AI claim deadline into optional media after a slow model and respects an earlier host deadline", async () => {
  let current = first.getTime() + 20000;
  const t = harness({ now: () => new Date(current) }),
    claimedAt = current,
    hostDeadline = claimedAt + 90000;
  t.runAgent.mockImplementation(async () => {
    current += 60000;
    return {
      replyText: "Grounded answer",
      commercePresentation: { deadlineAt: hostDeadline },
    };
  });
  await t.processor.process({
    conversationId: "conversation-1",
    observedVersion: 3,
  });
  expect(t.aiWrapper.renderConversationResponse).toHaveBeenCalledWith(
    expect.objectContaining({ mediaDeadlineAt: hostDeadline }),
  );
});

describe("sender ownership before delayed model work", () => {
  it("rejects expired/released owner before state, context, capacity or model access", async () => {
    const currentRouteActive = vi.fn(async () => false),
      f = harness({ currentRouteActive });
    await f.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(f.conversation.getTurnState).not.toHaveBeenCalled();
    expect(f.loadTurn).not.toHaveBeenCalled();
    expect(f.admission.reserve).not.toHaveBeenCalled();
    expect(f.runAgent).not.toHaveBeenCalled();
  });
  it("rechecks owner after turn claim before context or model", async () => {
    const currentRouteActive = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false),
      f = harness({ currentRouteActive });
    await f.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(f.conversation.claimTurn).toHaveBeenCalled();
    expect(f.loadTurn).not.toHaveBeenCalled();
    expect(f.runAgent).not.toHaveBeenCalled();
    expect(f.admission.reserve).not.toHaveBeenCalled();
  });
});
