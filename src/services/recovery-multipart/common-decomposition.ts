import { buildCompactRecoveryReplyDeliveryPlan, stableJson, type RecoveryCompositeMultipartDeliveryPlanV2 } from "@modainteract/moda-interact-shared/commerce/presentation";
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
  if (header.plan.kind === "CTA_URL" || header.role === "PRODUCT" ||
      (header.role === "ANSWER" && !rest.length)) {
    try {
      const expected = buildCompactRecoveryReplyDeliveryPlan({
        answer: boundaries.body,
        shopName: common.variables["shop.name"],
        shopUrl: common.variables["shop.websiteUrl"],
        checkoutUrl: common.variables["checkout.url"],
        locale: common.commonRef.languageTag,
        image: header.plan.kind === "CTA_URL" || header.plan.kind === "IMAGE"
          ? header.plan.image : undefined,
        maxDeliveryParts: parts.length,
      });
      if (stableJson(parts) === stableJson(expected.parts)) return true;
    } catch {
      // Older layouts can fit the saved body even if the compact layout is unavailable.
    }
    if (header.plan.kind === "CTA_URL") return false;
  }
  if (!rest.length)
    return header.role === "ANSWER" && header.plan.body === body;
  const answer = rest.at(-1);
  if (header.role === "PRODUCT") {
    // Prepared replies from before the link labels were added can still be dispatched.
    const unlabelledAnswer = `${boundaries.body}\n\n${common.variables["shop.websiteUrl"]}\n${common.variables["checkout.url"]}`;
    return (
      rest.length === 1 &&
      header.plan.body === "" &&
      answer?.role === "ANSWER" &&
      (answer.plan.body === body ||
        (answer.plan.kind === "TEXT" && answer.plan.body === unlabelledAnswer))
    );
  }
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
