type LookupContext = {
  abandonedCheckoutUrl?: string | null;
  checkoutCreatedAt?: string | null;
};

export function missingShopifyLookupFields(context: LookupContext) {
  const missing: ("abandoned-checkout-url" | "checkout-created-at")[] = [];
  if (!context.abandonedCheckoutUrl?.trim())
    missing.push("abandoned-checkout-url");
  if (!context.checkoutCreatedAt?.trim()) missing.push("checkout-created-at");
  return missing;
}

/** New activity may replace hints; an older event may only supply missing hints.
 * Callers must resolve the same checkout identity before merging. */
export function mergeShopifyLookupContext(
  incoming: LookupContext,
  existing: LookupContext | undefined,
  newerActivity: boolean,
): Required<LookupContext> {
  const [preferred, fallback] = newerActivity
    ? [incoming, existing]
    : [existing, incoming];
  const present = (value: string | null | undefined) =>
    value?.trim() ? value : null;
  return {
    abandonedCheckoutUrl:
      present(preferred?.abandonedCheckoutUrl) ??
      present(fallback?.abandonedCheckoutUrl),
    checkoutCreatedAt:
      present(preferred?.checkoutCreatedAt) ??
      present(fallback?.checkoutCreatedAt),
  };
}
