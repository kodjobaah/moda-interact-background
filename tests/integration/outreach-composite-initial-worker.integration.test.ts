import "dotenv/config";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import { createRecoveryOutreachFollowUpJobId } from "../../src/domain/recovery-outreach-follow-up.js";
import { writeLocalStop } from "../../src/services/whatsapp-contact-opt-out/stop-writer.js";
import { templateSendFields } from "../../src/services/recovery-template-integration/prepared-template-send.js";
import {
  platforms,
  recipient,
  brandName,
  basketSummary,
} from "./fixtures/outreach-composite/checkout.js";
import {
  expectCredits,
  type LifecycleCheckout,
} from "./fixtures/outreach-lifecycle/authority.js";
import { requireDisposableWorkerUrls } from "./fixtures/outreach-worker/harness.js";
import {
  createInitialWorkerHarness,
  type InitialWorkerHarness,
} from "./fixtures/outreach-initial-worker/harness.js";
import { installInitialWorkerPorts } from "./fixtures/outreach-initial-worker/ports.js";

const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;
const mediaScenarios = [
  { name: "composite without logo", fault: "none", logo: false },
  { name: "composite with logo", fault: "none", logo: true },
  { name: "approved text fallback", fault: "missing-product", logo: false },
] as const;

integration("Composite initial outreach worker lifecycle", () => {
  let db: PrismaClient;
  let h: InitialWorkerHarness;
  beforeAll(async () => {
    const { databaseUrl } = requireDisposableWorkerUrls();
    db = new PrismaClient({ datasourceUrl: databaseUrl });
    h = await createInitialWorkerHarness(db);
  }, 60_000);
  afterAll(async () => {
    try {
      await h?.close();
    } finally {
      try {
        await db?.$disconnect();
      } finally {
        await connectionRedis.quit();
      }
    }
  }, 60_000);

  const attempt = (f: LifecycleCheckout) =>
    db.recoveryOutreachAttempt.findUniqueOrThrow({
      where: { id: f.attempt.id },
    });
  async function expectOneSlot(f: LifecycleCheckout) {
    expect(
      await db.recoveryOutreachAttempt.findMany({
        where: { checkoutRecoveryId: f.recovery.id },
        select: { id: true, sequence: true, trigger: true },
      }),
    ).toEqual([{ id: f.attempt.id, sequence: 1, trigger: "INITIAL" }]);
  }
  async function withWorker(
    ports: ReturnType<typeof installInitialWorkerPorts>,
    run: () => Promise<void>,
  ) {
    let worker: ReturnType<typeof h.startWorker> | undefined;
    try {
      worker = h.startWorker();
      await worker.waitUntilReady();
      await run();
    } finally {
      try {
        await worker?.close();
      } finally {
        ports.restore();
      }
    }
  }

  it.each(
    platforms.flatMap((platform) =>
      mediaScenarios.map((media) => ({ platform, ...media })),
    ),
  )(
    "$platform sends initial outreach exactly once with $name",
    async ({ platform, fault, logo }) => {
      const f = await h.seedDetected(platform);
      const before = h.provider.requests.length;
      const ports = installInitialWorkerPorts({ db, h, f, fault, logo });
      await withWorker(ports, async () => {
        await expectCredits(db, f.shop.id, 0, 0);
        await h.dispatch(f);
        expect(ports.preparations).toHaveLength(1);
        expect(ports.assessments).toHaveLength(1);
        const dispatch =
          platform === "SHOPIFY" ? ports.materialize : ports.wooDispatch;
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(await dispatch.mock.results[0]?.value).toMatchObject(
          platform === "SHOPIFY"
            ? { outcome: "recovery-reentered", recoveryId: f.recovery.id }
            : { kind: "sent", attemptId: f.attempt.id },
        );
        expect(ports.catalogueReads.mock.calls.length).toBeGreaterThan(0);
        expect(ports.lookup).toHaveBeenCalledTimes(
          platform === "SHOPIFY" ? 1 : 0,
        );
        const prepared = ports.preparations[0]!;
        const fields = templateSendFields(prepared, { kind: "NO_OFFER" });
        expect(fields.bodyParameters).toEqual([
          brandName,
          basketSummary,
          f.website,
          f.checkoutUrl,
        ]);
        if (fault === "none")
          expect(fields.imageHeader?.link).toBe(
            prepared.outreachComposite!.image.publicUrl,
          );
        else expect(fields.imageHeader).toBeUndefined();
        const received = await h.provider.whatsapp.waitForMessageCount(
          before + 1,
        );
        expect(h.provider.requests).toHaveLength(before + 1);
        expect(received[before]?.body).toMatchObject({
          type: "template",
          to: recipient,
          template: {
            name: prepared.providerTemplateName,
            language: { code: prepared.providerLanguageCode },
            components: prepared.template.components,
          },
        });
        const initial = await attempt(f);
        expect(initial).toMatchObject({
          status: "WAITING_FOR_RESPONSE",
          outboundMessageId: ports.assessments[0],
        });
        const message = await db.conversationMessage.findUniqueOrThrow({
          where: { id: ports.assessments[0]! },
        });
        expect(message).toMatchObject({
          conversationId: f.conversation.id,
          direction: "OUTBOUND",
          senderType: "AUTOMATION",
          status: "SENT",
          dispatchProviderAccountId: h.accountId,
          dispatchProviderPhoneNumberId: h.poolPhone,
        });
        expect(message.providerMessageId).not.toBeNull();
        expect(message.providerDispatchAdmittedAt).not.toBeNull();
        if (!message.sentAt || !initial.followUpDueAt)
          throw new Error(
            "Worker did not finalize and schedule the initial outreach",
          );
        expect(initial.sentAt).toEqual(message.sentAt);
        expect(initial.followUpDueAt.getTime()).toBe(
          message.sentAt.getTime() + 60 * 60_000,
        );
        const followUpId = createRecoveryOutreachFollowUpJobId(
          { checkoutRecoveryId: f.recovery.id, sequence: 2 },
          initial.followUpDueAt,
        );
        const followUp = await h.followUps.getJob(followUpId);
        if (!followUp) throw new Error("Worker did not schedule sequence two");
        expect(followUp.data).toEqual({
          checkoutRecoveryId: f.recovery.id,
          sequence: 2,
        });
        expect(await followUp.getState()).toBe("delayed");
        expect(
          await db.checkoutRecovery.findUniqueOrThrow({
            where: { id: f.recovery.id },
          }),
        ).toMatchObject({
          status: "MESSAGE_SENT",
          messageSentAt: message.sentAt,
        });
        expect(
          await db.conversationModerationAssessment.count({
            where: { conversationMessageId: message.id, decision: "ALLOW" },
          }),
        ).toBe(1);
        await expectCredits(db, f.shop.id, 0, 1);
        // Real replay of the original checkout generation. No new media, billing,
        // moderation, provider request or proactive slot may be created.
        await h.dispatch(f);
        expect(ports.preparations).toHaveLength(1);
        expect(ports.assessments).toHaveLength(1);
        expect(h.provider.requests).toHaveLength(before + 1);
        expect(
          await db.conversationMessage.count({
            where: { conversationId: f.conversation.id, direction: "OUTBOUND" },
          }),
        ).toBe(1);
        expect(
          await db.usageReservation.count({ where: { shopId: f.shop.id } }),
        ).toBe(1);
        expect(
          await db.usageEvent.count({
            where: { shopId: f.shop.id, metric: "OUTBOUND_AUTOMATED_MESSAGE" },
          }),
        ).toBe(1);
        expect((await attempt(f)).followUpDueAt).toEqual(initial.followUpDueAt);
        expect(await (await h.followUps.getJob(followUpId))?.getState()).toBe(
          "delayed",
        );
        await expectOneSlot(f);
        await expectCredits(db, f.shop.id, 0, 1);
      });
    },
    120_000,
  );

  it.each(platforms)(
    "%s refuses initial dispatch without stored consent before reserving credit",
    async (platform) => {
      const f = await h.seedDetected(platform, false);
      const before = h.provider.requests.length;
      const ports = installInitialWorkerPorts({
        db,
        h,
        f,
        fault: "none",
        logo: false,
      });
      await withWorker(ports, async () => {
        await h.dispatch(f);
        const dispatch =
          platform === "SHOPIFY" ? ports.materialize : ports.wooDispatch;
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(await dispatch.mock.results[0]?.value).toMatchObject(
          platform === "SHOPIFY"
            ? { outcome: "deferred-no-recipient" }
            : { kind: "suppressed", reason: "current-recipient-missing" },
        );
        expect(ports.preparations).toHaveLength(0);
        expect(ports.assessments).toHaveLength(0);
        expect(ports.catalogueReads).not.toHaveBeenCalled();
        expect(h.provider.requests).toHaveLength(before);
        expect(await attempt(f)).toMatchObject({
          sentAt: null,
          outboundMessageId: null,
          followUpDueAt: null,
        });
        expect(
          await db.conversationMessage.count({
            where: { conversationId: f.conversation.id, direction: "OUTBOUND" },
          }),
        ).toBe(0);
        expect(
          await db.usageReservation.count({ where: { shopId: f.shop.id } }),
        ).toBe(0);
        await expectOneSlot(f);
        await expectCredits(db, f.shop.id, 0, 0);
      });
    },
    90_000,
  );

  // Product drift is recoverable and covered by the indexed deferral and
  // funding-continuity cases in initial-outreach-preparation-continuity.
  it.each(platforms)(
    "%s automatically releases initial funding after late STOP",
    async (platform) => {
      const f = await h.seedDetected(platform);
      const before = h.provider.requests.length;
      const ports = installInitialWorkerPorts({
        db,
        h,
        f,
        fault: "none",
        logo: false,
        afterAllowedModeration: async () => {
          await writeLocalStop(db, {
            shopId: f.shop.id,
            canonical: recipient,
            eventId: randomUUID(),
            at: new Date(),
          });
        },
      });
      await withWorker(ports, async () => {
        await h.dispatch(f);
        expect(ports.preparations).toHaveLength(1);
        expect(ports.assessments).toHaveLength(1);
        expect(h.provider.requests).toHaveLength(before);
        const message = await db.conversationMessage.findUniqueOrThrow({
          where: { id: ports.assessments[0]! },
        });
        expect(message).toMatchObject({
          conversationId: f.conversation.id,
          status: "FAILED",
          providerMessageId: null,
          providerDispatchKey: null,
          providerDispatchAdmittedAt: null,
          sentAt: null,
          deliveredAt: null,
        });
        expect(
          await db.conversationModerationAssessment.count({
            where: { conversationMessageId: message.id, decision: "ALLOW" },
          }),
        ).toBe(1);
        const sender = platform === "SHOPIFY" ? ports.resume : ports.wooSend;
        expect(sender).toHaveBeenCalledTimes(1);
        expect(await sender.mock.results[0]?.value).toMatchObject({
          kind: "suppressed",
          reason: "conversation-invalid",
        });
        // Shopify's outer initiation records the concrete reason; Woo retains
        // the generic pre-provider refusal marker. The permit outcome above
        // and exact failed-message lineage establish where the send stopped.
        const failed = await attempt(f);
        expect(failed).toMatchObject({
          status: "FAILED",
          outboundMessageId: message.id,
          sentAt: null,
          followUpDueAt: null,
        });
        expect(failed.closedAt).not.toBeNull();
        expect(
          await db.usageEvent.count({
            where: { idempotencyKey: `recovery-outreach:${f.attempt.id}` },
          }),
        ).toBe(0);
        expect(
          await db.usageReservation.count({
            where: { shopId: f.shop.id, status: "RELEASED" },
          }),
        ).toBe(1);
        await expectOneSlot(f);
        await expectCredits(db, f.shop.id, 0, 0);
      });
    },
    120_000,
  );
});
