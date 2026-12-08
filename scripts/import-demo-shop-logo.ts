import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { parseArgs } from "node:util";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { SHOP_BRAND_MAX_SOURCE_BYTES } from "../src/services/shop-brand-media/contracts.js";
import { createShopBrandImageTransformer } from "../src/services/shop-brand-media/image-transformer.js";
import { createSafeImageFetcher } from "../src/services/shop-brand-media/safe-fetch.js";
import { ShopBrandMediaRepository } from "../src/services/shop-brand-media-orchestration/repository.js";
import { parseBrandDocument } from "../src/services/shop-brand-media-orchestration/state.js";

const domain = "demo-strore-plus-scale.myshopify.com";

const fingerprint = (bytes: Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function main() {
  const { values } = parseArgs({
    options: {
      "shop-id": { type: "string" },
      file: { type: "string" },
      "source-url": { type: "string" },
      apply: { type: "boolean", default: false },
    },
  });
  const shopId = values["shop-id"]?.trim();
  if (!shopId)
    throw new Error("Use --shop-id <current Moda shop ID for the demo store>.");
  const file = values.file;
  const sourceUrl = values["source-url"];
  if ((!file && !sourceUrl) || (values.apply && !sourceUrl))
    throw new Error(
      "Use --file <image> or --source-url <public image URL>. --apply requires --source-url.",
    );

  const environment = process.env.DEPLOYMENT_ENVIRONMENT_NAME;
  if (values.apply) {
    if (environment !== "production")
      throw new Error(
        "This demo shop import targets the production environment.",
      );
    const connection = URL.canParse(process.env.DATABASE_URL ?? "")
      ? new URL(process.env.DATABASE_URL!)
      : null;
    const database = connection?.pathname.slice(1);
    if (database !== "moda_interact_postgres_production") {
      const safeName =
        database && /^[A-Za-z0-9_-]+$/.test(database)
          ? database
          : "missing or invalid";
      throw new Error(
        `DATABASE_URL points to ${safeName}. Expected moda_interact_postgres_production.`,
      );
    }
  }

  let localBytes: Buffer | undefined;
  if (file) {
    const source = await stat(file);
    if (!source.isFile() || source.size > SHOP_BRAND_MAX_SOURCE_BYTES)
      throw new Error(
        "Expected a regular image file within the brand media size limit.",
      );
    localBytes = await readFile(file);
  }
  const hostedBytes = sourceUrl
    ? (await createSafeImageFetcher().fetch(sourceUrl)).bytes
    : undefined;
  if (
    localBytes &&
    hostedBytes &&
    fingerprint(localBytes) !== fingerprint(hostedBytes)
  )
    throw new Error("The hosted source does not match the local image.");
  const bytes = hostedBytes ?? localBytes;
  if (!bytes) throw new Error("No image bytes were supplied.");

  const sourceFingerprint = fingerprint(bytes);
  const prepared = await createShopBrandImageTransformer().transform(
    bytes,
    "LOGO",
  );
  console.log(
    JSON.stringify({
      shopId,
      domain,
      sourceFingerprint,
      sourceVerified: Boolean(sourceUrl),
      output: {
        width: prepared.width,
        height: prepared.height,
        contentType: prepared.contentType,
        sizeBytes: prepared.sizeBytes,
      },
      mode: values.apply ? "apply" : "dry-run",
    }),
  );
  if (!values.apply || !sourceUrl) return;

  const logger = createLogger({
    serviceName: "import-demo-shop-logo",
    environment: "production",
  });
  const { default: db } = await import("../src/lib/db.js");
  try {
    const shop = await db.shop.findUnique({
      where: { id: shopId },
      select: {
        domain: true,
        platform: true,
        status: true,
        brand: { select: { whatsAppMedia: true } },
      },
    });
    if (!shop)
      throw new Error(
        `Demo shop ${shopId} was not found in the production database.`,
      );
    if (
      shop.domain !== domain ||
      shop.platform !== "SHOPIFY" ||
      shop.status !== "ACTIVE"
    )
      throw new Error(
        "The enrolled demo shop did not match the expected identity.",
      );
    const existing = parseBrandDocument(shop.brand?.whatsAppMedia ?? {}).roles
      .LOGO?.source;
    if (
      existing?.url &&
      (existing.url !== sourceUrl || existing.fingerprint !== sourceFingerprint)
    )
      throw new Error("The demo shop already has a different logo source.");

    const result = await new ShopBrandMediaRepository(db, logger).observeSource(
      {
        shopId,
        role: "LOGO",
        sourceUrl,
        sourceReference: "manual-demo-logo",
        sourceFingerprint,
        observedAt: new Date().toISOString(),
      },
    );
    console.log(
      JSON.stringify({ shopId, ...result, outcome: "source-recorded" }),
    );
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(
    error instanceof Error ? error.message : "Demo logo import failed.",
  );
  process.exitCode = 1;
});
