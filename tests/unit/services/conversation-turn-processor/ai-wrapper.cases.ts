import {
  buildCompactRecoveryReplyDeliveryPlan,
  type PreparedWrapper,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import { messageBrandReceipt } from "../../../../src/services/conversation-delivery-plan.js";
import type { ConversationTurnProcessorDependencies } from "../../../../src/services/conversation-turn-processor.service.js";
import { wrapperApplicationKey } from "../../../../src/services/conversation-wrappers/application-key.js";
import { digest, stableJson } from "../../../../src/services/conversation-wrappers/projection.js";
import {
  commonLayoutBody,
  renderCommonLayoutBoundaries,
  type CommonLayoutReceipt,
} from "../../../../src/services/recovery-multipart/common-layout.js";
import { readCommonMultipartPreparation } from "../../../../src/services/recovery-multipart/preparation.js";
import { expect, it, vi } from "vitest";
import type { ConversationTurnFacadeContext } from "../conversation-turn-processor.service.test.js";

/** The real delivery service persists and moderates input.text before Meta. */
export function registerAiWrapperCases(context: ConversationTurnFacadeContext) {
  const {
    harness,
    ConversationTurnProcessor,
    first,
    state,
    PROCESSING_LEASE_MS,
  } = context;
  const rendered = (body: string) => ({
    kind: "rendered" as const,
    body,
    source: "AI" as const,
    messageIdentity: "message-1",
    wrapperDefinitionId: "published-ai",
    localeId: "locale-en",
    audience: "AI" as const,
    slotEditVersion: 7,
    languageTag: "en",
    contentHash: "hash",
    applicationKey: wrapperApplicationKey({
      conversationId: "conversation-1",
      messageIdentity: "message-1",
      source: "AI",
      wrapperDefinitionId: "published-ai",
      localeId: "locale-en",
      contentHash: "hash",
      editVersion: 7,
      responseDigest: "response-hash",
      body,
    }),
    responseDigest: "response-hash",
    replayed: false,
  });

  it("validates all verified products in a single checkout-button reply on the first attempt", async () => {
    const test = harness();
    test.conversation.getTurnState.mockResolvedValue(
      state({ controlMode: "AI", controlRevision: 0, pendingAiControlRevision: 0 }),
    );
    const pairs = [
      { productId: "gid://shopify/Product/101", variantId: null },
      { productId: "gid://shopify/Product/102", variantId: null },
    ];
    const answer = "Both coats are in stock.";
    const shopUrl = "https://shop.example";
    const checkoutUrl = `${shopUrl}/checkouts/resume`;
    const prepared: PreparedWrapper = {
      schemaVersion: 1,
      family: "MODA_CONVERSATION_WRAPPER",
      responseSlot: "response.body",
      header: [
        { kind: "variable", name: "shop.name" },
        { kind: "text", value: "\n" },
        { kind: "variable", name: "shop.websiteUrl" },
      ],
      body: [{ kind: "responseSlot", name: "response.body" }],
      footer: [],
      conditionals: [{
        when: "checkout.available",
        tokens: [
          { kind: "text", value: "\nReturn to checkout\n" },
          { kind: "variable", name: "checkout.url" },
        ],
      }],
    };
    const commonRef: CommonLayoutReceipt["commonRef"] = {
      schemaVersion: 1,
      definitionId: "published-ai",
      sourceHash: digest("fixture-wrapper"),
      localeId: "locale-en",
      languageTag: "en",
      contentHash: digest(stableJson(prepared)),
      prepared,
    };
    const variables = {
      "shop.name": "Shop",
      "shop.websiteUrl": shopUrl,
      "checkout.url": checkoutUrl,
    };
    const boundaries = renderCommonLayoutBoundaries(
      commonRef, variables, answer, "shop-1", "conversation-1",
    );
    if (!boundaries) throw new Error("Could not render the fixture reply");
    const commonLayout: CommonLayoutReceipt = {
      schemaVersion: 2,
      kind: "RECOVERY_COMMON_LAYOUT",
      shopId: "shop-1",
      commonRef,
      variables,
      boundaries,
    };
    const multipartPlan = buildCompactRecoveryReplyDeliveryPlan({
      answer,
      shopName: "Shop",
      shopUrl,
      checkoutUrl,
      locale: "en",
      maxDeliveryParts: 2,
      image: {
        schemaVersion: 1,
        shopId: "shop-1",
        ...pairs[0]!,
        productPairs: pairs,
        publicUrl: "https://media.example/coats.jpg",
        objectKey: `conversation-products/v1/${"a".repeat(64)}/${"b".repeat(64)}/${"c".repeat(64)}.jpg`,
        contentSha256: "c".repeat(64),
        contentType: "image/jpeg",
        byteLength: 100,
        width: 1125,
        height: 600,
      },
    });
    expect(multipartPlan.parts).toMatchObject([
      { role: "ANSWER", plan: { kind: "CTA_URL", image: { productPairs: pairs } } },
    ]);
    const wrapper = rendered(commonLayoutBody(commonLayout));
    test.aiWrapper.renderConversationResponse.mockResolvedValue({
      ...wrapper,
      audience: "SHARED",
      contentHash: commonRef.contentHash,
      commonLayout,
      multipartPlan,
      presentedPairs: pairs,
      applicationKey: wrapperApplicationKey({
        conversationId: "conversation-1",
        messageIdentity: wrapper.messageIdentity,
        source: wrapper.source,
        wrapperDefinitionId: wrapper.wrapperDefinitionId,
        localeId: wrapper.localeId,
        contentHash: commonRef.contentHash,
        editVersion: wrapper.slotEditVersion,
        responseDigest: wrapper.responseDigest,
        body: wrapper.body,
        commonLayout,
        multipartPlan,
      }),
    });
    const sendPreparedConversation = vi.fn<NonNullable<
      ConversationTurnProcessorDependencies<unknown, unknown>["admission"]["sendPreparedConversation"]
    >>(async (input) => {
      if (!input.commonLayout || !input.presentationReceipt)
        throw new Error("Missing checkout reply evidence");
      const prepared = readCommonMultipartPreparation(
        {
          plan: input.multipartPlan,
          policyRef: null,
          receipt: messageBrandReceipt(input.presentationReceipt),
        },
        input.commonLayout,
      );
      expect(prepared?.receipt.productPairs).toEqual(pairs);
      return { ...input, deliveryState: "pending" };
    });
    const processor = new ConversationTurnProcessor({
      ...test,
      admission: { ...test.admission, sendPreparedConversation },
      getResult: (result) => result,
      now: () => new Date(first.getTime() + 20_000),
    });

    await processor.process({ conversationId: "conversation-1", observedVersion: 3 });

    expect(sendPreparedConversation).toHaveBeenCalledOnce();
    expect(test.conversation.completeTurn).toHaveBeenCalledOnce();
  });

  it("carries only retained rendered pairs to presentation metadata while preserving omitted observed knowledge", async () => {
    const test = harness();
    const now = first.toISOString();
    const pairs = [
      { productId: "30", variantId: null },
      { productId: "10", variantId: null },
    ];
    const productContextUpdate = {
      schemaVersion: 1,
      shopId: "shop-1",
      conversationId: "conversation-1",
      platform: "WOOCOMMERCE",
      updatedAt: now,
      references: [...pairs, { productId: "20", variantId: null }]
        .reverse()
        .map((pair) => ({ ...pair, title: "Tree", observedAt: now })),
    };
    test.runAgent.mockResolvedValue({
      replyText: "model stock 7",
      commercePresentation: { envelope: {}, verified: {} },
      productContextUpdate,
    });
    test.aiWrapper.renderConversationResponse.mockResolvedValue({
      ...rendered("Tree\nStock: 2"),
      presentedPairs: pairs,
    });
    await test.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(test.admission.sendPreparedText).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Tree\nStock: 2",
        expectedInboundVersion: 3,
        productContextUpdate: expect.objectContaining({
          presentation: expect.objectContaining({ references: pairs }),
        }),
      }),
    );
  });
  it("does not submit proposed context when inbound changes during composition", async () => {
    const test = harness();
    test.runAgent.mockResolvedValue({
      replyText: "reply",
      commercePresentation: { envelope: {}, verified: {} },
      productContextUpdate: {},
    });
    test.aiWrapper.renderConversationResponse.mockImplementation(async () => {
      test.conversation.hasChanged.mockResolvedValue(true);
      test.conversation.getTurnState.mockResolvedValue({
        ...context.state(),
        inboundVersion: 4,
        processingInboundVersion: 3,
        processingStartedAt: new Date(first.getTime() + 20_000),
      });
      return rendered("composed B");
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
  it("does not submit context from refused composition or replayed application", async () => {
    for (const replay of [false, true]) {
      const test = harness();
      test.runAgent.mockResolvedValue({
        replyText: "reply",
        commercePresentation: { envelope: {}, verified: {} },
        productContextUpdate: {},
      });
      test.aiWrapper.renderConversationResponse.mockResolvedValue(
        replay
          ? { ...rendered("composed"), replayed: true }
          : { kind: "rejected", reason: "INVALID_INPUT" },
      );
      await test.processor.process({
        conversationId: "conversation-1",
        observedVersion: 3,
      });
      if (!replay)
        expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
      else
        expect(
          test.admission.sendPreparedText.mock.calls[0]?.[0],
        ).not.toHaveProperty("productContextUpdate");
    }
  });

  it.each([
    ["fr", 0.8, true],
    ["fr", 0.81, false],
    ["zu-ZA", 0.95, true],
    [null, null, true],
  ] as const)(
    "uses recovery wrapper fallback for language %s at confidence %s when expected",
    async (detectedLanguageTag, detectedLanguageConfidence, fallback) => {
      const test = harness();
      test.conversation.getTurnState.mockResolvedValue(
        state({
          pendingAiControlRevision: 3,
          controlRevision: 3,
          controlMode: "AI",
        }),
      );
      test.loadTurn.mockResolvedValue({
        ...test.loaded,
        checkoutRecoveryId: "recovery-1",
        conversationType: "RECOVERY",
        to: "33612345678",
        customerPhone: "33612345678",
        languageMessage: "Je voudrais votre aide",
      });
      test.runAgent.mockResolvedValue({
        replyText: "reply",
        detectedLanguageTag,
        detectedLanguageConfidence,
      });

      await test.processor.process({
        conversationId: "conversation-1",
        observedVersion: 3,
      });

      expect(test.conversation.applyDetectedLanguage).toHaveBeenCalledOnce();
      expect(test.aiWrapper.renderConversationResponse).toHaveBeenCalledOnce();
      const [request] =
        test.aiWrapper.renderConversationResponse.mock.calls[0]!;
      if (fallback) {
        expect(request.recoveryLanguageFallbackRecipient).toBe("33612345678");
      } else {
        expect(request).not.toHaveProperty("recoveryLanguageFallbackRecipient");
      }
      expect(request.responseBody).toBe("reply");
    },
  );

  it("sends exactly one fully composed AI reply, retaining original response and message identity", async () => {
    const test = harness();
    test.aiWrapper.renderConversationResponse.mockResolvedValue(
      rendered("Shop: reply. Visit the checkout."),
    );
    await test.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(test.runAgent).toHaveBeenCalledOnce();
    expect(
      test.aiWrapper.renderConversationResponse,
    ).toHaveBeenCalledExactlyOnceWith({
      conversationId: "conversation-1",
      messageIdentity: "message-1",
      responseBody: "reply",
      source: "AI",
      mediaDeadlineAt: first.getTime() + 20000 + PROCESSING_LEASE_MS,
    });
    expect(test.admission.sendPreparedText).toHaveBeenCalledOnce();
    expect(test.admission.sendPreparedText).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: "message-1",
        text: "Shop: reply. Visit the checkout.",
      }),
    );
    expect(test.logger.info).toHaveBeenCalledWith(
      "whatsapp.turn.ai_wrapper_composed",
      expect.objectContaining({
        applicationKey: rendered("Shop: reply. Visit the checkout.")
          .applicationKey,
        wrapperDefinitionId: "published-ai",
        slotEditVersion: 7,
      }),
    );
    expect(test.conversation.completeTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "conversation-1",
        inboundVersion: 3,
        claimedAt: expect.any(Date),
      }),
    );
  });

  it("passes through only when BG005 reports no published wrapper, using the same outbound path", async () => {
    const test = harness();
    await test.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(test.admission.sendPreparedText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "reply" }),
    );
    expect(test.aiWrapper.renderConversationResponse).toHaveBeenCalledOnce();
  });

  it.each(["rejected", "unavailable"] as const)(
    "fails closed for %s wrapper projection",
    async (kind) => {
      const test = harness();
      test.aiWrapper.renderConversationResponse.mockResolvedValue({
        kind,
        reason: "PREPARED_MISSING",
      });
      await test.processor.process({
        conversationId: "conversation-1",
        observedVersion: 3,
      });
      expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
      expect(test.admission.failPrepared).toHaveBeenCalledExactlyOnceWith(
        "message-1",
        expect.objectContaining({ claimedAt: expect.any(Date) }),
      );
      expect(test.conversation.completeTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: "conversation-1",
          inboundVersion: 3,
          claimedAt: expect.any(Date),
        }),
      );
      expect(test.logger.warn).toHaveBeenCalledWith(
        "whatsapp.turn.ai_wrapper_refused",
        expect.objectContaining({
          reason: "PREPARED_MISSING",
        }),
      );
    },
  );

  it("logs and propagates a BG005 database exception; no raw-text fallback", async () => {
    const test = harness();
    const failed = new Error("wrapper lookup failed");
    test.aiWrapper.renderConversationResponse.mockRejectedValue(failed);
    await expect(
      test.processor.process({
        conversationId: "conversation-1",
        observedVersion: 3,
      }),
    ).rejects.toBe(failed);
    expect(test.logger.error).toHaveBeenCalledWith(
      "whatsapp.turn.processing_failed",
      expect.objectContaining({
        errorName: "Error",
      }),
    );
    expect(test.admission.failPrepared).toHaveBeenCalledWith(
      "message-1",
      expect.objectContaining({ claimedAt: expect.any(Date) }),
    );
    expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
    expect(test.conversation.releaseTurn).toHaveBeenCalled();
  });

  it("logs and propagates cleanup exceptions without hiding the original failure", async () => {
    const test = harness();
    const originalError = new Error("lookup failure");
    const cleanupError = new Error("cleanup failure");
    test.aiWrapper.renderConversationResponse.mockRejectedValue(originalError);
    test.admission.failPrepared.mockRejectedValue(cleanupError);
    let thrown: unknown;
    try {
      await test.processor.process({
        conversationId: "conversation-1",
        observedVersion: 3,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AggregateError);
    const aggregate = thrown as AggregateError;
    expect(aggregate.message).toBe("AI_TURN_CLEANUP_FAILED");
    expect(aggregate.errors).toEqual([originalError, cleanupError]);
    expect(aggregate.cause).toBe(cleanupError);
    expect(test.logger.error).toHaveBeenCalledWith(
      "whatsapp.turn.cleanup_failed",
      expect.objectContaining({
        errorMessage: "cleanup failure",
      }),
    );
    expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
  });

  it("does not send when a customer turn changes while BG005 awaits its database read", async () => {
    const test = harness();
    test.aiWrapper.renderConversationResponse.mockResolvedValue(
      rendered("wrapped reply"),
    );
    test.conversation.hasChanged
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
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
    expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
    expect(test.admission.failPrepared).toHaveBeenCalledWith(
      "message-1",
      expect.objectContaining({ claimedAt: expect.any(Date) }),
    );
    expect(test.queue.add).toHaveBeenCalledWith(
      "process-conversation-turn",
      { conversationId: "conversation-1", observedVersion: 4 },
      expect.anything(),
    );
  });

  it("does not send after HUMAN takeover during the awaited wrapper read", async () => {
    const test = harness();
    test.conversation.getTurnState.mockResolvedValue(
      state({
        pendingAiControlRevision: 9,
        controlRevision: 9,
      }),
    );
    const ownership = {
      readTurnOwnership: vi.fn().mockResolvedValue({ revision: 9 }),
      checkAutomatedTurn: vi
        .fn()
        .mockResolvedValueOnce({ kind: "allowed" })
        .mockResolvedValueOnce({ kind: "allowed" })
        .mockResolvedValueOnce({ kind: "allowed" })
        .mockResolvedValueOnce({ kind: "allowed" })
        .mockResolvedValueOnce({ kind: "allowed" })
        .mockResolvedValueOnce({
          kind: "suppressed",
          reason: "stale-control-revision",
        }),
    };
    const processor = new ConversationTurnProcessor({
      queue: test.queue,
      conversation: test.conversation,
      admission: test.admission,
      abuseAdmission: test.abuseAdmission,
      loadTurn: vi.fn().mockResolvedValue(test.loaded),
      runAgent: test.runAgent,
      aiWrapper: test.aiWrapper,
      ownership,
      getResult: (result: {
        replyText: string;
        detectedLanguageTag: null;
        detectedLanguageConfidence: null;
      }) => result,
      now: () => new Date(first.getTime() + 20_000),
      runtimeConfig: test.runtimeConfig,
      logger: test.logger,
    });
    test.aiWrapper.renderConversationResponse.mockResolvedValue(
      rendered("should never send"),
    );
    await processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(ownership.checkAutomatedTurn).toHaveBeenCalledTimes(6);
    expect(test.admission.sendPreparedText).not.toHaveBeenCalled();
    expect(test.admission.failPrepared).toHaveBeenCalledWith(
      "message-1",
      expect.objectContaining({ claimedAt: expect.any(Date) }),
    );
  });

  it("does not compose or send another reply on redelivery of the same turn", async () => {
    const test = harness();
    await test.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    test.admission.reserve.mockResolvedValue({
      kind: "suppressed",
      reason: "duplicate",
    });
    await test.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(test.runAgent).toHaveBeenCalledTimes(1);
    expect(test.aiWrapper.renderConversationResponse).toHaveBeenCalledTimes(1);
    expect(test.admission.sendPreparedText).toHaveBeenCalledTimes(1);
  });

  it("sends only fully rendered content to the downstream moderation boundary", async () => {
    const test = harness();
    const provider = vi.fn();
    const moderateWholeText = vi.fn(
      async (text: string) => !text.includes("forbidden-wrapper-text"),
    );
    test.aiWrapper.renderConversationResponse.mockResolvedValue(
      rendered("forbidden-wrapper-text reply"),
    );
    test.admission.sendPreparedText.mockImplementation(
      async (admitted: { text: string }) => {
        if (await moderateWholeText(admitted.text))
          await provider(admitted.text);
        return {
          kind: "suppressed" as const,
          reason: "conversation-invalid" as const,
        };
      },
    );
    await test.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(moderateWholeText).toHaveBeenCalledWith(
      "forbidden-wrapper-text reply",
    );
    expect(provider).not.toHaveBeenCalled();
    expect(test.admission.sendPreparedText).toHaveBeenCalledTimes(1);
  });

  it("does not wrap deterministic terminal text or the non-model clarification path", async () => {
    const terminal = harness();
    terminal.admission.reserve.mockResolvedValue({
      kind: "admitted",
      messageId: "terminal",
      conversationId: "conversation-1",
      terminal: true,
    });
    await terminal.processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(
      terminal.aiWrapper.renderConversationResponse,
    ).not.toHaveBeenCalled();
    const clarification = harness();
    clarification.loaded.clarificationText = "Please clarify";
    const processor = new ConversationTurnProcessor({
      queue: clarification.queue,
      conversation: clarification.conversation,
      admission: clarification.admission,
      abuseAdmission: clarification.abuseAdmission,
      loadTurn: vi.fn().mockResolvedValue(clarification.loaded),
      runAgent: clarification.runAgent,
      aiWrapper: clarification.aiWrapper,
      getResult: (result: {
        replyText: string;
        detectedLanguageTag: null;
        detectedLanguageConfidence: null;
      }) => result,
      now: () => new Date(first.getTime() + 20_000),
      runtimeConfig: clarification.runtimeConfig,
      logger: clarification.logger,
    });
    await processor.process({
      conversationId: "conversation-1",
      observedVersion: 3,
    });
    expect(
      clarification.aiWrapper.renderConversationResponse,
    ).not.toHaveBeenCalled();
    expect(clarification.admission.sendPreparedText).toHaveBeenCalledTimes(1);
  });
}
