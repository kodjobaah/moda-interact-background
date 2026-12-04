import type { PrismaClient } from "@prisma/client";
import {
  CommerceToolOutputs,
  CommerceToolResultSchema,
} from "@modainteract/moda-interact-shared/commerce";
import { vi } from "vitest";
import { RecoveryOutreachMcpSelectorService } from "../../../src/services/recovery-offers/recovery-outreach-mcp-selector.service.js";

const catalogueLocales = [
  "cs",
  "da",
  "de",
  "en",
  "es",
  "fi",
  "fr",
  "it",
  "ja",
  "ko",
  "nb",
  "nl",
  "pl",
  "pt-BR",
  "pt-PT",
  "sv",
  "th",
  "tr",
  "zh-Hans",
  "zh-Hant",
] as const;

function requireDisposableInfrastructure() {
  if (process.env.MODA_DISPOSABLE_INTEGRATION !== "1") {
    throw new Error(
      "Shopify outreach context requires disposable infrastructure",
    );
  }
}

/** The real context and LIVE-budget resolvers require a published platform
 * prompt and a catalogue plan matching the active subscription, even in NONE
 * mode. Preserve the migration-provided LIVE policy and the database guards.
 */
export async function seedShopifyInitialOutreachContext(
  db: PrismaClient,
  shopifyPlanHandle: string,
) {
  requireDisposableInfrastructure();
  await db.$transaction(async (tx) => {
    const configuration = await tx.commerceAgentConfiguration.findFirst({
      where: { environment: "TEST", scope: "PLATFORM", shopId: null },
      select: { id: true, activePromptRevisionId: true },
    });
    if (!configuration?.activePromptRevisionId) {
      const prompt =
        (await tx.commerceAgentPrompt.findFirst({
          where: { scope: "PLATFORM", shopId: null },
        })) ??
        (await tx.commerceAgentPrompt.create({
          data: { scope: "PLATFORM", shopId: null },
        }));
      const published = await tx.commerceAgentPromptRevision.findFirst({
        where: { promptId: prompt.id, status: "PUBLISHED" },
        orderBy: { revisionNumber: "desc" },
      });
      let revisionId = published?.id;
      if (!revisionId) {
        const latest = await tx.commerceAgentPromptRevision.aggregate({
          where: { promptId: prompt.id },
          _max: { revisionNumber: true },
        });
        const revision = await tx.commerceAgentPromptRevision.create({
          data: {
            promptId: prompt.id,
            revisionNumber: (latest._max.revisionNumber ?? 0) + 1,
            status: "PUBLISHED",
            promptText: "Use verified checkout product information only.",
            publishedAt: new Date(),
          },
        });
        revisionId = revision.id;
      }
      if (configuration) {
        await tx.commerceAgentConfiguration.update({
          where: { id: configuration.id },
          data: { activePromptRevisionId: revisionId },
        });
      } else {
        await tx.commerceAgentConfiguration.create({
          data: {
            environment: "TEST",
            scope: "PLATFORM",
            shopId: null,
            activePromptRevisionId: revisionId,
          },
        });
      }
    }
    await tx.merchantPricingPlan.create({
      data: {
        shopifyPlanHandle,
        displayName: "Shopify integration free",
        planKind: "FREE",
        cataloguePosition: await tx.merchantPricingPlan.count(),
        includedRecoveryCredits: 1,
        allowancePeriod: "LIFETIME",
        billingPeriod: "EVERY_30_DAYS",
        recurringAmountMinor: 0,
        currency: "GBP",
        translations: {
          create: catalogueLocales.map((locale) => ({
            locale,
            merchantDescription: "Disposable Shopify outreach integration plan",
          })),
        },
      },
    });
  });
}

/** Stub only the remote catalogue/selector boundary. Keep the production
 * context builder, evaluator, revalidation, send fence and credit settlement.
 * Unexpected tools or variant identities cannot fall through to a live provider.
 */
export function mockShopifyInitialOutreachCatalogue(line: {
  productId: string;
  variantId: string;
  title: string;
  price: string;
  selectedOptions?: ReadonlyArray<{ name: string; value: string }>;
}) {
  requireDisposableInfrastructure();
  vi.stubEnv("COMMERCE_MCP_URL", "http://127.0.0.1:1/api/mcp");
  const selector = RecoveryOutreachMcpSelectorService.prototype;
  vi.spyOn(selector, "connect").mockResolvedValue(undefined);
  vi.spyOn(selector, "tools").mockResolvedValue([
    {
      name: "commerce_get_product",
      description: "Read a fixture product",
      inputSchema: {
        type: "object",
        properties: {
          productId: { type: "string", maxLength: 128 },
          variantId: { type: ["string", "null"], maxLength: 128 },
        },
        required: ["productId", "variantId"],
        additionalProperties: false,
      },
    },
  ]);
  vi.spyOn(selector, "profile").mockReturnValue({
    purpose: "INITIAL_RECOVERY_OUTREACH",
    featureId: "fixture-feature",
    releaseId: "fixture-release",
    behaviourPrompt: "Read only the checkout products.",
    capabilities: [],
  });
  vi.spyOn(selector, "close").mockResolvedValue(undefined);
  return vi
    .spyOn(selector, "call")
    .mockImplementation(async (name, raw, signal) => {
      signal?.throwIfAborted();
      if (
        name !== "commerce_get_product" ||
        !raw ||
        typeof raw !== "object" ||
        !("productId" in raw) ||
        raw.productId !== line.productId ||
        !("variantId" in raw) ||
        raw.variantId !== line.variantId
      ) {
        throw new Error("Unexpected Shopify fixture catalogue request");
      }
      const data = CommerceToolOutputs.commerce_get_product.parse({
        product: {
          productId: line.productId,
          variantId: line.variantId,
          title: line.title,
          ...(line.selectedOptions !== undefined
            ? { selectedOptions: line.selectedOptions }
            : {}),
          unitPrice: line.price,
          currency: "GBP",
          available: true,
          stock: { status: "KNOWN", quantity: 10, scope: "VARIANT" },
          url: "https://catalogue.example.com/products/saved-item",
          productType: null,
          vendor: null,
          categoryIds: [],
          collectionIds: [],
          imageUrl: null,
          saleEvidence: null,
          observedAt: new Date().toISOString(),
        },
      });
      return CommerceToolResultSchema.parse({
        contractVersion: "commerce.v1",
        status: "OK",
        data,
        renderedText: "Disposable catalogue product",
      });
    });
}
