import { describe, expect, it } from "vitest";
import {
  matchesDisplayedRoutingChoice,
  selectNeutralBasket,
  type ConfirmedBasketPrompt,
} from "../../../../src/services/recovery-sender-pool/routing-neutral-selection.js";
import type { RoutingCandidate } from "../../../../src/services/recovery-sender-pool/routing-store.js";

const candidates: RoutingCandidate[] = ["a", "b"].map((id) => ({
  conversationId: `basket-${id}`,
  optionKey: `basket-${id}`,
  routeId: "route-a",
  shopId: "shop-a",
  facts: { title: `Product ${id}` },
  controlRevision: 1,
}));
const prompt: ConfirmedBasketPrompt = {
  inboundProviderMessageId: "prompt-question",
  parentProviderMessageId: "original-question",
  routeId: "route-a",
  promptScopeRouteId: "route-a",
  promptProviderMessageId: "confirmed-prompt",
  promptText:
    "Choose your basket.\n1. prompt-question:basket-a Product A\n2. prompt-question:basket-b Product B",
  candidatesJson: JSON.parse(JSON.stringify(candidates)),
};
const select = (text: string, prompts = [prompt], current = candidates) =>
  selectNeutralBasket({
    text,
    routeId: "route-a",
    candidates: current,
    prompts,
  });

describe("neutral exact basket selection", () => {
  it.each(["2", " prompt-question:basket-b "])(
    "resolves %s using the confirmed prompt and retains the original",
    (text) => {
      expect(select(text)).toMatchObject({
        role: "SELECT_ONLY",
        originalTurnId: "original-question",
        promptTurnId: "prompt-question",
        confirmedPromptProviderMessageId: "confirmed-prompt",
        selectedConversationId: "basket-b",
        selectedRouteId: "route-a",
        offeredOptionKey: "basket-b",
        newQuestionClause: null,
      });
    },
  );
  it("resolves a public basket number without displaying internal tokens", () => {
    const friendly = {
      ...prompt,
      promptText:
        "Which basket?\n1. Basket — shop.example\n  • Product A\n\n2. Basket — shop.example\n  • Product B",
    };
    expect(select("2", [friendly])?.selectedConversationId).toBe("basket-b");
    expect(select("prompt-question:basket-b", [friendly])).toBeNull();
    expect(
      select("2", [
        friendly,
        { ...friendly, inboundProviderMessageId: "other" },
      ]),
    ).toBeNull();
    expect(
      select("2", [
        { ...friendly, promptText: "1. Basket\n  • Product A 2. Basket" },
      ]),
    ).toBeNull();
  });
  it("recognizes public shop numbers and actual legacy shop tokens only", () => {
    const choice = {
      number: 2,
      legacyToken: "prompt-question:2",
      legacyPrefix: "prompt-question:2 ",
      kind: "shop" as const,
    };
    expect(
      matchesDisplayedRoutingChoice({
        ...choice,
        text: "2",
        promptText: "1. Shop — a.example\n2. Shop — b.example",
      }),
    ).toBe(true);
    expect(
      matchesDisplayedRoutingChoice({
        ...choice,
        text: "prompt-question:2",
        promptText: "prompt-question:2 b.example",
      }),
    ).toBe(true);
    expect(
      matchesDisplayedRoutingChoice({
        ...choice,
        text: "2",
        promptText: "Reply to the original recovery message.",
      }),
    ).toBe(false);
    expect(
      matchesDisplayedRoutingChoice({
        ...choice,
        text: "2",
        promptText: "2. Basket — b.example",
      }),
    ).toBe(false);
  });
  it("does not infer a selection from free text or a non-offered choice", () => {
    expect(select("Product B")).toBeNull();
    expect(select("3")).toBeNull();
    expect(
      select("2", [
        {
          ...prompt,
          promptText: "Too many baskets; quote an original message.",
        },
      ]),
    ).toBeNull();
  });
  it("rejects a changed candidate set, wrong scope or unconfirmed prompt", () => {
    expect(select("1", [prompt], candidates.slice(0, 1))).toBeNull();
    expect(
      select("1", [{ ...prompt, promptScopeRouteId: "route-b" }]),
    ).toBeNull();
    expect(
      select("1", [{ ...prompt, promptProviderMessageId: null }]),
    ).toBeNull();
  });
  it("keeps the displayed option bound to its basket despite presentation changes", () => {
    const current = candidates.map((candidate) => ({
      ...candidate,
      facts: { title: "Updated catalogue title", price: 99.99 },
    }));
    expect(select("2", [prompt], current)?.selectedConversationId).toBe(
      "basket-b",
    );
    expect(select("2", [prompt], [...current].reverse())).toBeNull();
  });
  it("requires an unambiguous explicit selection across confirmed prompts", () => {
    const other = {
      ...prompt,
      inboundProviderMessageId: "other-prompt",
      promptText: "1. other-prompt:basket-a Product A",
    };
    expect(select("1", [prompt, other])).toBeNull();
    expect(select("other-prompt:basket-a", [prompt, other])?.promptTurnId).toBe(
      "other-prompt",
    );
  });
});
