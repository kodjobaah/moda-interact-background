import { describe, expect, it } from "vitest";
import {
  customerOutreachLocale,
  recoveryReplyFallbackLocale,
} from "../../../../src/services/recovery-template-integration/customer-outreach-locale.js";

describe("proactive outreach language from shopper evidence and phone region", () => {
  it.each([
    ["33612345678", "fr"],
    ["+442079460958", "en"],
    ["+5511987654321", "pt-BR"],
    ["+32470123456", null],
    ["+14165550123", null],
    ["+18005550123", null],
    ["+41791234567", null],
    ["+33123", null],
    [null, null],
  ])("resolves %s as %s", (recipient, expected) => {
    expect(customerOutreachLocale(null, recipient)).toBe(expected);
  });

  it("keeps Belgian French checkout evidence ahead of the ambiguous phone region", () => {
    expect(
      customerOutreachLocale(
        { languageTag: "fr-BE", languageSource: "SHOPIFY" },
        "32470123456",
      ),
    ).toBe("fr-BE");
  });

  it("uses phone evidence when the saved preference is unsupported", () => {
    expect(
      customerOutreachLocale(
        { languageTag: "zu-ZA", languageSource: "CUSTOMER_EXPLICIT" },
        "33612345678",
      ),
    ).toBe("fr");
  });
});

describe("recovery reply language before generation", () => {
  it("prefers the customer's established language to phone region and merchant locale", () => {
    expect(
      recoveryReplyFallbackLocale(
        { languageTag: "es", languageSource: "DETECTED" },
        "+33612345678",
        "en",
      ),
    ).toBe("es");
  });

  it("uses the phone region before the recorded Shopify locale for the first reply", () => {
    const stored = { languageTag: "en-US", languageSource: "SHOPIFY" } as const;
    expect(recoveryReplyFallbackLocale(stored, "+33612345678", "de")).toBe(
      "fr",
    );
    expect(recoveryReplyFallbackLocale(stored, "+32470123456", "de")).toBe(
      "en-US",
    );
  });

  it("uses phone evidence ahead of a stored merchant default", () => {
    expect(
      recoveryReplyFallbackLocale(
        { languageTag: "en", languageSource: "MERCHANT_DEFAULT" },
        "+33612345678",
        "en",
      ),
    ).toBe("fr");
  });

  it("uses the merchant locale or English when the phone region is ambiguous", () => {
    const stored = { languageTag: null, languageSource: null };
    expect(recoveryReplyFallbackLocale(stored, "+32470123456", "de-DE")).toBe(
      "de-DE",
    );
    expect(recoveryReplyFallbackLocale(stored, "+32470123456", null)).toBe(
      "en",
    );
  });
});
