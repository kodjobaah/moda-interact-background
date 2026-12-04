import type { PrismaClient } from "@prisma/client";
import { expect, vi } from "vitest";
import sharp from "sharp";
import {
  prepareConversationProductImage,
  prepareRecoveryCompositeImageV2,
} from "@modainteract/moda-interact-shared/commerce/presentation/node";
import { resolveConversationLogo } from "../../../../src/services/conversation-brand-media.js";
import { prepareConversationDelivery } from "../../../../src/services/conversation-product-media.js";
import type { CompositeDependencies } from "../../../../src/services/recovery-multipart/composite.js";
import type { readR2Configuration } from "../../../../src/services/platform-configuration/consumers.js";
import type { SafeFetcher } from "../../../../src/services/shop-brand-media/contracts.js";
import type { BrandR2Transport } from "../../../../src/services/shop-brand-media/r2-writer.js";
import { createShopBrandPublicMediaProbe } from "../../../../src/services/shop-brand-media/public-probe.js";
import { createMediaFixture } from "../outreach-composite/media.js";
import { bucketName, publicOrigin } from "../outreach-composite/catalogue.js";
import type { LifecycleCheckout } from "../outreach-lifecycle/authority.js";
import {
  hasLogo,
  productSource,
  type RecommendationScenario,
} from "./recommendation.js";

/** Real native product transform, composite renderer and public hash probe.
 * Use the same in-memory R2 object store as the validated outreach fixtures;
 * reject all requests other than these exact sources and public test objects. */
export async function conversationMedia(
  db: PrismaClient,
  f: LifecycleCheckout,
  scenario: RecommendationScenario,
) {
  const media = await createMediaFixture(db, f.request.productImage!, "none");
  if (hasLogo(scenario)) await media.addLogo(f.shop.domain);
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
  const fetches: string[] = [];
  const fetcher: SafeFetcher = {
    fetch: async (url) => {
      fetches.push(url);
      if (url === productSource(0) || url === productSource(1))
        return { bytes: source, declaredContentType: "image/jpeg" };
      if (!url.startsWith(`${publicOrigin}/`))
        throw new Error("External media access refused");
      const object = media.objects.get(url.slice(publicOrigin.length + 1));
      if (!object) throw new Error("Missing media object");
      return { bytes: object.bytes, declaredContentType: "image/jpeg" };
    },
  };
  const transportFactory = (): BrandR2Transport => ({
    head: async ({ Bucket, Key }) => {
      expect(Bucket).toBe(bucketName);
      const object = media.objects.get(Key!);
      if (!object) throw { $metadata: { httpStatusCode: 404 } };
      return object.head;
    },
    put: async (put) => {
      expect(put.Bucket).toBe(bucketName);
      expect(put.IfNoneMatch).toBe("*");
      const key = put.Key!;
      if (
        scenario === "composite-upload-failed" &&
        key.startsWith("conversation-composites/")
      )
        throw new Error("Synthetic composite upload failure");
      expect(media.objects.has(key)).toBe(false);
      if (!Buffer.isBuffer(put.Body))
        throw new Error("Expected verified image bytes");
      media.objects.set(key, {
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
  const credentials: typeof readR2Configuration = async () => ({
    endpoint: "https://fixture.r2.cloudflarestorage.com",
    bucket: bucketName,
    accessKeyId: "fixture-access",
    secretAccessKey: "fixture-secret",
    maxUploadBytes: 10000000,
    maxXlsxUncompressedBytes: 10000000,
  });
  const settings = async () => ({ publicOrigin, bucketName });
  const network = {
    fetcher,
    transportFactory,
    probe: createShopBrandPublicMediaProbe(fetcher),
  };
  const prepareProduct = vi.fn<typeof prepareConversationProductImage>(
    (input) => prepareConversationProductImage(input, network),
  );
  const prepareComposite = vi.fn<typeof prepareRecoveryCompositeImageV2>(
    (input) => prepareRecoveryCompositeImageV2(input, network),
  );
  const product = vi.fn<typeof prepareConversationDelivery>((input) =>
    prepareConversationDelivery(input, {
      readR2Configuration: credentials,
      readShopBrandPublicMediaConfiguration: settings,
      prepareConversationProductImage: prepareProduct,
    }),
  );
  const compositeDependencies: CompositeDependencies = {
    product,
    prepare: prepareComposite,
    settings,
    credentials,
    logoResolver: resolveConversationLogo,
  };
  return {
    compositeDependencies,
    product,
    prepareProduct,
    prepareComposite,
    fetches,
    objects: media.objects,
  };
}
