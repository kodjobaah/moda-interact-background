import type { RoutingCandidate } from "./routing-store.js";

// Leave room for the independently authored ROUTER header/footer. Never
// present a partial list: numbers must refer to the entire frozen option set.
const MAX_OPTIONS_BODY = 3000;
const MAX_LABEL = 160;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Merchant facts are plain single-line labels, not message markup. */
function label(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[*_~`]/g, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!clean || /(?:wamid\.|gid:\/\/)/i.test(clean)) return null;
  return clean.length > MAX_LABEL
    ? `${Array.from(clean).slice(0, MAX_LABEL - 1).join("")}…`
    : clean;
}

function itemLine(value: unknown): string | null {
  const item = record(value);
  const title = label(item?.title);
  if (!title) return null;
  const variant = label(item?.variantTitle);
  const quantity = item?.quantity;
  const count =
    typeof quantity === "number" &&
    Number.isSafeInteger(quantity) &&
    quantity > 0
      ? `${quantity} × `
      : "";
  const variantLabel =
    variant && variant !== title && variant.toLowerCase() !== "default title"
      ? ` — ${variant}`
      : "";
  return `  • ${count}${title}${variantLabel}`;
}

function basketLines(candidate: RoutingCandidate, index: number): string {
  const facts = record(candidate.facts);
  const shop = label(facts?.shopLabel);
  const lines = [`${index + 1}. ${shop ? `Basket — ${shop}` : "Basket"}`];
  const items = Array.isArray(facts?.lineItems) ? facts.lineItems : [];
  const visible = items.map(itemLine).filter((line): line is string => !!line);
  lines.push(...visible);
  if (!visible.length || visible.length !== items.length)
    lines.push(
      "  • Some basket details are unavailable. Please check the original message.",
    );
  const total = facts?.totalPrice;
  const currency = facts?.currency;
  if (
    typeof total === "string" &&
    /^\d{1,18}(?:\.\d{1,6})?$/.test(total) &&
    typeof currency === "string" &&
    /^[A-Z]{3}$/.test(currency)
  )
    lines.push(`  Total: ${currency} ${total}`);
  const activity = facts?.lastExternalActivityAt;
  if (
    typeof activity === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(activity)
  )
    lines.push(
      `  Last checkout activity: ${activity.slice(0, 10)} ${activity.slice(11, 16)} UTC`,
    );
  return lines.join("\n");
}

export function routingClarificationFallback(semanticEnabled: boolean): string {
  return semanticEnabled
    ? "Please tell me the shop name and the items in the basket you mean, or reply directly to the original recovery message."
    : "Please reply directly to the original recovery message for the basket you mean.";
}

/** Only an already shop-scoped route may display basket details. On a neutral
 * sender thread, show the distinct shop labels in the same order as selection. */
export function routingClarificationBody(input: {
  candidates: readonly RoutingCandidate[];
  shopScoped: boolean;
  overLimit: boolean;
  semanticEnabled: boolean;
}): string {
  const fallback = routingClarificationFallback(
    input.shopScoped && input.semanticEnabled,
  );
  if (input.overLimit || !input.candidates.length) return fallback;
  let options: string[];
  if (input.shopScoped) {
    options = input.candidates.map(basketLines);
  } else {
    const shops = new Map<string, string | null>();
    for (const candidate of input.candidates) {
      if (!shops.has(candidate.routeId))
        shops.set(candidate.routeId, label(record(candidate.facts)?.shopLabel));
    }
    // Never use a route/shop ID as a customer-facing fallback.
    if ([...shops.values()].some((shop) => !shop)) return fallback;
    options = [...shops.values()].map(
      (shop, index) => `${index + 1}. Shop — ${shop}`,
    );
  }
  const body = options.join("\n\n");
  return body.length <= MAX_OPTIONS_BODY ? body : fallback;
}
