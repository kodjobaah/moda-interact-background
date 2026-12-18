import "dotenv/config";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { ConversationWrapperService } from "../../src/services/conversation-wrappers/service.js";
import { PrismaConversationWrapperReadRepository } from "../../src/services/conversation-wrappers/repository.js";
import { composeAiOutbound } from "../../src/services/conversation-wrappers/compose-ai-outbound.js";
import { OutboundAdmissionReservationService } from "../../src/services/outbound-whatsapp-admission/outbound-admission-reservation.service.js";
import { OutboundMessageDeliveryService } from "../../src/services/outbound-whatsapp-admission/outbound-message-delivery.service.js";
import { AiTurnOwnershipService } from "../../src/services/recovery-conversation/ai-turn-ownership.service.js";
import { OutboundSendFenceService } from "../../src/services/recovery-conversation/outbound-send-fence.service.js";
import { recoveryRuntimeEligibility } from "../../src/services/recovery-conversation/recovery-runtime-eligibility.service.js";
import { RecoveryMultipartDeliveryEngine } from "../../src/services/recovery-multipart/engine.js";
import { readFrozenMultipart } from "../../src/services/recovery-multipart/frozen.js";
import { writeLocalStop } from "../../src/services/whatsapp-contact-opt-out/stop-writer.js";
import {
  createFollowUpWorkerHarness,
  requireDisposableWorkerUrls,
  type FollowUpWorkerHarness,
} from "./fixtures/outreach-worker/harness.js";
import { expectCredits } from "./fixtures/outreach-lifecycle/authority.js";
import {
  brandName,
  platforms,
  recipient,
} from "./fixtures/outreach-composite/checkout.js";
import { publicOrigin } from "./fixtures/outreach-composite/catalogue.js";
import { conversationMedia } from "./fixtures/conversation-product-delivery/media.js";
import { openCustomerTurn } from "./fixtures/conversation-product-delivery/turn.js";
import {
  cancelledTail,
  productSource,
  recommendation,
  scenarios,
  textOnly,
} from "./fixtures/conversation-product-delivery/recommendation.js";

const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;

/** Service-boundary integration: a genuine confirmed test initial send,
 * assigned inbound and moderation, real wrapper/renderer, reservation, final
 * permits, provider HTTP and receipt settlement. The agent result and external
 * media are deterministic; BullMQ continuation delivery is driven explicitly. */
