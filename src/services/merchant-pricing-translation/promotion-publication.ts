import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { MODA_SUPPORTED_LANGUAGE_TAGS } from "@modainteract/moda-interact-shared/internationalization";
import type {
  MerchantPricingPublicationTransaction,
  PromotionTranslationPublicationOutcome,
} from "./publication-types.js";
import { validateMerchantPricingTranslatedText } from "./result-validation.js";

type PromotionText = { merchantTitle: string; merchantDescription: string };
type TranslationItem = {
  sourceEntityKind: string;
  sourceField: "TITLE" | "DESCRIPTION";
  sourceLanguageTag: string;
  targetLanguageTag: string;
  sourceText: string;
  translatedText: string | null;
  status: string;
};

export function buildPromotionTranslations(
  english: PromotionText,
  items: TranslationItem[],
): Array<PromotionText & { locale: string }> | null {
  if (items.length !== MODA_SUPPORTED_LANGUAGE_TAGS.length * 2) return null;

  const rows = [];
  for (const locale of MODA_SUPPORTED_LANGUAGE_TAGS) {
    const localized = items.filter((item) => item.targetLanguageTag === locale);
    if (localized.length !== 2) return null;
    const [title, description] = [
      localized.find((item) => item.sourceField === "TITLE"),
      localized.find((item) => item.sourceField === "DESCRIPTION"),
    ];
    if (!title || !description) return null;
    if (
      localized.some(
        (item) =>
          item.sourceEntityKind !== "PROMOTION" ||
          item.sourceLanguageTag !== "en" ||
          item.status !== "AVAILABLE",
      )
    )
      return null;
    if (
      title.sourceText !== english.merchantTitle ||
      description.sourceText !== english.merchantDescription
    )
      return null;

    const merchantTitle = validateMerchantPricingTranslatedText(
      { sourceEntityKind: "PROMOTION", sourceField: "TITLE" },
      title.translatedText,
    );
    const merchantDescription = validateMerchantPricingTranslatedText(
      { sourceEntityKind: "PROMOTION", sourceField: "DESCRIPTION" },
      description.translatedText,
    );
    if (!merchantTitle || !merchantDescription) return null;
    if (
      locale === "en" &&
      (merchantTitle !== english.merchantTitle ||
        merchantDescription !== english.merchantDescription)
    )
      return null;
    rows.push({ locale, merchantTitle, merchantDescription });
  }
  return rows;
}

export async function finalizePromotionTranslations(
  transaction: MerchantPricingPublicationTransaction,
  runId: string,
  promotionCampaignId: string,
): Promise<PromotionTranslationPublicationOutcome> {
  // Draft saves take these locks in the same order before replacing the source.
  const [campaign] = await transaction.$queryRaw<
    Array<{ status: string }>
  >(Prisma.sql`
    SELECT "status" FROM "billing"."PromotionCampaign"
    WHERE "id" = ${promotionCampaignId} FOR UPDATE
  `);
  const [run] = await transaction.$queryRaw<
    Array<{
      sourceSchemaVersion: number;
      sourceSnapshot: Partial<PromotionText>;
    }>
  >(Prisma.sql`
    SELECT "sourceSchemaVersion", "sourceSnapshot" FROM "billing"."MerchantPricingTranslationRun"
    WHERE "id" = ${runId} AND "promotionCampaignId" = ${promotionCampaignId}
      AND "status" = 'READY_TO_APPLY' FOR UPDATE
  `);
  if (!campaign || !run) return { status: "skipped", runId };

  const [english] = await transaction.$queryRaw<PromotionText[]>(Prisma.sql`
    SELECT "merchantTitle", "merchantDescription" FROM "billing"."PromotionCampaignTranslation"
    WHERE "promotionCampaignId" = ${promotionCampaignId} AND "locale" = 'en'
  `);
  if (
    !["DRAFT", "CLOSED"].includes(campaign.status) ||
    !english ||
    run.sourceSnapshot.merchantTitle !== english.merchantTitle ||
    run.sourceSnapshot.merchantDescription !== english.merchantDescription
  ) {
    await transaction.$executeRaw(Prisma.sql`
      UPDATE "billing"."MerchantPricingTranslationRun"
      SET "status" = 'STALE', "failureCode" = 'SOURCE_CHANGED', "completedAt" = NOW(), "updatedAt" = NOW()
      WHERE "id" = ${runId}
    `);
    return { status: "promotion-stale", runId, promotionCampaignId };
  }

  const items = await transaction.$queryRaw<TranslationItem[]>(Prisma.sql`
    SELECT "sourceEntityKind", "sourceField", "sourceLanguageTag", "targetLanguageTag",
      "sourceText", "translatedText", "status"
    FROM "billing"."MerchantPricingTranslationItem" WHERE "runId" = ${runId}
  `);
  const rows =
    run.sourceSchemaVersion === 1
      ? buildPromotionTranslations(english, items)
      : null;
  if (!rows) {
    await transaction.$executeRaw(Prisma.sql`
      UPDATE "billing"."MerchantPricingTranslationRun"
      SET "status" = 'FAILED', "failureCode" = 'INVALID_TRANSLATION_SET', "completedAt" = NOW(), "updatedAt" = NOW()
      WHERE "id" = ${runId}
    `);
    return { status: "promotion-failed", runId, promotionCampaignId };
  }

  const translations = rows.filter(({ locale }) => locale !== "en");
  await transaction.$executeRaw(Prisma.sql`
    INSERT INTO "billing"."PromotionCampaignTranslation"
      ("id", "promotionCampaignId", "locale", "merchantTitle", "merchantDescription", "updatedAt")
    VALUES ${Prisma.join(
      translations.map(
        (row) =>
          Prisma.sql`(${randomUUID()}, ${promotionCampaignId}, ${row.locale}, ${row.merchantTitle}, ${row.merchantDescription}, NOW())`,
      ),
    )}
    ON CONFLICT ("promotionCampaignId", "locale") DO UPDATE
    SET "merchantTitle" = EXCLUDED."merchantTitle", "merchantDescription" = EXCLUDED."merchantDescription", "updatedAt" = NOW()
  `);
  await transaction.$executeRaw(Prisma.sql`
    UPDATE "billing"."MerchantPricingTranslationRun"
    SET "status" = 'APPLIED', "appliedAt" = NOW(), "completedAt" = NOW(), "updatedAt" = NOW()
    WHERE "id" = ${runId}
  `);
  return { status: "promotion-published", runId, promotionCampaignId };
}
