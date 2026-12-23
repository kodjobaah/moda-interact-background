import { MODA_SUPPORTED_LANGUAGE_TAGS } from "@modainteract/moda-interact-shared/internationalization";
import { describe, expect, it, vi } from "vitest";
import {
  buildPromotionTranslations,
  finalizePromotionTranslations,
} from "../../../../src/services/merchant-pricing-translation/promotion-publication.js";

const english = {
  merchantTitle: "Five credits",
  merchantDescription: "Claim during your first cycle.",
};

function translatedItems() {
  return MODA_SUPPORTED_LANGUAGE_TAGS.flatMap((locale) =>
    (["TITLE", "DESCRIPTION"] as const).map((field) => {
      const source =
        field === "TITLE" ? english.merchantTitle : english.merchantDescription;
      return {
        sourceEntityKind: "PROMOTION",
        sourceLanguageTag: "en",
        targetLanguageTag: locale,
        sourceField: field,
        sourceText: source,
        translatedText: locale === "en" ? source : locale + " " + source,
        status: "AVAILABLE",
      };
    }),
  );
}

function transaction({
  items = translatedItems(),
  current = english,
  status = "DRAFT",
} = {}) {
  return {
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce([{ status }])
      .mockResolvedValueOnce([
        { sourceSchemaVersion: 1, sourceSnapshot: english },
      ])
      .mockResolvedValueOnce([current])
      .mockResolvedValueOnce(items),
    $executeRaw: vi.fn().mockResolvedValue(1),
  };
}

describe("automatic promotion translation publication", () => {
  it("publishes all locales together and keeps canonical English", async () => {
    const tx = transaction();
    const result = await finalizePromotionTranslations(tx, "run", "campaign");
    expect(result.status).toBe("promotion-published");
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
    const [insert] = tx.$executeRaw.mock.calls[0]!;
    expect(insert.text).toContain(
      'INSERT INTO "billing"."PromotionCampaignTranslation"',
    );
    expect(insert.values).toContain("de " + english.merchantTitle);
    expect(insert.values).not.toContain("en");
    expect(tx.$executeRaw.mock.calls[1]![0].text).toContain("'APPLIED'");
  });

  it("does not publish an incomplete provider result", async () => {
    const tx = transaction({ items: translatedItems().slice(1) });
    expect(
      (await finalizePromotionTranslations(tx, "run", "campaign")).status,
    ).toBe("promotion-failed");
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw.mock.calls[0]![0].text).toContain(
      "'INVALID_TRANSLATION_SET'",
    );
  });

  it("discards results from before an edit and never overwrites an active promotion", async () => {
    const edits = transaction({
      current: { ...english, merchantTitle: "Changed" },
    });
    const active = transaction({ status: "ACTIVE" });
    for (const tx of [edits, active]) {
      expect(
        (await finalizePromotionTranslations(tx, "run", "campaign")).status,
      ).toBe("promotion-stale");
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(tx.$executeRaw.mock.calls[0]![0].text).toContain(
        "'SOURCE_CHANGED'",
      );
    }
  });

  it("rejects duplicate, blank, over-length, or altered English translations", () => {
    const items = translatedItems();
    expect(buildPromotionTranslations(english, items)).toHaveLength(20);
    expect(
      buildPromotionTranslations(english, [items[1]!, ...items.slice(1)]),
    ).toBeNull();
    for (const translatedText of [" ", "a".repeat(256)]) {
      const altered = items.map((item) =>
        item.targetLanguageTag === "de" && item.sourceField === "TITLE"
          ? { ...item, translatedText }
          : item,
      );
      expect(buildPromotionTranslations(english, altered)).toBeNull();
    }
    expect(
      buildPromotionTranslations(
        english,
        items.map((item) =>
          item.targetLanguageTag === "en"
            ? { ...item, translatedText: "Changed" }
            : item,
        ),
      ),
    ).toBeNull();
  });
});
