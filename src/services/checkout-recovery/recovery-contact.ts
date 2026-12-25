import type { Prisma } from "@prisma/client";
import { isCanonicalRecoveryRecipient } from "./recovery-recipient-canonicalization.js";

type CheckoutContactFields = {
  firstName?: string | null | undefined;
  lastName?: string | null | undefined;
  email?: string | null | undefined;
};

export function buildCheckoutContactSnapshot(
  contact: CheckoutContactFields | null | undefined,
  verifiedRecipient: string | null,
) {
  const recipient = verifiedRecipient?.replace(/^\+/, "") ?? null;
  return {
    firstName: contact?.firstName?.trim().slice(0, 80) || null,
    lastName: contact?.lastName?.trim().slice(0, 80) || null,
    email: contact?.email?.trim().slice(0, 320) || null,
    phone: recipient && isCanonicalRecoveryRecipient(recipient)
      ? `+${recipient}`
      : null,
  };
}

function contactObject(snapshot: Prisma.JsonValue | undefined) {
  return snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
    ? snapshot
    : null;
}

export function recoveryContactRecipient(snapshot: Prisma.JsonValue | undefined) {
  const phone = contactObject(snapshot)?.phone;
  if (typeof phone !== "string" || !phone.startsWith("+")) return null;
  const recipient = phone.slice(1);
  return isCanonicalRecoveryRecipient(recipient) ? recipient : null;
}

export function recoveryContactFirstName(
  checkoutContact: Prisma.JsonValue | undefined,
  fallbackFirstName: string | null,
  platform?: string,
): string | null {
  const contact = contactObject(checkoutContact);
  if (!contact) return platform === "WOOCOMMERCE" ? null : fallbackFirstName;

  const name = contact.firstName;
  return typeof name === "string" ? name.trim() || null : null;
}
