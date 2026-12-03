import { Prisma } from "@prisma/client";
import {
  canonicalWhatsAppSender,
  matchesRegisteredPhone,
} from "./whatsapp-contact-opt-out/phone.js";

export const recoveryRecipientCustomerSelect = {
  id: true,
  shopId: true,
  phone: true,
  firstName: true,
  phones: {
    where: { endedAt: null },
    select: {
      phone: true,
      whatsappCanonicalPhone: true,
      whatsappNoContact: true,
      whatsappNoContactReason: true,
    },
  },
  _count: { select: { phones: true } },
} as const;
export const recoveryRecipientAttemptsSelect = {
  where: { sequence: 1 },
  take: 1,
  select: {
    recipient: true,
    sentAt: true,
    outboundMessage: {
      select: {
        providerMessageId: true,
        sentAt: true,
        conversationId: true,
        direction: true,
      },
    },
  },
} as const;

type RecoveryOwner = {
  shopId: string;
  shop: { defaultCountryCode?: string | null };
  customer: {
    shopId?: string;
    phone: string | null;
    phones?: Array<{
      phone: string;
      whatsappCanonicalPhone: string | null;
      whatsappNoContact: boolean;
      whatsappNoContactReason?: string | null;
    }>;
    _count?: { phones: number };
  } | null;
  outreachAttempts?: Array<{
    recipient: string;
    sentAt: Date | null;
    outboundMessage: {
      providerMessageId: string | null;
      sentAt: Date | null;
      conversationId: string;
      direction: string;
    } | null;
  }>;
};
const legacyCanonical = (phone: string) => phone.trim().replace(/^\+/, "");

type RecipientOwnershipFailure =
  | "CUSTOMER_MISSING"
  | "CUSTOMER_SHOP_MISMATCH"
  | "INITIAL_OUTREACH_UNVERIFIED"
  | "NO_ACTIVE_RECIPIENT_MATCH"
  | "AMBIGUOUS_RECIPIENT_MATCH"
  | "RECIPIENT_NO_CONTACT"
  | "LEGACY_PHONE_MISSING"
  | "LEGACY_RECIPIENT_MISMATCH";

type RecipientOwnership =
  | { recipient: string; reason: null }
  | { recipient: null; reason: RecipientOwnershipFailure };

const rejected = (reason: RecipientOwnershipFailure): RecipientOwnership => ({
  recipient: null,
  reason,
});

/** Current phone ownership and sent outreach must name the same recipient.
 * A phone change must never transfer an old recovery to its new number.
 * Other active numbers belonging to the customer are not candidate recipients.
 */
export function evaluateRecoveryRecipientOwnership(
  owner: RecoveryOwner,
  conversationId: string,
): RecipientOwnership {
  const customer = owner.customer;
  if (!customer) return rejected("CUSTOMER_MISSING");
  if (customer.shopId !== undefined && customer.shopId !== owner.shopId)
    return rejected("CUSTOMER_SHOP_MISMATCH");

  const phones = customer.phones ?? [];
  const initial = owner.outreachAttempts?.[0];
  const sentRecipient =
    initial?.sentAt &&
    initial.outboundMessage?.sentAt &&
    initial.outboundMessage.providerMessageId &&
    initial.outboundMessage.direction === "OUTBOUND" &&
    initial.outboundMessage.conversationId === conversationId
      ? canonicalWhatsAppSender(initial.recipient)
      : null;
  if (phones.length || (customer._count?.phones ?? 0) > 0) {
    if (!sentRecipient) return rejected("INITIAL_OUTREACH_UNVERIFIED");
    // Count matches before checking no-contact. A blocked duplicate must not
    // disappear from the identity check and authorize an ambiguous recipient.
    const matching = phones.filter((phone) =>
      matchesRegisteredPhone(
        phone,
        sentRecipient,
        owner.shop.defaultCountryCode,
      ),
    );
    if (matching.length === 0) return rejected("NO_ACTIVE_RECIPIENT_MATCH");
    if (matching.length !== 1) return rejected("AMBIGUOUS_RECIPIENT_MATCH");
    const phone = matching[0]!;
    if (phone.whatsappNoContact || phone.whatsappNoContactReason)
      return rejected("RECIPIENT_NO_CONTACT");
    return { recipient: `+${sentRecipient}`, reason: null };
  }
  // Compatibility for pre-CustomerPhone recoveries only. A displaced/ended
  // CustomerPhone is history, never permission to revive Customer.phone.
  if (!customer.phone) return rejected("LEGACY_PHONE_MISSING");
  const legacy = legacyCanonical(customer.phone);
  if (initial && (!sentRecipient || sentRecipient !== legacy))
    return rejected("LEGACY_RECIPIENT_MISMATCH");
  return legacy
    ? { recipient: customer.phone.trim(), reason: null }
    : rejected("LEGACY_PHONE_MISSING");
}

export function resolveRecoveryRecipient(
  owner: RecoveryOwner,
  conversationId: string,
): string | null {
  return evaluateRecoveryRecipientOwnership(owner, conversationId).recipient;
}

/** Fixed aliases belong to the recovery routing query; only the phone is bound.
 * SQL is a candidate filter: legacy national numbers still need the
 * country-aware runtime ownership check before use.
 */
export function recoveryRecipientCandidateSql(phone: string): Prisma.Sql {
  return Prisma.sql`customer."shopId" = r."shopId"
    AND (c."shopId" IS NULL OR c."shopId" = r."shopId")
    AND (c."customerId" IS NULL OR c."customerId" = r."customerId")
    AND (
      (
        (SELECT count(*) = 1 AND bool_and(
            NOT p."whatsappNoContact" AND p."whatsappNoContactReason" IS NULL)
          FROM commerce."CustomerPhone" p
          WHERE p."customerId" = customer.id AND p."endedAt" IS NULL
            AND (p."whatsappCanonicalPhone" = ${phone}
              OR (p."whatsappCanonicalPhone" IS NULL
                AND regexp_replace(p.phone, '[^0-9]', '', 'g') = ${phone})))
        AND EXISTS (
          SELECT 1 FROM commerce."RecoveryOutreachAttempt" initial
          JOIN whatsapp."ConversationMessage" sent ON sent.id = initial."outboundMessageId"
          WHERE initial."checkoutRecoveryId" = r.id AND initial.sequence = 1
            AND initial.recipient = ${phone} AND initial."sentAt" IS NOT NULL
            AND sent."conversationId" = c.id AND sent.direction = 'OUTBOUND'
            AND sent."providerMessageId" IS NOT NULL AND sent."sentAt" IS NOT NULL
        )
      ) OR (
        NOT EXISTS (SELECT 1 FROM commerce."CustomerPhone" p WHERE p."customerId" = customer.id)
        AND regexp_replace(regexp_replace(customer.phone, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '^\\+', '') = ${phone}
        AND NOT EXISTS (
          SELECT 1 FROM commerce."RecoveryOutreachAttempt" initial
          LEFT JOIN whatsapp."ConversationMessage" sent ON sent.id = initial."outboundMessageId"
          WHERE initial."checkoutRecoveryId" = r.id AND initial.sequence = 1
            AND (initial.recipient <> ${phone} OR initial."sentAt" IS NULL
              OR sent.id IS NULL OR sent."conversationId" <> c.id
              OR sent."providerMessageId" IS NULL OR sent."sentAt" IS NULL)
        )
      )
    )`;
}
