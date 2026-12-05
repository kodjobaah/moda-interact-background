import type { PrismaClient } from "@prisma/client";
import type { LifecycleCheckout } from "./authority.js";
import { recipient } from "../outreach-composite/checkout.js";

export const lateInitialPermitCases = [
  ["SHOPIFY", "product-drift", "TEMPLATE_REGISTRATION_UNAVAILABLE"],
  ["WOOCOMMERCE", "product-drift", "TEMPLATE_REGISTRATION_UNAVAILABLE"],
  ["SHOPIFY", "sender-unavailable", "sender-assignment-unavailable"],
  ["WOOCOMMERCE", "sender-unavailable", "sender-assignment-unavailable"],
  ["SHOPIFY", "recipient-suppression", "recipient-suppressed"],
] as const;

type Fault = (typeof lateInitialPermitCases)[number][1];

/** Change persisted final-permit evidence, not the permit's return value.
 * The fixture owns a disposable merchant and the suite's pooled sender.
 * Restore every mutation before another checkout uses that sender.
 */
export async function injectLateInitialPermitFault(
  db: PrismaClient,
  f: LifecycleCheckout,
  poolPhone: string,
  fault: Fault,
): Promise<() => Promise<void>> {
  if (fault === "product-drift") {
    await db.checkoutRecovery.update({
      where: { id: f.recovery.id },
      data: {
        lineItems: [{ ...f.lineItems[0]!, variantId: "changed-variant" }],
      },
    });
    return async () => {
      await db.checkoutRecovery.update({
        where: { id: f.recovery.id },
        data: { lineItems: f.lineItems },
      });
    };
  }
  if (fault === "sender-unavailable") {
    const where = { providerPhoneNumberId: poolPhone };
    const original = await db.whatsAppPoolSender.findUniqueOrThrow({ where });
    // The real SQL fence requires verifiedAt <= statement_timestamp().
    // Retain the assignment; restore the exact original verification time.
    await db.whatsAppPoolSender.update({
      where,
      data: { verifiedAt: new Date(Date.now() + 60 * 60_000) },
    });
    return async () => {
      await db.whatsAppPoolSender.update({
        where,
        data: { verifiedAt: original.verifiedAt },
      });
    };
  }
  // A new disposable shop has no reachability record before this fault.
  // Use the same canonical recipient as the SQL fence, not a fabricated
  // consent or STOP event. No change to production recipient policy.
  const failureAt = new Date();
  const row = await db.whatsAppRecipientReachability.create({
    data: {
      shopId: f.shop.id,
      recipient,
      lastProviderFailureCode: "131026",
      lastFailureAt: failureAt,
      suppressUntil: new Date(failureAt.getTime() + 60 * 60_000),
      version: 1,
    },
  });
  return async () => {
    await db.whatsAppRecipientReachability.delete({ where: { id: row.id } });
  };
}
