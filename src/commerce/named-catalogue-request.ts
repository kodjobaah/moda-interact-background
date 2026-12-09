import { CommerceToolOutputs } from "@modainteract/moda-interact-shared/commerce";
import type { TurnRecommendationObservations } from "./recommendations/observations.js";

const words = (text: string) =>
  text
    .normalize("NFKD")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

/** Restrict high-confidence named searches. Follow-ups with no new name retain
 * the runner's normal context and clarification rules. */
export function namedCatalogueRequest(message: string): string | null {
  const match = message
    .trim()
    .match(
      /(?:^|[.!?]\s+)(?:(?:can|could|would) you (?:please )?(?:find|look up|search for)|(?:please )?(?:find|look up|search for)|do you (?:sell|carry|stock))\s+(?:an?\s+)?(?:brand[- ]new\s+)?(.+?)(?=\s+(?:in (?:this|your) shop|with (?:a |the )?(?:verified |current )?(?:price|link)|(?:please|for me)\b)|[?,.!;]|$)/iu,
    );
  const name = match?.[1]?.trim() ?? "";
  if (
    !name ||
    /^(?:the|my|this|that|these|those|it|them|one|two|three|up to|some|something|anything|similar|other|cheaper|affordable|lower|alternatives?)\b/iu.test(
      name,
    ) ||
    name.length > 160 ||
    words(name).length > 8
  )
    return null;
  return name;
}

export function namedCatalogueMatches(
  name: string,
  observations: TurnRecommendationObservations,
) {
  const requested = words(name);
  const includesName = (text: string) => {
    const observed = new Set(words(text));
    return requested.every((word) => observed.has(word));
  };
  return observations
    .all("commerce_search_products")
    .flatMap((observation) =>
      typeof observation.arguments.query === "string" &&
      includesName(observation.arguments.query)
        ? CommerceToolOutputs.commerce_search_products
            .parse(observation.output)
            .products.filter((product) => includesName(product.title))
        : [],
    );
}
