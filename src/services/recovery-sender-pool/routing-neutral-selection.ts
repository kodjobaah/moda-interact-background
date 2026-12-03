import type { RecoveryBasketRoutingTurn } from "@prisma/client";
import type { RoutingClassification } from "./routing-classifier.js";
import type { RoutingCandidate } from "./routing-store.js";
import { sameRoutingCandidateOptions } from "./routing-evidence.js";

export type ConfirmedBasketPrompt = Pick<
  RecoveryBasketRoutingTurn,
  | "inboundProviderMessageId"
  | "parentProviderMessageId"
  | "routeId"
  | "promptScopeRouteId"
  | "promptProviderMessageId"
  | "promptText"
  | "candidatesJson"
>;

/** A numeric reply is meaningful only against an actually displayed option. */
export function routingOptionDisplayed(
  promptText: string | null,
  prefix: string,
): boolean {
  return (
    promptText
      ?.split(/\r?\n/)
      .some((line) => line.trimStart().startsWith(prefix)) ?? false
  );
}

/** The new public number and the legacy token are both bound to the exact
 * stored prompt. Legacy tokens remain usable only for prompts displaying them. */
export function matchesDisplayedRoutingChoice(input: {
  text: string;
  promptText: string | null;
  number: number;
  legacyToken: string;
  legacyPrefix: string;
  kind: "basket" | "shop";
}): boolean {
  const text = input.text.trim();
  const legacy = routingOptionDisplayed(input.promptText, input.legacyPrefix);
  if (text === input.legacyToken) return legacy;
  const heading = `${input.number}. ${input.kind === "basket" ? "Basket" : "Shop"}`;
  const publicOption = input.promptText?.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    return (
      trimmed.startsWith(`${heading} — `) ||
      (input.kind === "basket" && trimmed === heading)
    );
  });
  return text === String(input.number) && Boolean(legacy || publicOption);
}

/** Scope/expiry/quote checks have already been applied by confirmedPrompts.
 * Never infer a basket from free text when semantic selection is disabled. */
export function selectNeutralBasket(input: {
  text: string;
  routeId: string;
  candidates: readonly RoutingCandidate[];
  prompts: readonly ConfirmedBasketPrompt[];
}): RoutingClassification | null {
  const text = input.text.trim();
  if (!text || input.candidates.length === 0) return null;
  const matches: RoutingClassification[] = [];
  for (const prompt of input.prompts) {
    if (
      prompt.routeId !== input.routeId ||
      prompt.promptScopeRouteId !== input.routeId ||
      !prompt.promptProviderMessageId ||
      !sameRoutingCandidateOptions(prompt.candidatesJson, input.candidates)
    )
      continue;
    input.candidates.forEach((candidate, index) => {
      if (candidate.routeId !== input.routeId) return;
      const token = `${prompt.inboundProviderMessageId}:${candidate.optionKey}`;
      if (
        !matchesDisplayedRoutingChoice({
          text,
          promptText: prompt.promptText,
          number: index + 1,
          legacyToken: token,
          legacyPrefix: `${index + 1}. ${token} `,
          kind: "basket",
        })
      )
        return;
      matches.push({
        role: "SELECT_ONLY",
        confidence: 100,
        originalTurnId:
          prompt.parentProviderMessageId ?? prompt.inboundProviderMessageId,
        promptTurnId: prompt.inboundProviderMessageId,
        confirmedPromptProviderMessageId: prompt.promptProviderMessageId,
        selectedConversationId: candidate.conversationId,
        selectedRouteId: candidate.routeId,
        offeredOptionKey: candidate.optionKey,
        newQuestionClause: null,
      });
    });
  }
  return matches.length === 1 ? matches[0]! : null;
}
