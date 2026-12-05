import type { LanguageSource } from "@prisma/client";

export function customerOutreachLocale(
  conversation:
    | { languageTag: string | null; languageSource: LanguageSource | null }
    | null
    | undefined,
): string | null {
  return conversation?.languageSource === "SHOPIFY" ||
    conversation?.languageSource === "CUSTOMER_EXPLICIT"
    ? conversation.languageTag
    : null;
}
