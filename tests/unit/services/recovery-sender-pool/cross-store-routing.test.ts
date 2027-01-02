import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { WhatsAppInboundEvent } from "../../../../src/integration/whatsapp/types.js";
import type { RoutingClassifierInput } from "../../../../src/services/recovery-sender-pool/routing-classifier.js";
import type { RoutingPolicySnapshot } from "../../../../src/services/recovery-sender-pool/routing-policy.js";
import { CrossStoreRouting } from "../../../../src/services/recovery-sender-pool/cross-store-routing.js";

const { readOwners } = vi.hoisted(() => ({ readOwners: vi.fn() }));
vi.mock(
  import("../../../../src/services/recovery-sender-pool/inbound-authority.js"),
  async (original) => ({ ...(await original()), readEligibleReplyOwners: readOwners }),
);

function owner(
  conversationId: string,
  shopId: string,
  threadId: string,
  canonicalRecipient: string,
) {
  return {
    conversationId,
    shopId,
    threadId,
    routeId: shopId + "-route",
    checkoutRecoveryId: conversationId + "-checkout",
    canonicalRecipient,
    providerAccountId: "waba",
    providerPhoneNumberId: "phone",
  };
}

function setup(maxHistoryMessages = 8, customerPhone = "447700900001") {
  const canonical = customerPhone.replace(/^\+/, "");
  const live = owner("ski-conversation", "northline", "open-thread", canonical);
  const released = owner("beanie-conversation", "moda", "released-thread", canonical);
  readOwners.mockResolvedValue([live, released]);
  const db = {
    conversation: {
      findMany: vi.fn(async () =>
        [
          { basket: live, domain: "northline.example", title: "Ski Wax", history: "Will this work on snow?" },
          { basket: released, domain: "moda.example", title: "Beanie", history: "I meant the navy one." },
        ].map(({ basket, domain, title, history }) => ({
          id: basket.conversationId,
          checkoutRecovery: {
            id: basket.checkoutRecoveryId,
            shopId: basket.shopId,
            shop: { domain },
            lineItems: [{ title, quantity: 1, customerNote: "excluded" }],
            lastExternalActivityAt: new Date(),
          },
          messages: [{ direction: "INBOUND", content: history }],
        })),
      ),
    },
  } as unknown as PrismaClient;
  const stored = new Map<string, string>();
  const cache = {
    get: vi.fn(async (key: string) => stored.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      if (stored.has(key)) return null;
      stored.set(key, value);
      return "OK";
    }),
    eval: vi.fn(async (_lua, _keys, key: string, expected: string, updated: string) => {
      if (stored.get(key) !== expected) return 0;
      if (updated) stored.set(key, updated);
      else stored.delete(key);
      return 1;
    }),
  };
  const classify = vi.fn();
  const send = vi.fn(async () => ({ kind: "sent" as const, providerMessageId: "store-prompt" }));
  const persist = vi.fn(async () => ({ version: 4 }));
  const enqueue = vi.fn(async () => {});
  const routing = new CrossStoreRouting(db, {
    cache: cache as never,
    classify,
    send,
    persist: persist as never,
    activeShop: async () => true,
    moderate: async () => true,
    recordReachability: async () => undefined,
    policy: async () => ({
      decisionTTLms: 60_000,
      environment: "test",
      verifiedShopId: null,
      policy: {
        enabled: true,
        modelBinding: { kind: "FIXED_CATALOGUE" },
        input: { maxHistoryMessages, maxCandidates: 8 },
      },
    }) as RoutingPolicySnapshot,
  });
  const event: WhatsAppInboundEvent = {
    schemaVersion: 1,
    provider: "whatsapp",
    providerAccountId: "waba",
    providerPhoneNumberId: "phone",
    providerMessageId: "original-question",
    customerPhone,
    contextMessageId: null,
    occurredAt: new Date(Date.now() - 1_000).toISOString(),
    content: { type: "text", text: "How many of the beanies do you have left?" },
  };
  return { db, live, released, routing, event, classify, send, persist, enqueue };
}

