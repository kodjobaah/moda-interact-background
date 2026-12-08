export function checkoutImageProduct(
  lineItems: unknown,
): { productId: string; variantId: string | null } | null {
  if (!Array.isArray(lineItems)) return null;
  for (const value of lineItems) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const line = value as Record<string, unknown>;
    if (
      typeof line.productId !== "string" ||
      !line.productId.trim() ||
      (line.variantId !== null &&
        line.variantId !== undefined &&
        (typeof line.variantId !== "string" || !line.variantId.trim()))
    )
      continue;
    return {
      productId: line.productId,
      variantId: typeof line.variantId === "string" ? line.variantId : null,
    };
  }
  return null;
}
