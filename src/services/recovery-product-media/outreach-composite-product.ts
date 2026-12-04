/** Match the exact provider product/variant pair in the owning saved checkout. */
export function basketContainsOutreachProduct(
  lines: unknown,
  pair: { productId: string; variantId: string | null },
): boolean {
  return (
    Array.isArray(lines) &&
    lines.some((line: unknown) => {
      if (!line || typeof line !== "object" || Array.isArray(line))
        return false;
      const item = line as Record<string, unknown>;
      return (
        item.productId === pair.productId &&
        (item.variantId ?? null) === pair.variantId &&
        typeof item.quantity === "number" &&
        Number.isSafeInteger(item.quantity) &&
        item.quantity > 0
      );
    })
  );
}