describe("cross-store basket routing", () => {
  it.each([
    {
      number: "+33612345678",
      question: "De quelle boutique ou de quel panier s’agit-il ?",
      instructions: "Répondez avec le numéro. Je reprendrai votre question initiale.",
    },
    {
      number: "351912345678",
      question: "A que loja ou carrinho se refere a sua pergunta?",
      instructions: "Responda com o número. Usarei a sua pergunta inicial.",
    },
    {
      number: "+32470123456",
      question: "Which store or basket is your question about?",
      instructions: "Reply with the number. I’ll use your original question.",
    },
  ])("renders numbered choices for the phone region of $number", async ({
    number,
    question,
    instructions,
  }) => {
    const f = setup(8, number);
    f.classify.mockResolvedValue({ kind: "decision", decision: { role: "CLARIFY" } });

    expect(await f.routing.handleQuestion(f.event, f.enqueue)).toBe(true);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(f.event, "AMBIGUOUS_REMINDER", {
      choicePrompt: {
        text: [question, "1. moda.example", "2. northline.example", instructions].join("\n"),
        candidateIds: [f.live.conversationId, f.released.conversationId],
      },
    });
  });

  it.each([
    { budget: 25, perBasket: 12 },
    { budget: 7, perBasket: 3 },
    { budget: 0, perBasket: 0 },
  ])("allows $perBasket messages per basket with a history budget of $budget", async ({
    budget,
    perBasket,
  }) => {
    const f = setup(budget);
    f.classify.mockResolvedValue({ kind: "decision", decision: { role: "CLARIFY" } });

    await f.routing.handleQuestion(f.event, f.enqueue);

    expect(f.db.conversation.findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        select: expect.objectContaining({
          messages: expect.objectContaining({ take: perBasket }),
        }),
      }),
    );
  });

  it("compares recent history and product titles from both threads and routes to the released basket", async () => {
    const f = setup();
    f.classify.mockImplementation(async (input: RoutingClassifierInput) => {
      expect(input.text).toBe("How many of the beanies do you have left?");
      expect(input.verifiedShopId).toBeNull();
      expect(input.basketComparison).toBe("platform");
      expect(input.candidates).toMatchObject([
        { conversationId: "ski-conversation", facts: {
          lineItems: [{ title: "Ski Wax" }],
          recentMessages: [{ role: "user", content: "Will this work on snow?" }],
        } },
        { conversationId: "beanie-conversation", facts: {
          lineItems: [{ title: "Beanie" }],
          recentMessages: [{ role: "user", content: "I meant the navy one." }],
        } },
      ]);
      expect(JSON.stringify(input)).not.toContain("customerNote");
      return { kind: "decision", decision: {
        role: "NEW_QUESTION",
        selectedConversationId: f.released.conversationId,
        selectedRouteId: f.released.routeId,
      } };
    });

    expect(await f.routing.handleQuestion(f.event, f.enqueue)).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.persist).toHaveBeenCalledExactlyOnceWith(
      f.db, f.event, f.released, "active", [f.live.conversationId, f.released.conversationId],
    );
    expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(f.released.conversationId, 4);
  });

  it("offers numbered stores when uncertain and sends the original question only to the chosen store", async () => {
    const f = setup();
    f.classify.mockResolvedValue({ kind: "decision", decision: { role: "CLARIFY" } });
    expect(await f.routing.handleQuestion(f.event, f.enqueue)).toBe(true);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(f.event, "AMBIGUOUS_REMINDER", {
      choicePrompt: {
        text: expect.stringContaining("1. moda.example\n2. northline.example"),
        candidateIds: [f.live.conversationId, f.released.conversationId],
      },
    });
    expect(f.persist).not.toHaveBeenCalled();

    const choice = {
      ...f.event,
      occurredAt: new Date().toISOString(),
      providerMessageId: "numeric-reply",
      content: { type: "text" as const, text: "1" },
    };
    expect(await f.routing.handleSelection({ ...choice, contextMessageId: "unrelated" }, f.enqueue)).toBe(false);
    expect(f.persist).not.toHaveBeenCalled();
    expect(await f.routing.handleSelection(choice, f.enqueue)).toBe(true);
    expect(f.persist).toHaveBeenCalledExactlyOnceWith(
      f.db, f.event, f.released, "active", [f.live.conversationId, f.released.conversationId],
    );
    expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(f.released.conversationId, 4);
    expect(await f.routing.handleSelection(choice, f.enqueue)).toBe(false);
  });

  it("does not use a number to route to a basket that became ineligible", async () => {
    const f = setup();
    f.classify.mockResolvedValue({ kind: "decision", decision: { role: "CLARIFY" } });
    await f.routing.handleQuestion(f.event, f.enqueue);
    readOwners.mockResolvedValue([f.live]);
    expect(await f.routing.handleSelection({
      ...f.event,
      occurredAt: new Date().toISOString(),
      providerMessageId: "late-choice",
      content: { type: "text", text: "1" },
    }, f.enqueue)).toBe(true);
    expect(f.persist).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
  });
});