integration("Conversation product delivery lifecycle", () => {
  let db: PrismaClient;
  let harness: FollowUpWorkerHarness;
  beforeAll(async () => {
    const { databaseUrl, redisUrl } = requireDisposableWorkerUrls();
    vi.stubEnv("RECOVERY_COMPOSITE_REPLY_ENABLED", "true");
    db = new PrismaClient({ datasourceUrl: databaseUrl });
    harness = await createFollowUpWorkerHarness(db, redisUrl);
  }, 60_000);
  afterAll(async () => {
    try {
      await harness?.close();
    } finally {
      try {
        await db?.$disconnect();
      } finally {
        vi.unstubAllEnvs();
      }
    }
  }, 60_000);

  it.each(
    platforms.flatMap((platform) =>
      scenarios.map((scenario) => ({ platform, scenario })),
    ),
  )(
    "$platform $scenario preserves verified conversational delivery",
    async ({ platform, scenario }) => {
      const { f, before } = await harness.establishInitial(platform);
      const turn = await openCustomerTurn(db, f, harness);
      const media = await conversationMedia(db, f, scenario);
      const selected = recommendation(f, platform, scenario);
      const admission = await new OutboundAdmissionReservationService(
        db,
      ).reserve({
        shopId: f.shop.id,
        conversationId: f.conversation.id,
        senderType: "AGENT",
        idempotencyKey: `conversation-product-${randomUUID()}`,
      });
      if (admission.kind !== "admitted" || admission.terminal)
        throw new Error(
          `Reply reservation refused: ${JSON.stringify(admission)}`,
        );
      const wrapper = new ConversationWrapperService({
        repository: new PrismaConversationWrapperReadRepository(db),
        compositeDependencies: media.compositeDependencies,
      });
      const composed = await composeAiOutbound(wrapper, {
        conversationId: f.conversation.id,
        messageId: admission.messageId,
        generatedResponse: selected.replyText,
        mediaDeadlineAt: selected.presentation.deadlineAt!,
        commercePresentation: selected.presentation,
      });
      if (
        composed.kind !== "ready" ||
        !composed.commonLayout ||
        !composed.multipartPlan
      )
        throw new Error(
          `Reply composition refused: ${JSON.stringify(composed)}`,
        );
      expect(composed.presentedPairs).toEqual(selected.pairs);
      const common = composed.commonLayout;
      const parts = composed.multipartPlan.parts;
      expect(common.boundaries.header).toContain(brandName);
      expect(common.boundaries.header).not.toContain("https://");
      expect(common.boundaries.footer).toContain(f.website);
      expect(common.boundaries.footer).toContain(f.checkoutUrl);
      for (const url of selected.urls)
        expect(common.boundaries.body).toContain(url);
      const composite = scenario === "with-logo";
      const expectedKinds = composite
        ? ["COMPOSITE_IMAGE"]
        : textOnly(scenario)
          ? ["TEXT"]
          : ["TEXT", "IMAGE"];
      expect(parts.map((p) => p.plan.kind)).toEqual(expectedKinds);
      expect(media.product).toHaveBeenCalledOnce();
      expect(
        media.fetches.filter((url) => url === productSource(1)),
      ).toHaveLength(0);
      if (textOnly(scenario)) {
        expect(media.prepareProduct).not.toHaveBeenCalled();
        expect(media.prepareComposite).not.toHaveBeenCalled();
      } else {
        expect(media.prepareProduct).toHaveBeenCalledOnce();
        const output = await media.prepareProduct.mock.results[0]!.value;
        expect(output.kind).toBe("READY");
        if (output.kind !== "READY")
          throw new Error("Product image not prepared");
        expect(output.image).toMatchObject({
          shopId: f.shop.id,
          ...selected.pairs[0],
        });
        expect(media.fetches).toContain(productSource(0));
        const imagePart = parts.find(
          (p) => p.plan.kind === "IMAGE" || p.plan.kind === "COMPOSITE_IMAGE",
        )!;
        if (
          imagePart.plan.kind !== "IMAGE" &&
          imagePart.plan.kind !== "COMPOSITE_IMAGE"
        )
          throw new Error("Expected one image");
        const image = imagePart.plan.image;
        expect(image.publicUrl).toBe(`${publicOrigin}/${image.objectKey}`);
        const bytes = media.objects.get(image.objectKey)?.bytes;
        if (!bytes) throw new Error("Image was not persisted by media writer");
        if (composite) {
          expect(composed.compositeReceipt?.product).toMatchObject(
            selected.pairs[0]!,
          );
          expect(imagePart.role).toBe("HEADER");
          if (imagePart.plan.kind !== "COMPOSITE_IMAGE")
            throw new Error("Expected composite image");
          const profile = imagePart.plan.image.provenance.profile;
          const pixel = await sharp(bytes)
            .extract({
              left: profile.productLeft + Math.floor(profile.productWidth / 2),
              top: profile.productTop + Math.floor(profile.productHeight / 2),
              width: 1,
              height: 1,
            })
            .removeAlpha()
            .raw()
            .toBuffer();
          expect(pixel[1]).toBeGreaterThan(130);
          expect(pixel[0]).toBeLessThan(80);
          expect(imagePart.plan.image.provenance.headerText).toBe(
            common.boundaries.header,
          );
        } else {
          expect(imagePart.role).toBe("PRODUCT");
          expect(parts[0]).toMatchObject({
            role: "HEADER",
            plan: {
              kind: "TEXT",
              body: common.variables["shop.name"],
            },
          });
          expect(imagePart.plan.body).toBe(
            common.boundaries.body + common.boundaries.footer,
          );
          expect(composed.compositeReceipt).toBeUndefined();
        }
      }
      if (scenario === "composite-upload-failed") {
        expect(media.prepareComposite).toHaveBeenCalledOnce();
        expect(
          await media.prepareComposite.mock.results[0]!.value,
        ).toMatchObject({ kind: "OMITTED", stage: "R2" });
      }

      // Move only the final permit clock in the expiry case, after the header
      // has been delivered. The engine's short media deadline remains real.
      let permitClock: Date | undefined;
      const fence = new OutboundSendFenceService(
        db,
        recoveryRuntimeEligibility,
        () => permitClock ?? new Date(),
      );
      const permit = vi.spyOn(fence, "admitProviderDispatch");
      const engine = new RecoveryMultipartDeliveryEngine(
        db,
        harness.provider.provider,
        fence,
      );
      const delivery = new OutboundMessageDeliveryService(
        db,
        harness.provider.provider as never,
        undefined,
        new AiTurnOwnershipService(db),
        fence,
        turn.moderation,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        engine,
      );
      const input = {
        ...admission,
        to: recipient,
        text: composed.text,
        commonLayout: common,
        multipartPlan: composed.multipartPlan,
        ...(composed.compositeReceipt
          ? { compositeReceipt: composed.compositeReceipt }
          : {}),
        ...(composed.brandMediaPolicy
          ? { brandMediaPolicy: composed.brandMediaPolicy }
          : {}),
        expectedControlRevision: turn.current.controlRevision,
        expectedInboundVersion: turn.current.inboundVersion,
        presentationReceipt: {
          shopId: f.shop.id,
          conversationId: f.conversation.id,
          messageId: admission.messageId,
          controlRevision: turn.current.controlRevision,
          inboundVersion: turn.current.inboundVersion,
          firstPair: selected.pairs[0]!,
        },
      };
      expect(await delivery.sendPreparedConversation(input)).toMatchObject({
        kind: "admitted",
      });
      const list = () =>
        db.conversationDeliveryPart.findMany({
          where: { messageId: admission.messageId },
          orderBy: { ordinal: "asc" },
        });
      const root = () =>
        db.conversationMessage.findUniqueOrThrow({
          where: { id: admission.messageId },
        });
      const frozen = readFrozenMultipart((await root()).outboundPresentation);
      expect(frozen?.plan).toEqual(composed.multipartPlan);
      expect(
        await db.conversationModerationAssessment.count({
          where: {
            conversationMessageId: admission.messageId,
            decision: "ALLOW",
          },
        }),
      ).toBe(1);
      expect(await list()).toHaveLength(parts.length);
      const expectedPhysicalCount = cancelledTail(scenario) ? 1 : parts.length;
      for (let i = 0; i < expectedPhysicalCount; i++) {
        const stored = (await list())[i]!;
        expect(stored.state).toBe("ACKNOWLEDGED");
        if (!stored.providerMessageId)
          throw new Error("Missing provider acknowledgement");
        const physical = (
          await harness.provider.whatsapp.waitForMessageCount(before + i + 1)
        )[before + i]!.body;
        const plan = parts[i]!.plan;
        expect(physical).toMatchObject(
          plan.kind === "TEXT"
            ? { to: recipient, type: "text", text: { body: plan.body } }
            : {
                to: recipient,
                type: "image",
                image: { link: plan.image.publicUrl, caption: plan.body },
              },
        );
        const event = {
          schemaVersion: 2 as const,
          providerAccountId: harness.accountId,
          providerPhoneNumberId: harness.poolPhone,
          providerMessageId: stored.providerMessageId,
          occurredAt: new Date().toISOString(),
        };
        // Acknowledgement and SENT do not authorize the next part; require delivery.
        expect(await engine.observe({ ...event, status: "SENT" })).toBe(true);
        await engine.continue(admission.messageId);
        expect(harness.provider.requests).toHaveLength(before + i + 1);
        for (const status of ["DELIVERED", "READ"] as const) {
          const receipt = { ...event, status };
          expect(await engine.observe(receipt)).toBe(true);
          expect(await engine.observe(receipt)).toBe(true);
        }
        expect(
          await db.conversationDeliveryStatusReceipt.count({
            where: { partId: stored.id },
          }),
        ).toBe(3);
        expect((await list())[i]!.state).toBe("READ");
        if (scenario === "stop-between-parts")
          await writeLocalStop(db, {
            canonical: recipient,
            shopId: f.shop.id,
            eventId: randomUUID(),
            at: new Date(),
          });
        if (scenario === "window-expires-between-parts")
          permitClock = turn.closesAt;
        await engine.continue(admission.messageId);
      }
      if (scenario === "window-expires-between-parts") {
        const result = await permit.mock.results.at(-1)!.value;
        expect(result).toMatchObject({
          kind: "suppressed",
          reason: "customer-window-closed",
        });
      }
      expect((await list()).map((p) => p.state)).toEqual(
        cancelledTail(scenario)
          ? ["READ", "CANCELLED"]
          : parts.map(() => "READ"),
      );
      expect(await root()).toMatchObject({
        content: composed.text,
        status: cancelledTail(scenario) ? "FAILED" : "READ",
      });
      await delivery.sendPreparedConversation(input);
      await engine.continue(admission.messageId);
      expect(harness.provider.requests).toHaveLength(
        before + expectedPhysicalCount,
      );
      expect(
        await db.usageEvent.count({
          where: {
            sourceId: admission.messageId,
            metric: "OUTBOUND_AUTOMATED_MESSAGE",
          },
        }),
      ).toBe(1);
      expect(
        await db.usageEvent.count({
          where: {
            sourceId: admission.messageId,
            metric: "DELIVERED_WHATSAPP_MESSAGE",
          },
        }),
      ).toBe(cancelledTail(scenario) ? 0 : 1);
      expect(
        await db.recoveryOutreachAttempt.count({
          where: { checkoutRecoveryId: f.recovery.id },
        }),
      ).toBe(1);
      await expectCredits(db, f.shop.id, 0, 1);
      permit.mockRestore();
    },
    120_000,
  );
});
