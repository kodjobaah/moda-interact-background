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
/** Match the published header, optional product row, and full closing answer. */
export function exactCommonDecomposition(
  plan: RecoveryCompositeMultipartDeliveryPlanV2,
  common: CommonLayoutReceipt,
): boolean {
  const { parts } = plan;
  const { boundaries } = common;
  const body = commonLayoutBody(common);
  const [header, ...rest] = parts;
  if (!header) return false;
  if (!rest.length)
    return header.role === "ANSWER" && header.plan.body === body;
  const answer = rest.at(-1);
  const products = rest.slice(0, -1);
  if (
    header.role !== "HEADER" ||
    answer?.role !== "ANSWER" ||
    answer.plan.body !== boundaries.body + boundaries.footer ||
    products.length > 1 ||
    !products.every(({ role, plan }) => role === "PRODUCT" && plan.body === "")
  )
    return false;
  if (header.plan.kind === "COMPOSITE_IMAGE")
    return (
      header.plan.image.provenance.product === null &&
      hasCanonicalCompositeFooter(common) &&
      header.plan.logicalBody === body &&
      header.plan.body === ""
    );
  return header.plan.kind === "TEXT" && header.plan.body === boundaries.header;
}
