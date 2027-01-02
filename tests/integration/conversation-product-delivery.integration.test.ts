import "dotenv/config";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { ConversationWrapperService } from "../../src/services/conversation-wrappers/service.js";
import { PrismaConversationWrapperReadRepository } from "../../src/services/conversation-wrappers/repository.js";
import { composeAiOutbound } from "../../src/services/conversation-wrappers/compose-ai-outbound.js";
import { ConversationTurnProcessor } from "../../src/services/conversation-turn-processor.service.js";
import { conversationService } from "../../src/services/conversation.service.js";
import { OutboundAdmissionReservationService } from "../../src/services/outbound-whatsapp-admission/outbound-admission-reservation.service.js";
import { OutboundMessageDeliveryService } from "../../src/services/outbound-whatsapp-admission/outbound-message-delivery.service.js";
import { AiTurnOwnershipService } from "../../src/services/recovery-conversation/ai-turn-ownership.service.js";
import { OutboundSendFenceService } from "../../src/services/recovery-conversation/outbound-send-fence.service.js";
import { recoveryRuntimeEligibility } from "../../src/services/recovery-conversation/recovery-runtime-eligibility.service.js";
import { RecoveryMultipartDeliveryEngine } from "../../src/services/recovery-multipart/engine.js";
import { readFrozenMultipart } from "../../src/services/recovery-multipart/frozen.js";
import { canProcessConversation } from "../../src/services/recovery-sender-pool/inbound-authority.js";
import { RecoverySenderPoolService } from "../../src/services/recovery-sender-pool/sender-pool.service.js";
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

  it("sends a quoted Shopify reply with multiple product photos on its first attempt", async () => {
    const { f, before } = await harness.establishInitial("SHOPIFY");
    await db.checkoutRecovery.update({
      where: { id: f.recovery.id },
      data: { status: "CANCELLED" },
    });
    await db.checkoutRecoveryStatusHistory.create({
      data: {
        checkoutRecoveryId: f.recovery.id,
        fromStatus: "MESSAGE_SENT",
        toStatus: "CANCELLED",
        reason: "CHECKOUT_RESUMED",
        source: "shopify.checkout",
      },
    });
    await new RecoverySenderPoolService(db).release(f.conversation.id);
    const turn = await openCustomerTurn(db, f, harness);
    const media = await conversationMedia(db, f, "multiple-products");
    const selected = recommendation(f, "SHOPIFY", "multiple-products");
    const ownership = new AiTurnOwnershipService(db);
    const fence = new OutboundSendFenceService(db, recoveryRuntimeEligibility);
    const engine = new RecoveryMultipartDeliveryEngine(
      db,
      harness.provider.provider,
      fence,
    );
    const delivery = new OutboundMessageDeliveryService(
      db,
      harness.provider.provider as never,
      undefined,
      ownership,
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
    const reservation = new OutboundAdmissionReservationService(db);
    const sendPreparedConversation = vi.spyOn(delivery, "sendPreparedConversation");
    const processor = new ConversationTurnProcessor({
      queue: { add: async () => {} },
      currentRouteActive: (id) => canProcessConversation(db, id),
      conversation: conversationService,
      ownership,
      admission: {
        reserve: (input) => reservation.reserve(input),
        sendPreparedText: (input) => delivery.sendPreparedText(input),
        sendPreparedConversation: (input) => delivery.sendPreparedConversation(input),
        failPrepared: (id, lease) => delivery.failPrepared(id, undefined, lease),
      },
      abuseAdmission: { admitSettledTurn: async () => ({ kind: "allowed" }) },
      loadTurn: async () => ({
        shopId: f.shop.id,
        to: recipient,
        customerPhone: recipient,
        conversationType: "RECOVERY",
        checkoutRecoveryId: f.recovery.id,
        hasReplyContext: true,
        context: {},
        languageMessage: "Which coat would you recommend?",
      }),
      runAgent: async () => ({
        replyText: selected.replyText,
        detectedLanguageTag: null,
        detectedLanguageConfidence: null,
        commercePresentation: selected.presentation,
      }),
      getResult: (result) => result,
      aiWrapper: new ConversationWrapperService({
        repository: new PrismaConversationWrapperReadRepository(db),
        compositeDependencies: media.compositeDependencies,
      }),
      runtimeConfig: {
        current: () => ({
          conversationQuietWindowMs: 0,
          conversationMaxSettleWindowMs: 0,
        }),
      } as never,
    });

    await processor.process({
      conversationId: f.conversation.id,
      observedVersion: turn.current.inboundVersion,
    });

    expect(sendPreparedConversation).toHaveBeenCalledOnce();
    const { messageId } = sendPreparedConversation.mock.calls[0]![0];
    const outbound = await db.conversationMessage.findUniqueOrThrow({
      where: { id: messageId },
    });
    expect(readFrozenMultipart(outbound.outboundPresentation)).toMatchObject({
      receipt: { productPairs: selected.pairs },
      plan: {
        parts: [{
          role: "ANSWER",
          plan: { kind: "CTA_URL", image: { productPairs: selected.pairs } },
        }],
      },
    });
    expect(
      await db.conversationDeliveryPart.findMany({ where: { messageId } }),
    ).toMatchObject([{ state: "ACKNOWLEDGED", providerMessageId: expect.any(String) }]);
    expect(harness.provider.requests.slice(before)).toEqual([
      { type: "interactive" },
    ]);
  }, 120_000);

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
      const hasProducts = !textOnly(scenario);
      expect(parts.map(({ role }) => role)).toEqual(
        hasProducts ? ["HEADER", "PRODUCT", "ANSWER"] : ["HEADER", "ANSWER"],
      );
      expect(parts[0]!.plan).toMatchObject(
        composite
          ? { kind: "COMPOSITE_IMAGE", body: "" }
          : { kind: "TEXT", body: common.boundaries.header },
      );
      expect(parts.at(-1)!.plan).toMatchObject({
        kind: "TEXT",
        body: common.boundaries.body + common.boundaries.footer,
      });
      expect(parts.filter(({ plan }) => plan.body.includes(f.checkoutUrl))).toHaveLength(1);
      expect(media.product).toHaveBeenCalledTimes(scenario === "missing-image-evidence" ? 0 : 1);
      if (hasProducts) {
        expect(media.prepareProduct).toHaveBeenCalledOnce();
        expect(media.fetches).toContain(productSource(0));
        if (scenario === "multiple-products")
          expect(media.fetches).toContain(productSource(1));
        const part = parts.find(({ role }) => role === "PRODUCT");
        if (part?.plan.kind !== "IMAGE") throw new Error("Missing product row");
        const { image, body } = part.plan;
        expect(body).toBe("");
        expect(image).toMatchObject({ shopId: f.shop.id, ...selected.pairs[0] });
        expect(image.publicUrl).toBe(`${publicOrigin}/${image.objectKey}`);
        const bytes = media.objects.get(image.objectKey)?.bytes;
        if (!bytes) throw new Error("Image was not persisted by media writer");
        expect(await sharp(bytes).metadata()).toMatchObject({ width: 1125, height: 600 });
      } else {
        expect(media.prepareProduct).not.toHaveBeenCalled();
      }
      if (composite) {
        expect(composed.compositeReceipt?.product).toBeNull();
        expect(parts[0]!.plan).toMatchObject({
          kind: "COMPOSITE_IMAGE",
          image: { provenance: { headerText: common.boundaries.header, product: null } },
        });
      } else {
        expect(composed.compositeReceipt).toBeUndefined();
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
          ...(hasProducts ? { productPairs: selected.pairs } : {}),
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
                image: { link: plan.image.publicUrl },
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
          ? ["READ", ...parts.slice(1).map(() => "CANCELLED")]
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
