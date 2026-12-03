import type { RecoveryBasketRoutingTurn } from "@prisma/client";
import type { RoutingClassification } from "./routing-classifier.js";
import type { RoutingCandidate } from "./routing-store.js";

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

/** Scope/expiry/quote checks have already been applied by confirmedPrompts.
 * Never infer a basket from free text when semantic selection is disabled. */
export function selectNeutralBasket(
  input: {
    text: string;
    routeId: string;
    candidates: readonly RoutingCandidate[];
    prompts: readonly ConfirmedBasketPrompt[];
  },
  fingerprint: (value: unknown) => string,
): RoutingClassification | null {
  const text = input.text.trim();
  if (!text || input.candidates.length === 0) return null;
  const candidateFingerprint = fingerprint(input.candidates);
  const matches: RoutingClassification[] = [];
  for (const prompt of input.prompts) {
    if (
      prompt.routeId !== input.routeId ||
      prompt.promptScopeRouteId !== input.routeId ||
      !prompt.promptProviderMessageId ||
      fingerprint(prompt.candidatesJson) !== candidateFingerprint
    )
      continue;
    input.candidates.forEach((candidate, index) => {
      if (candidate.routeId !== input.routeId) return;
      const token = `${prompt.inboundProviderMessageId}:${candidate.optionKey}`;
      if (text !== String(index + 1) && text !== token) return;
      if (!routingOptionDisplayed(prompt.promptText, `${index + 1}. ${token} `))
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
