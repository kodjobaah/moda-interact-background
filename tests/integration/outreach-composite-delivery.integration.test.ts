import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { RecoveryTemplatePreparer } from "../../src/services/recovery-template-preparation/recovery-template-preparer.service.js";
import { PrismaRecoveryTemplateRepository } from "../../src/services/recovery-template-preparation/recovery-template-repository.js";
import { currentCommonReferenceMatches } from "../../src/services/recovery-multipart/common-layout.js";
import {
  checkFinalTemplateRegistration,
  type FinalTemplateContext,
} from "../../src/services/recovery-template-integration/final-template-registration.service.js";
import { templateSendFields } from "../../src/services/recovery-template-integration/prepared-template-send.js";
import { prepareAutomatedTemplateInput } from "../../src/services/conversation-moderation/automated-template-input.js";
import { startArch040BackgroundMocks } from "./fixtures/arch040-background-mocks.fixture.js";
import {
  seedCatalogue,
  type Catalogue,
  stages,
  offers,
  publicOrigin,
} from "./fixtures/outreach-composite/catalogue.js";
import {
  seedCheckout,
  platforms,
  recipient,
  brandName,
  basketSummary,
} from "./fixtures/outreach-composite/checkout.js";
import {
  createMediaFixture,
  type MediaFault,
} from "./fixtures/outreach-composite/media.js";

const url = process.env.TEST_DATABASE_URL;
const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;
const cases = platforms.flatMap((platform) =>
  stages.flatMap((stage) =>
    offers.flatMap((offer) =>
      [false, true].map((logo) => ({ platform, stage, offer, logo })),
    ),
  ),
);
const faults: MediaFault[] = [
  "missing-product",
  "wrong-product",
  "composite-write",
  "public-probe",
  "deadline",
];

/** Integration of the actual prepare -> locked registration check -> provider
 * transport boundaries, NOT a worker/billing/consent lifecycle test. */
