import type { LanguageSource } from "@prisma/client";
import {
  parsePhoneNumberFromString,
  type CountryCode,
} from "libphonenumber-js/max";
import {
  resolveModaConfigurationLocale,
  type ModaSupportedLanguageTag,
} from "@modainteract/moda-interact-shared/internationalization";

// Unlisted or ambiguous regions, including Belgium, Canada and Switzerland,
// leave the language decision to the merchant fallback.
const NUMBERING_REGION_LANGUAGES: Partial<
  Record<CountryCode, ModaSupportedLanguageTag>
> = {
  AT: "de",
  AU: "en",
  BR: "pt-BR",
  CN: "zh-Hans",
  CZ: "cs",
  DE: "de",
  DK: "da",
  ES: "es",
  FR: "fr",
  GB: "en",
  IT: "it",
  JP: "ja",
  KR: "ko",
  NL: "nl",
  NO: "nb",
  NZ: "en",
  PL: "pl",
  PT: "pt-PT",
  SE: "sv",
  TH: "th",
  TR: "tr",
  TW: "zh-Hant",
  US: "en",
};

type ShopperLanguage = {
  languageTag: string | null;
  languageSource: LanguageSource | null;
};

export function customerOutreachLocale(
  conversation: ShopperLanguage | null | undefined,
  recipient: string | null | undefined,
): string | null {
  return phoneRegionLanguage(recipient) ?? storedShopperLanguage(conversation);
}

export function storedShopperLanguage(
  conversation: ShopperLanguage | null | undefined,
): string | null {
  return conversation?.languageSource === "SHOPIFY" ||
    conversation?.languageSource === "CUSTOMER_EXPLICIT"
    ? supportedOutreachLocale(conversation.languageTag)
    : null;
}

export function phoneRegionLanguage(
  recipient: string | null | undefined,
): ModaSupportedLanguageTag | null {
  if (!recipient || !/^\+?[1-9][0-9]{1,14}$/.test(recipient)) return null;
  const e164 = recipient.startsWith("+") ? recipient : `+${recipient}`;
  const phone = parsePhoneNumberFromString(e164, { extract: false });
  if (!phone?.country || phone.number !== e164 || !phone.isValid()) return null;
  const type = phone.getType();
  // A shared service number can be assigned a country by the parser without
  // giving us a useful shopper region, such as a North American toll-free line.
  if (
    type !== "MOBILE" &&
    type !== "FIXED_LINE" &&
    type !== "FIXED_LINE_OR_MOBILE"
  )
    return null;
  return NUMBERING_REGION_LANGUAGES[phone.country] ?? null;
}

export function supportedOutreachLocale(
  languageTag: string | null,
): string | null {
  if (!languageTag) return null;
  try {
    const locale = new Intl.Locale(languageTag);
    const supported = resolveModaConfigurationLocale(locale.baseName);
    if (supported === "en" && locale.language !== "en") return null;
    // Keep provider regional variants and the shared selector's base fallback.
    // Use the supported script or region when the base alone cannot match it.
    return supported === locale.language ? locale.baseName : supported;
  } catch {
    return null;
  }
}

/** Choose the language supplied to the agent before generating a recovery reply. */
export function recoveryReplyFallbackLocale(
  conversation: {
    languageTag: string | null;
    languageSource: LanguageSource | null;
  },
  recipient: string | null | undefined,
  merchantLanguageTag: string | null | undefined,
): string {
  if (
    conversation.languageSource === "CUSTOMER_EXPLICIT" ||
    conversation.languageSource === "DETECTED" ||
    conversation.languageSource === null
  ) {
    const established = supportedOutreachLocale(conversation.languageTag);
    if (established) return established;
  }
  return (
    customerOutreachLocale(conversation, recipient) ??
    supportedOutreachLocale(merchantLanguageTag ?? null) ??
    "en"
  );
}
