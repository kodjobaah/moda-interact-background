import { describe, expect, it, vi } from "vitest";
import { prepareOutreachCompositeForBinding } from "../../../../src/services/recovery-product-media/outreach-composite-preparation.js";
import { templateProfile } from "../recovery-multipart/composite-profile.fixture.js";

type CompositeInput = Parameters<typeof prepareOutreachCompositeForBinding>[0];
type Dependencies = NonNullable<
  Parameters<typeof prepareOutreachCompositeForBinding>[2]
>;

describe("initial outreach composite branding", () => {
  it.each(["lookup", "fetch"] as const)(
    "keeps the product and shop name when the logo %s fails",
    async (failure) => {
      const publicOrigin = "https://assets.example.com";
      const product = {
        shopId: "shop-1",
        checkoutRecoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        generation: 1,
        platform: "SHOPIFY",
        productId: "product-1",
        variantId: null,
        objectKey: "product.jpg",
        contentSha256: "a".repeat(64),
      };
      const input = {
        input: {
          shopId: product.shopId,
          stage: "INITIAL",
          offerPresentation: "NO_OFFER",
          productImage: product,
        },
        registration: {
          id: "registration-1",
          submittedContentHash: "content-hash",
        },
        reference: { prepared: templateProfile() },
        product: {
          result: { kind: "READY", ...product },
          compositeSource: product,
          validateBeforeBinding: async () => true,
        },
        shopName: "Demo Store",
        shopSite: "store.example.com",
      } as CompositeInput;
      const logo = {
        image: { publicOrigin, origin: { shopId: product.shopId } },
        policyRef: {
          environment: "test",
          key: "shopBrand.publicMedia",
          id: "media-policy",
          version: 1,
          publicOrigin,
        },
      } as NonNullable<Awaited<ReturnType<Dependencies["logo"]>>>;
      const render = vi
        .fn<Dependencies["prepare"]>()
        .mockImplementation(async (media) => {
          if (media.logo) {
            return {
              kind: "OMITTED",
              stage: "SOURCE",
              reason: "SOURCE_UNAVAILABLE",
              durationMs: 0,
            };
          }
          return {
            kind: "READY",
            stage: "READY",
            durationMs: 0,
            textBounds: { width: 10, height: 10 },
            image: {
              provenance: { logo: null, product: media.product },
            } as Extract<
              Awaited<ReturnType<Dependencies["prepare"]>>,
              { kind: "READY" }
            >["image"],
          };
        });
      const readConfiguration = vi.fn(async (key: string) =>
        key === "shopBrand.publicMedia"
          ? {
              rowId: "media-policy",
              version: 1,
              value: { publicOrigin, bucketName: "test-media" },
            }
          : {
              value: {
                outreachCompositeMediaTimeoutMs: 5_000,
                outreachCompositeMediaMaxBudgetMs: 30_000,
              },
            },
      );
      const lookup = vi.fn<Dependencies["logo"]>();
      if (failure === "lookup")
        lookup.mockRejectedValue(new Error("Logo unavailable"));
      else lookup.mockResolvedValue(logo);

      const result = await prepareOutreachCompositeForBinding(
        input,
        { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        {
          configuration: {
            read: readConfiguration,
          } as unknown as Dependencies["configuration"],
          readR2: async () => ({
            endpoint: "https://fixture.r2.cloudflarestorage.com",
            bucket: "test-media",
            accessKeyId: "fixture",
            secretAccessKey: "fixture",
            maxUploadBytes: 10_000_000,
            maxXlsxUncompressedBytes: 10_000_000,
          }),
          logo: lookup,
          prepare: render,
        },
      );

      expect(render).toHaveBeenCalledTimes(failure === "lookup" ? 1 : 2);
      expect(render).toHaveBeenLastCalledWith(
        expect.objectContaining({
          logo: null,
          context: expect.objectContaining({ shopName: "Demo Store" }),
          product,
        }),
        expect.anything(),
      );
      expect(result?.image.provenance).toMatchObject({ logo: null, product });
    },
  );
});