integration("Proactive outreach composite delivery boundary", () => {
  let db: PrismaClient;
  let harness: Awaited<ReturnType<typeof startArch040BackgroundMocks>>;
  let catalogue: Catalogue;
  let wabaId: string;
  beforeAll(async () => {
    // The imported production readers also use DATABASE_URL. Never use an
    // environment accidentally pointing to a merchant or hosted database.
    if (
      !url ||
      process.env.DATABASE_URL !== url ||
      process.env.DEPLOYMENT_ENVIRONMENT_NAME !== "test" ||
      !["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname)
    )
      throw new Error("Use the disposable integration runner");
    db = new PrismaClient({ datasourceUrl: url });
    harness = await startArch040BackgroundMocks();
    wabaId = harness.provider.getProviderAccountId();
    catalogue = await seedCatalogue(db, wabaId);
  }, 60_000);
  afterAll(async () => {
    try {
      await catalogue?.close();
    } finally {
      try {
        await harness?.close();
      } finally {
        await db?.$disconnect();
      }
    }
  });

  async function verifyScenario(
    platform: (typeof platforms)[number],
    stage: (typeof stages)[number],
    offer: (typeof offers)[number],
    logo: boolean,
    fault: MediaFault,
  ) {
    const f = await seedCheckout(db, catalogue, wabaId, platform, stage, offer);
    try {
      const media = await createMediaFixture(
        db,
        f.request.productImage!,
        fault,
      );
      if (logo) await media.addLogo(f.shop.domain);
      const service = new RecoveryTemplatePreparer(
        new PrismaRecoveryTemplateRepository(db),
        async () => wabaId,
        async () => null,
        [new URL(publicOrigin).hostname],
        () => new Date(),
        media.logger,
        () => media.resolver,
        (ref) =>
          db.$transaction((tx) => currentCommonReferenceMatches(tx, ref)),
        media.prepare,
      );
      const prepared = await service.prepare(f.request);
      expect(prepared).toMatchObject({
        outcome: "prepared",
        purpose: `${stage}_${offer}`,
      });
      if (prepared.outcome !== "prepared")
        throw new Error(`Unexpected preparation refusal: ${prepared.reason}`);
      const imageExpected = fault === "none";
      if (fault !== "missing-product" && fault !== "wrong-product") {
        // Prove that the product derivative passed its own public GET/hash check
        // before testing composite preparation or any composite-specific fault.
        expect(media.logger.info).toHaveBeenCalledWith(
          "recovery_product_media.ready",
          expect.objectContaining({
            result: "READY",
            sourceStage: "FINAL_BINDING_FENCE",
            attemptId: f.attempt.id,
          }),
        );
        expect(
          media.fetches.some((url) =>
            url.startsWith(`${publicOrigin}/outreach-products/`),
          ),
        ).toBe(true);
      }
      const expected = catalogue.templates.find(
        (t) =>
          t.stage === stage && t.offer === offer && t.image === imageExpected,
      )!;
      expect(prepared.providerTemplateName).toBe(expected.name);
      const fields = templateSendFields(prepared, f.promise);
      expect(fields.bodyParameters).toEqual([
        brandName,
        basketSummary,
        ...(offer === "NO_OFFER"
          ? []
          : [offer === "CODE_OFFER" ? "SAVE10" : "Verified discount"]),
        f.website,
        f.checkoutUrl,
      ]);
      expect(fields.imageHeader !== undefined).toBe(imageExpected);
      expect(expected.components).toContainEqual({
        type: "FOOTER",
        text: "Reply STOP to opt out.",
      });
      const context: FinalTemplateContext = {
        conversationId: f.conversation.id,
        recoveryId: f.recovery.id,
        attemptId: f.attempt.id,
        recipient,
        actor: "AUTOMATION",
        parameters: {
          header: fields.textHeader ? [fields.textHeader] : [],
          body: fields.bodyParameters ?? [],
          ...(fields.imageHeader
            ? { imageHeaderUrl: fields.imageHeader.link }
            : {}),
        },
      };
      const check = (ctx = context) =>
        db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM commerce."Shop" WHERE id = ${f.shop.id} FOR UPDATE`;
          await tx.$queryRaw`SELECT id FROM whatsapp."Conversation" WHERE id = ${f.conversation.id} FOR UPDATE`;
          return checkFinalTemplateRegistration(
            tx,
            fields.templateRegistration!,
            new Date(),
            ctx,
          );
        });
      expect(await check()).toBeNull();
      if (imageExpected) {
        const image = prepared.outreachComposite!.image;
        expect(image.provenance).toMatchObject({
          shopId: f.shop.id,
          checkoutRecoveryId: f.recovery.id,
          outreachAttemptId: f.attempt.id,
          generation: 1,
          stage,
          offer,
          platform,
          registrationId: prepared.registrationId,
          product: {
            productId: f.request.productImage!.productId,
            variantId: f.request.productImage!.variantId,
          },
        });
        expect(image.provenance.logo === null).toBe(!logo);
        expect(fields.imageHeader!.link).toBe(
          `${publicOrigin}/${image.objectKey}`,
        );
        expect(image.objectKey).toMatch(/^outreach-composites\/v1\//);
        expect(media.compositeKeys.size).toBe(1);
        expect(media.fetches).toContain(image.publicUrl);
        const bytes = media.objects.get(image.objectKey)!.bytes;
        expect(createHash("sha256").update(bytes).digest("hex")).toBe(
          image.contentSha256,
        );
        expect(await sharp(bytes).metadata()).toMatchObject({
          format: "jpeg",
          width: 1125,
          height: 900,
        });
        const photo = await sharp(bytes)
          .extract({ left: 560, top: 600, width: 1, height: 1 })
          .raw()
          .toBuffer();
        const green = (r: number, g: number, b: number) =>
          r < 90 && g > 130 && b < 100;
        expect(green(photo[0]!, photo[1]!, photo[2]!)).toBe(true);
        const header = await sharp(bytes)
          .extract({ left: 0, top: 0, width: 1125, height: 300 })
          .raw()
          .toBuffer();
        expect(header.some((n) => n < 100)).toBe(true);
        let greenHeader = 0;
        for (let i = 0; i < header.length; i += 3)
          if (green(header[i]!, header[i + 1]!, header[i + 2]!)) greenHeader++;
        expect(greenHeader).toBe(0);
        expect(
          await check({
            ...context,
            parameters: {
              ...context.parameters!,
              imageHeaderUrl: `${publicOrigin}/different.jpg`,
            },
          }),
        ).toBe(
          stage === "INITIAL"
            ? "INITIAL_OUTREACH_IMAGE_INVALID"
            : "TEMPLATE_REGISTRATION_UNAVAILABLE",
        );
        expect(await check({ ...context, attemptId: "another-attempt" })).toBe(
          "TEMPLATE_REGISTRATION_UNAVAILABLE",
        );
        // Fresh database authority must still match the frozen product.
        await db.checkoutRecovery.update({
          where: { id: f.recovery.id },
          data: {
            lineItems: [{ ...f.lineItems[0], variantId: "different-variant" }],
          },
        });
        expect(await check()).toBe("TEMPLATE_REGISTRATION_UNAVAILABLE");
        await db.checkoutRecovery.update({
          where: { id: f.recovery.id },
          data: { lineItems: f.lineItems },
        });
      } else {
        expect(prepared.outreachComposite).toBeUndefined();
        const expectedReason = {
          "missing-product": "PRODUCT_IMAGE_UNAVAILABLE",
          "wrong-product": "PRODUCT_IDENTITY_MISMATCH",
          "composite-write": "R2_UNAVAILABLE",
          "public-probe": "PUBLIC_IMAGE_UNAVAILABLE",
          deadline: "MEDIA_DEADLINE",
          none: "",
        }[fault];
        const expectedStage = {
          "missing-product": "SOURCE",
          "wrong-product": "SOURCE",
          "composite-write": "R2",
          "public-probe": "PUBLIC_PROBE",
          deadline: "CONFIGURATION",
          none: "",
        }[fault];
        expect(media.logger.warn).toHaveBeenCalledWith(
          "recovery.outreach.composite_omitted",
          expect.objectContaining({
            reason: expectedReason,
            mediaStage: expectedStage,
          }),
        );
        if (fault === "public-probe") {
          // The intended corrupt-byte probe is for the generated composite,
          // not the already verified product derivative.
          expect(media.compositeKeys.size).toBe(1);
          const key = [...media.compositeKeys][0]!;
          expect(media.fetches).toContain(`${publicOrigin}/${key}`);
        }
      }
      if (stage === "FOLLOW_UP") {
        await db.checkoutRecovery.update({
          where: { id: f.recovery.id },
          data: { lineItems: [{ ...f.lineItems[0], quantity: 3 }] },
        });
        expect(await check()).toBe("TEMPLATE_REGISTRATION_UNAVAILABLE");
        await db.checkoutRecovery.update({
          where: { id: f.recovery.id },
          data: { lineItems: f.lineItems },
        });
      }
      expect(await check()).toBeNull();
      if (!imageExpected && stage === "FOLLOW_UP") {
        const exact = catalogue.templates.find(
          (t) => t.stage === stage && t.offer === offer && t.image,
        )!;
        expect(
          await service.prepare({
            ...f.request,
            selection: {
              kind: "EXACT",
              templateName: exact.name,
              languageCode: "en_US",
            },
          }),
        ).toMatchObject({ outcome: "unavailable", reason: "MEDIA_NOT_READY" });
      }
      // No real Meta traffic. This intentionally calls the emulator only after
      // the registration boundary; it does not impersonate a full send permit.
      const before = harness.requests.length;
      const result = await harness.provider.sendWhatsAppTemplate(
        prepareAutomatedTemplateInput({ ...fields, to: recipient })
          .providerInput,
      );
      expect(result.providerMessageId).toBeTruthy();
      const messages = await harness.whatsapp.waitForMessageCount(before + 1);
      expect(harness.requests).toHaveLength(before + 1);
      expect(messages[before]!.body).toMatchObject({
        type: "template",
        to: recipient,
        template: {
          name: expected.name,
          language: { code: "en_US" },
          components: prepared.template.components,
        },
      });
    } finally {
      await f.close();
    }
  }
  it.each(cases)(
    "$platform $stage $offer (logo=$logo) reaches the emulator with the correct composite",
    async ({ platform, stage, offer, logo }) => {
      await verifyScenario(platform, stage, offer, logo, "none");
    },
    60_000,
  );
  it.each(
    platforms.flatMap((platform) =>
      stages.flatMap((stage) =>
        faults.map((fault) => ({ platform, stage, fault })),
      ),
    ),
  )(
    "$platform $stage falls back to approved TEXT on $fault",
    async ({ platform, stage, fault }) => {
      await verifyScenario(platform, stage, "NO_OFFER", false, fault);
    },
    60_000,
  );
});
