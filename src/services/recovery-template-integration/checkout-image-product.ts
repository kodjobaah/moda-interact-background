import type { OutreachProductImageRequest } from "../recovery-product-media/recovery-product-image-resolver.js";

export type CheckoutImageProduct = Pick<
  OutreachProductImageRequest,
  "productId" | "variantId"
>;

function productKey(product: CheckoutImageProduct): string {
  return JSON.stringify([product.productId, product.variantId]);
}

function* checkoutImageProducts(
  lineItems: unknown,
): Iterable<CheckoutImageProduct> {
  if (!Array.isArray(lineItems)) return;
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
    yield {
      productId: line.productId,
      variantId: typeof line.variantId === "string" ? line.variantId : null,
    };
  }
}

export function checkoutImageProduct(
  lineItems: unknown,
): CheckoutImageProduct | null {
  for (const product of checkoutImageProducts(lineItems)) return product;
  return null;
}

export function checkoutImageRequests(
  lineItems: unknown,
  scope: Omit<OutreachProductImageRequest, keyof CheckoutImageProduct>,
  excluded: readonly CheckoutImageProduct[] = [],
): OutreachProductImageRequest[] {
  const seen = new Set(excluded.map(productKey));
  const requests: OutreachProductImageRequest[] = [];
  for (const product of checkoutImageProducts(lineItems)) {
    const key = productKey(product);
    if (seen.has(key)) continue;
    seen.add(key);
    requests.push({ ...scope, ...product });
  }
  return requests;
}
