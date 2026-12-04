import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { expect, vi } from "vitest";
import { prepareRecoveryOutreachCompositeImageV1 } from "@modainteract/moda-interact-shared/commerce/presentation/node";
import { resolveConversationLogo } from "../../../../src/services/conversation-brand-media.js";
import {
  platformConsumerConfiguration,
  type readR2Configuration,
} from "../../../../src/services/platform-configuration/consumers.js";
import {
  RecoveryProductImageResolver,
  type OutreachProductImageRequest,
} from "../../../../src/services/recovery-product-media/recovery-product-image-resolver.js";
import { prepareOutreachCompositeForBinding } from "../../../../src/services/recovery-product-media/outreach-composite-preparation.js";
import { createShopBrandPublicMediaProbe } from "../../../../src/services/shop-brand-media/public-probe.js";
import type { BrandR2Transport } from "../../../../src/services/shop-brand-media/r2-writer.js";
import type { SafeFetcher } from "../../../../src/services/shop-brand-media/contracts.js";
import { bucketName, publicOrigin } from "./catalogue.js";
export type MediaFault =
  | "none"
  | "missing-product"
  | "wrong-product"
  | "composite-write"
  | "public-probe"
  | "deadline";
const sourceUrl = "https://catalog.example.net/current.jpg";
const hash = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
/** Only MCP and network/storage boundaries are replaced. The production resolver,
 * transformations, native renderer, key validation, writer and public-byte probe run. */
export async function createMediaFixture(
  db: PrismaClient,
  request: OutreachProductImageRequest,
  fault: MediaFault,
) {
  const source = await sharp({
    create: {
      width: 1125,
      height: 600,
      channels: 3,
      background: { r: 20, g: 180, b: 50 },
    },
  })
    .jpeg()
    .toBuffer();
  const objects = new Map<
    string,
    {
      bytes: Buffer;
      head: Awaited<ReturnType<BrandR2Transport["head"]>>;
    }
  >();
  const compositeKeys = new Set<string>();
  const fetches: string[] = [];
  const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
  const fetcher: SafeFetcher = {
    fetch: async (url) => {
      fetches.push(url);
      if (url === sourceUrl)
        return { bytes: source, declaredContentType: "image/jpeg" };
      if (!url.startsWith(`${publicOrigin}/`))
        throw new Error("External media access refused");
      const key = url.slice(publicOrigin.length + 1);
      const object = objects.get(key);
      if (!object) throw new Error("Missing fixture object");
      const bytes =
        fault === "public-probe" && key.startsWith("outreach-composites/v1/")
          ? Buffer.from("corrupted")
          : object.bytes;
      return { bytes, declaredContentType: "image/jpeg" };
    },
  };
  const transportFactory = (): BrandR2Transport => ({
    head: async ({ Bucket, Key }) => {
      expect(Bucket).toBe(bucketName);
      const object = objects.get(Key!);
      if (!object) throw { $metadata: { httpStatusCode: 404 } };
      return object.head;
    },
    put: async (put) => {
      expect(put.Bucket).toBe(bucketName);
      expect(put.IfNoneMatch).toBe("*");
      const key = put.Key!;
      if (key.startsWith("outreach-composites/v1/")) {
        if (fault === "composite-write")
          throw new Error("Synthetic R2 failure");
        compositeKeys.add(key);
      }
      expect(objects.has(key)).toBe(false);
      if (!Buffer.isBuffer(put.Body))
        throw new Error("Unexpected media upload body");
      objects.set(key, {
        bytes: Buffer.from(put.Body),
        head: {
          $metadata: {},
          ContentType: put.ContentType,
          ContentLength: put.ContentLength,
          Metadata: put.Metadata,
          CacheControl: put.CacheControl,
        },
      });
    },
  });
  const readR2: typeof readR2Configuration = async () => ({
    endpoint: "https://fixture.r2.cloudflarestorage.com",
    bucket: bucketName,
    accessKeyId: "fixture-access",
    secretAccessKey: "fixture-secret",
    maxUploadBytes: 10000000,
    maxXlsxUncompressedBytes: 10000000,
  });
  const resolver = new RecoveryProductImageResolver({
    database: db,
    logger,
    readR2,
    readPublicMedia: async () => ({ publicOrigin, bucketName }),
    fetcher,
    transportFactory,
    // The resolver creates a separate, production-only public probe fetcher.
    // Keep the actual MIME/length/SHA-256 verification on fixture storage.
    probeFactory: () => createShopBrandPublicMediaProbe(fetcher),
    selectorFactory: ({ shopId }) =>
      ({
        connect: async () => undefined,
        tools: async () => [],
        close: async () => undefined,
        call: async (tool: string, params: unknown) => {
          expect(shopId).toBe(request.shopId);
          expect(tool).toBe("commerce_get_product");
          expect(params).toEqual({
            productId: request.productId,
            variantId: request.variantId,
          });
          return {
            status: "OK",
            data: {
              product: {
                productId:
                  fault === "wrong-product"
                    ? "foreign-product"
                    : request.productId,
                variantId: request.variantId,
                title: "Coat",
                url: null,
                available: true,
                unitPrice: "12.00",
                currency: "GBP",
                productType: null,
                vendor: null,
                imageUrl: fault === "missing-product" ? null : sourceUrl,
                saleEvidence: null,
                observedAt: new Date().toISOString(),
              },
            },
          };
        },
      }) as never,
  });
  const prepare: typeof prepareOutreachCompositeForBinding = (input, log) =>
    prepareOutreachCompositeForBinding(input, log, {
      configuration: platformConsumerConfiguration,
      readR2,
      logo: resolveConversationLogo,
      prepare: (input, deps) =>
        prepareRecoveryOutreachCompositeImageV1(
          fault === "deadline" ? { ...input, deadlineAt: Date.now() } : input,
          {
            ...deps,
            fetcher,
            transportFactory,
            probe: createShopBrandPublicMediaProbe(fetcher),
          },
        ),
    });
  async function addLogo(domain: string) {
    const bytes = await sharp({
      create: {
        width: 1125,
        height: 600,
        channels: 3,
        background: { r: 190, g: 30, b: 20 },
      },
    })
      .jpeg()
      .toBuffer();
    const host = new URL(
      domain.startsWith("https://") ? domain : `https://${domain}`,
    ).hostname;
    const key = `shop-brands/${host}/logo/sha256-${hash(bytes)}.jpg`;
    objects.set(key, {
      bytes,
      head: {
        $metadata: {},
        ContentType: "image/jpeg",
        ContentLength: bytes.length,
      },
    });
    const now = new Date().toISOString();
    const fingerprint = `sha256:${hash(bytes)}`;
    await db.shopBrand.update({
      where: { shopId: request.shopId },
      data: {
        whatsAppMedia: {
          schemaVersion: 1,
          roles: {
            LOGO: {
              source: {
                url: "https://catalog.example.net/logo.jpg",
                reference: null,
                generation: 1,
                fingerprint,
                observedAt: now,
              },
              work: {
                status: "READY",
                attempts: 1,
                retryAfter: null,
                leaseOwner: null,
                leaseUntil: null,
                failureCode: null,
                lastCheckedAt: now,
              },
              ready: {
                sourceGeneration: 1,
                sourceFingerprint: fingerprint,
                objectKey: key,
                contentType: "image/jpeg",
                width: 1125,
                height: 600,
                sizeBytes: bytes.length,
                contentSha256: hash(bytes),
                verifiedAt: now,
              },
            },
          },
        },
      },
    });
  }
  return {
    resolver,
    prepare,
    addLogo,
    logger,
    objects,
    compositeKeys,
    fetches,
  };
}
