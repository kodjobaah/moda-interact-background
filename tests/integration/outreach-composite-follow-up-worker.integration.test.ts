import "dotenv/config";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import { writeLocalStop } from "../../src/services/whatsapp-contact-opt-out/stop-writer.js";
import { templateSendFields } from "../../src/services/recovery-template-integration/prepared-template-send.js";
import {
  platforms,
  recipient,
  brandName,
  basketSummary,
} from "./fixtures/outreach-composite/checkout.js";
import { expectCredits } from "./fixtures/outreach-lifecycle/authority.js";
import {
  createFollowUpWorkerHarness,
  requireDisposableWorkerUrls,
  type FollowUpWorkerHarness,
} from "./fixtures/outreach-worker/harness.js";
import { installFollowUpWorkerPorts } from "./fixtures/outreach-worker/ports.js";

const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;

integration("Composite scheduled follow-up worker lifecycle", () => {
  let db: PrismaClient;
  let h: FollowUpWorkerHarness;
  beforeAll(async () => {
    const urls = requireDisposableWorkerUrls();
    db = new PrismaClient({ datasourceUrl: urls.databaseUrl });
    h = await createFollowUpWorkerHarness(db, urls.redisUrl);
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

  it.each(
    platforms.flatMap((platform) =>
      (["none", "missing-product"] as const).map((fault) => ({
        platform,
        fault,
      })),
    ),
  )(
    "$platform scheduled worker sends once and settles funding with $fault media",
    async ({ platform, fault }) => {
      const { f, initial, job, before } = await h.establishInitial(platform);
      const ports = installFollowUpWorkerPorts({ db, h, f, fault });
      let worker: ReturnType<typeof h.startWorker> | undefined;
      try {
        worker = h.startWorker();
        await worker.waitUntilReady();
        // A queue job arriving before the durable due time must not claim a slot.
        const early = await h.enqueueReplay(job.data);
        expect(await early.waitUntilFinished(h.events, 30_000)).toMatchObject({
          kind: "suppressed",
          reason: "not-due",
        });
        expect(ports.preparations).toHaveLength(0);
        expect(
          await db.recoveryOutreachAttempt.count({
            where: { checkoutRecoveryId: f.recovery.id, sequence: 2 },
          }),
        ).toBe(0);
        await expectCredits(db, f.shop.id, 0, 1);
        expect(h.provider.requests).toHaveLength(before);
        // Accelerate only the disposable fixture's follow-up deadline; retain
        // confirmed provider timestamps and run the ORIGINAL scheduled job.
        await db.recoveryOutreachAttempt.update({
          where: { id: initial.id },
          data: { followUpDueAt: new Date() },
        });
        await job.promote();
        const result = await job.waitUntilFinished(h.events, 45_000);
        expect(ports.preparations).toHaveLength(1);
        const { prepared, attemptId } = ports.preparations[0]!;
        expect(result).toMatchObject({ kind: "sent", attemptId });
        expect(ports.assessments).toHaveLength(1);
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
        expect(received[before]?.body).toMatchObject({
          type: "template",
          to: recipient,
          template: {
            name: prepared.providerTemplateName,
            language: { code: prepared.providerLanguageCode },
            components: prepared.template.components,
          },
        });
        const attempts = await db.recoveryOutreachAttempt.findMany({
          where: { checkoutRecoveryId: f.recovery.id },
          orderBy: { sequence: "asc" },
        });
        expect(
          attempts.map((a) => ({
            id: a.id,
            sequence: a.sequence,
            status: a.status,
          })),
        ).toEqual([
          { id: initial.id, sequence: 1, status: "NO_RESPONSE" },
          { id: attemptId, sequence: 2, status: "WAITING_FOR_RESPONSE" },
        ]);
        expect(attempts[1]!.outboundMessageId).toBe(ports.assessments[0]);
        const message = await db.conversationMessage.findUniqueOrThrow({
          where: { id: ports.assessments[0]! },
        });
        expect(message).toMatchObject({
          conversationId: f.conversation.id,
          senderType: "AUTOMATION",
          status: "SENT",
          dispatchProviderPhoneNumberId: h.poolPhone,
        });
        expect(message.providerMessageId).not.toBeNull();
        expect(message.providerDispatchAdmittedAt).not.toBeNull();
        await expectCredits(db, f.shop.id, 0, 2);
        const replays = await Promise.all([
          h.enqueueReplay(job.data),
          h.enqueueReplay(job.data),
        ]);
        for (const replay of replays)
          expect(
            await replay.waitUntilFinished(h.events, 30_000),
          ).toMatchObject({ kind: "suppressed", reason: "already-sent" });
        expect(ports.preparations).toHaveLength(1);
        expect(h.provider.requests).toHaveLength(before + 1);
        expect(
          await db.recoveryOutreachAttempt.count({
            where: { checkoutRecoveryId: f.recovery.id },
          }),
        ).toBe(2);
        await expectCredits(db, f.shop.id, 0, 2);
      } finally {
        try {
          await worker?.close();
        } finally {
          ports.restore();
        }
      }
    },
    90_000,
  );

  it.each(
    platforms.flatMap((platform) =>
      (["changed-product", "stop"] as const).map((refusal) => ({
        platform,
        refusal,
      })),
    ),
  )(
    "$platform scheduled worker releases unspent funding after late $refusal",
    async ({ platform, refusal }) => {
      const { f, initial, job, before } = await h.establishInitial(platform);
      const ports = installFollowUpWorkerPorts({
        db,
        h,
        f,
        fault: "none",
        afterAllowedModeration: async () => {
          // Both preparation and credit reservation have completed. Change the
          // actual authority before the worker requests its provider permit.
          if (refusal === "stop")
            await writeLocalStop(db, {
              shopId: f.shop.id,
              canonical: recipient,
              eventId: randomUUID(),
              at: new Date(),
            });
          else
            await db.checkoutRecovery.update({
              where: { id: f.recovery.id },
              data: {
                lineItems: [
                  { ...f.lineItems[0], variantId: "changed-variant" },
                ],
              },
            });
        },
      });
      let worker: ReturnType<typeof h.startWorker> | undefined;
      try {
        worker = h.startWorker();
        await worker.waitUntilReady();
        await db.recoveryOutreachAttempt.update({
          where: { id: initial.id },
          data: { followUpDueAt: new Date() },
        });
        await job.promote();
        expect(await job.waitUntilFinished(h.events, 45_000)).toMatchObject({
          kind: "suppressed",
          reason:
            refusal === "stop"
              ? "conversation-invalid"
              : "TEMPLATE_REGISTRATION_UNAVAILABLE",
        });
        expect(ports.preparations).toHaveLength(1);
        expect(ports.assessments).toHaveLength(1);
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
        expect(
          await db.usageEvent.count({
            where: {
              idempotencyKey: `recovery-outreach:${ports.preparations[0]!.attemptId}`,
            },
          }),
        ).toBe(0);
        // No manual compensation call in the test: the real worker owns it.
        await expectCredits(db, f.shop.id, 0, 1);
        expect(
          await db.usageReservation.count({
            where: { shopId: f.shop.id, status: "RELEASED" },
          }),
        ).toBe(1);
        expect(h.provider.requests).toHaveLength(before);
        expect(
          await db.conversationMessage.count({
            where: {
              conversationId: f.conversation.id,
              direction: "OUTBOUND",
              providerMessageId: { not: null },
            },
          }),
        ).toBe(1);
        expect(
          await db.recoveryOutreachAttempt.count({
            where: { checkoutRecoveryId: f.recovery.id },
          }),
        ).toBe(2);
        const second = await db.recoveryOutreachAttempt.findUniqueOrThrow({
          where: { id: ports.preparations[0]!.attemptId },
        });
        expect(second).toMatchObject({ sequence: 2, sentAt: null });
      } finally {
        try {
          await worker?.close();
        } finally {
          ports.restore();
        }
      }
    },
    90_000,
  );
});
