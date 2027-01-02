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
  const baskets = [
    { basket: live, domain: "northline.example", titles: ["Ski Wax"], history: "I asked about a beanie earlier." },
    { basket: released, domain: "moda.example", titles: ["Beanie"], history: "I meant the navy one." },
  ];
  const owners = [live, released];
  readOwners.mockResolvedValue(owners);
  function addBasket(id: string, shopId: string, domain: string, titles: string[]) {
    const basket = owner(id, shopId, "older-thread", canonical);
    baskets.push({ basket, domain, titles, history: "" });
    owners.push(basket);
    return basket;
  }
  const db = {
    conversation: {
      findMany: vi.fn(async () =>
        baskets.map(({ basket, domain, titles, history }) => ({
          id: basket.conversationId,
          checkoutRecovery: {
            id: basket.checkoutRecoveryId,
            shopId: basket.shopId,
            shop: { domain },
            lineItems: titles.map((title) => ({ title, quantity: 1, customerNote: "excluded" })),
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
  const event = {
    schemaVersion: 1,
    provider: "whatsapp",
    providerAccountId: "waba",
    providerPhoneNumberId: "phone",
    providerMessageId: "original-question",
    customerPhone,
    contextMessageId: null,
    occurredAt: new Date(Date.now() - 1_000).toISOString(),
    content: { type: "text", text: "Do you still have the navy one in stock?" },
  } satisfies WhatsAppInboundEvent;
  return { db, live, released, routing, event, classify, send, persist, enqueue, addBasket, owners };
}

function reply(event: WhatsAppInboundEvent, id: string, text: string): WhatsAppInboundEvent {
  return {
    ...event,
    occurredAt: new Date().toISOString(),
    providerMessageId: id,
    content: { type: "text", text },
  };
}

describe("cross-store basket routing", () => {
  it("routes a plural product reference only to the basket with that saved product", async () => {
    const f = setup();
    const question = reply(f.event, "beanies-question", "How many of the BEANIES do you have left?");

    expect(await f.routing.handleQuestion(question, f.enqueue)).toBe(true);
    expect(f.classify).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.persist).toHaveBeenCalledExactlyOnceWith(
      f.db, question, f.released, "active", f.owners.map((basket) => basket.conversationId),
    );
    expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(f.released.conversationId, 4);
  });

  it("offers only matching baskets when they belong to the same store", async () => {
    const f = setup();
    const logo = f.addBasket("logo-basket", f.released.shopId, "moda.example", ["Beanie", "Beanie with Logo"]);
    f.addBasket("cap-basket", f.released.shopId, "moda.example", ["Cap"]);
    const question = reply(f.event, "beanies-question", "How many beanies are left?");
    const ids = f.owners.map((basket) => basket.conversationId);

    expect(await f.routing.handleQuestion(question, f.enqueue)).toBe(true);
    expect(f.classify).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledExactlyOnceWith(question, "AMBIGUOUS_REMINDER", {
      choicePrompt: {
        text: [
          "Which store or basket is your question about?",
          "1. Beanie",
          "2. Beanie, Beanie with Logo",
          "Reply with the number. I’ll use your original question.",
        ].join("\n"),
        candidateIds: ids,
      },
    });
    expect(f.persist).not.toHaveBeenCalled();

    expect(await f.routing.handleSelection(reply(f.event, "pick-logo", "2"), f.enqueue)).toBe(true);
    expect(f.persist).toHaveBeenCalledExactlyOnceWith(f.db, question, logo, "active", ids);
    expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(logo.conversationId, 4);
  });

  it("offers only matching stores and then only matching baskets at the selected store", async () => {
    const f = setup();
    const logo = f.addBasket("logo-basket", f.released.shopId, "moda.example", ["Beanie", "Beanie with Logo"]);
    f.addBasket("cap-basket", f.released.shopId, "moda.example", ["Cap"]);
    f.addBasket("other-beanie-basket", "other-shop", "other.example", ["Beanie"]);
    const question = reply(f.event, "beanies-question", "How many beanies are left?");
    const ids = f.owners.map((basket) => basket.conversationId);

    expect(await f.routing.handleQuestion(question, f.enqueue)).toBe(true);
    expect(f.classify).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenNthCalledWith(1, question, "AMBIGUOUS_REMINDER", {
      choicePrompt: {
        text: [
          "Which store or basket is your question about?",
          "1. moda.example",
          "2. other.example",
          "Reply with the number. I’ll use your original question.",
        ].join("\n"),
        candidateIds: ids,
      },
    });
    const storeChoice = reply(f.event, "pick-store", "1");
    expect(await f.routing.handleSelection(storeChoice, f.enqueue)).toBe(true);
    expect(f.send).toHaveBeenNthCalledWith(2, storeChoice, "AMBIGUOUS_REMINDER", {
      choicePrompt: {
        text: [
          "Which store or basket is your question about?",
          "1. Beanie",
          "2. Beanie, Beanie with Logo",
          "Reply with the number. I’ll use your original question.",
        ].join("\n"),
        candidateIds: ids,
      },
    });
    expect(f.persist).not.toHaveBeenCalled();

    expect(await f.routing.handleSelection(reply(f.event, "pick-basket", "2"), f.enqueue)).toBe(true);
    expect(f.persist).toHaveBeenCalledExactlyOnceWith(f.db, question, logo, "active", ids);
  });

  it("uses the complete product name when a shorter title is inside the same mention", async () => {
    const f = setup();
    const navy = f.addBasket("navy-basket", "other-shop", "other.example", ["Navy Beanie"]);
    const question = reply(f.event, "navy-question", "Do you have Navy Beanies left?");

    expect(await f.routing.handleQuestion(question, f.enqueue)).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.enqueue).toHaveBeenCalledExactlyOnceWith(navy.conversationId, 4);
  });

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
      expect(input.text).toBe(f.event.content.text);
      expect(input.verifiedShopId).toBeNull();
      expect(input.basketComparison).toBe("platform");
      expect(input.candidates).toMatchObject([
        { conversationId: "ski-conversation", facts: {
          lineItems: [{ title: "Ski Wax" }],
          recentMessages: [{ role: "user", content: "I asked about a beanie earlier." }],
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
