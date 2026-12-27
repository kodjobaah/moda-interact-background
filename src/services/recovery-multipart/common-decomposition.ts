import type { RecoveryCompositeMultipartDeliveryPlanV2 } from "@modainteract/moda-interact-shared/commerce/presentation";
import { commonLayoutBody, type CommonLayoutReceipt } from "./common-layout.js";
import { validRecoveryCheckoutFooterUrl } from "../conversation-wrappers/recovery-checkout-footer.js";
/** Application policy: the trusted checkout is the last canonical footer line. */
export function hasCanonicalCompositeFooter(
  common: CommonLayoutReceipt,
): boolean {
  const url = common.variables["checkout.url"];
  return (
    validRecoveryCheckoutFooterUrl(url) &&
    (common.boundaries.footer === url ||
      common.boundaries.footer.endsWith("\n" + url))
  );
}
/** Exact legacy and consolidated decompositions; independent of writer rollout. */
export function exactCommonDecomposition(
  plan: RecoveryCompositeMultipartDeliveryPlanV2,
  common: CommonLayoutReceipt,
): boolean {
  const { parts } = plan,
    { boundaries } = common,
    body = commonLayoutBody(common);
  if (parts.length === 1) {
    const p = parts[0]!.plan;
    return p.kind === "COMPOSITE_IMAGE"
      ? parts[0]!.role === "HEADER" &&
          p.image.schemaVersion === 2 &&
          hasCanonicalCompositeFooter(common) &&
          p.logicalBody === body &&
          p.body === boundaries.body + boundaries.footer
      : p.body === body;
  }
  const [first, ...rest] = parts;
  if (
    first?.role === "HEADER" &&
    rest.at(-1)?.role === "ANSWER" &&
    rest.at(-1)?.plan.body === boundaries.body + boundaries.footer
  ) {
    const products = rest.slice(0, -1);
    const captionlessProducts = products.every(
      ({ role, plan }) => role === "PRODUCT" && plan.body === "",
    );
    const legacyProductCaptions = products.every(
      ({ role, plan }) => role === "PRODUCT" && plan.body === boundaries.footer,
    );
    if (first.plan.kind === "COMPOSITE_IMAGE")
      return (
        first.plan.image.provenance.product === null &&
        hasCanonicalCompositeFooter(common) &&
        first.plan.logicalBody === body &&
        ((captionlessProducts && first.plan.body === "") ||
          (legacyProductCaptions && first.plan.body === boundaries.footer))
      );
    if (
      (captionlessProducts && first.plan.body === boundaries.header) ||
      (legacyProductCaptions &&
        first.plan.body === boundaries.header + boundaries.footer)
    )
      return true;
  }
  if (
    parts[0]!.role === "HEADER" &&
    parts[0]!.plan.kind === "TEXT" &&
    parts[0]!.plan.body === common.variables["shop.name"] &&
    parts[1]?.role === "PRODUCT"
  ) {
    const caption = parts[1].plan.body;
    const continuation = parts[2]?.plan.body;
    return continuation === undefined
      ? caption === boundaries.body + boundaries.footer
      : boundaries.body.startsWith(caption) &&
          continuation ===
            boundaries.body.slice(caption.length) + boundaries.footer;
  }
  if (
    parts.length === 2 &&
    parts[0]!.role === "HEADER" &&
    parts[1]!.role === "PRODUCT" &&
    parts[0]!.plan.body === body &&
    parts[1]!.plan.body === boundaries.footer
  )
    return true;
  return (
    parts[0]!.plan.body === boundaries.header + boundaries.footer &&
    parts.at(-1)!.plan.body === boundaries.body + boundaries.footer &&
    (parts.length !== 3 || parts[1]!.plan.body === boundaries.footer)
  );
}
