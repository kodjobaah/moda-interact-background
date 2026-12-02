import type { NormalizedWhatsAppStatus } from "@modainteract/moda-interact-shared/billing";

/** The queue intentionally carries only the normalized provider failure code. */
export function providerStatusLogFields(event: NormalizedWhatsAppStatus) {
  return {
    providerMessageId: event.providerMessageId,
    providerAccountId: event.providerAccountId,
    // Meta asset identifier, not a customer's or display phone number.
    providerSenderAssetId: event.providerPhoneNumberId,
    status: event.status,
    occurredAt: event.occurredAt,
    providerFailureCode:
      event.schemaVersion === 3 ? (event.failure?.providerCode ?? null) : null,
  };
}
