import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { RecoveryRetryAutomaticRepairService } from "../../src/services/recovery-delivery-retry/automatic-repair-reconsideration.js";
import { failure } from "./fixtures/recovery-retry-claim.fixture.js";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;
const log = createLogger({
  serviceName: "retry-shared-repair-test",
  environment: "test",
});
const envelope = {
  kind: "sealed",
  schemaVersion: 1,
  algorithm: "AES-256-GCM",
  wrappingKeyId: "test-only",
  nonce: "AA==",
  ciphertext: "AA==",
  authTag: "AA==",
};

suite("Shared repair evidence", () => {
  it.each(["free", "purchased"] as const)(
    "releases only exact sender credential evidence and invalidates it after configuration change (%s)",
    async (source) => {
      const f = await createInitialOutreachCreditFixture({
        source,
        sentAgeMs: 60 * 60_000,
      });
      const other = await createInitialOutreachCreditFixture({
        withCredit: false,
      });
      const environment = "test";
      const key = { environment, key: "messaging.sender" };
      const previous = await f.db.platformConfiguration.findUnique({
        where: { environment_key: key },
      });
      try {
        const s = await failure(f, "190");
        const failed = await f.db.conversationMessage.findUniqueOrThrow({
          where: { id: f.messageId },
        });
        const changedAt = new Date(failed.failedAt!.getTime() + 60_000);
        const cfg = await f.db.platformConfiguration.upsert({
          where: { environment_key: key },
          create: { ...key, value: envelope, version: 1, updatedAt: changedAt },
          update: {
            value: envelope,
            version: { increment: 1 },
            updatedAt: changedAt,
          },
        });
        const sender = {
          id: cfg.id,
          version: cfg.version,
          providerAccountId: failed.dispatchProviderAccountId!,
        };
        const service = new RecoveryRetryAutomaticRepairService(
          f.db,
          log,
          environment,
          async () => sender,
        );
        expect(await service.reconsider(s.intent.id, sender)).toBeNull();
        expect(await s.claim.inspect(s.intent.id)).toMatchObject({
          kind: "held",
        });
        const otherConversation = await f.db.conversation.findUniqueOrThrow({
          where: { checkoutRecoveryId: other.recoveryId },
        });
        const permitAt = new Date(changedAt.getTime() + 60_000);
        const sentAt = new Date(permitAt.getTime() + 1000);
        const positiveAt = new Date(sentAt.getTime() + 1000);
        const createPositiveDelivery = async (senderPhone: string) => {
          const message = await f.db.conversationMessage.create({
            data: {
              conversationId: otherConversation.id,
              content: "Fixture confirmed delivery",
              direction: "OUTBOUND",
              senderType: "AUTOMATION",
              status: "DELIVERED",
              providerMessageId: `wamid-repair-${randomUUID()}`,
              dispatchProviderAccountId: failed.dispatchProviderAccountId,
              dispatchProviderPhoneNumberId: senderPhone,
              providerDispatchKey: `fixture-auto-repair-${randomUUID()}`,
              providerDispatchControlRevision:
                otherConversation.controlRevision,
              providerDispatchAdmittedAt: permitAt,
              sentAt,
              deliveredAt: positiveAt,
            },
          });
          return f.db.conversationDeliveryStatusReceipt.create({
            data: {
              providerAccountId: failed.dispatchProviderAccountId!,
              providerPhoneNumberId: senderPhone,
              providerMessageId: message.providerMessageId!,
              status: "DELIVERED",
              providerTimestamp: positiveAt,
              receivedAt: positiveAt,
            },
          });
        };
        await createPositiveDelivery("15551234567890");
        expect(await service.reconsider(s.intent.id, sender)).toBeNull();
        const receipt = await createPositiveDelivery(
          failed.dispatchProviderPhoneNumberId!,
        );
        const evidence = await service.reconsider(s.intent.id, sender);
        expect(evidence).toMatchObject({
          providerFailureCode: "190",
          configurationId: cfg.id,
          configurationVersion: cfg.version,
          evidenceReceiptId: receipt.id,
        });
        expect(await service.reconsider(s.intent.id, sender)).toBeNull();
        expect(
          await f.db.recoveryOutreachRetryAutomaticRepairEvidence.count({
            where: { intentId: s.intent.id },
          }),
        ).toBe(1);
        expect(await s.claim.inspect(s.intent.id)).toMatchObject({
          kind: "ready",
        });
        expect(
          await f.db.recoveryOutreachAttempt.count({
            where: { checkoutRecoveryId: f.recoveryId },
          }),
        ).toBe(1);
        expect(
          await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
        ).toBe(1);
        await f.db.platformConfiguration.update({
          where: { id: cfg.id },
          data: { version: { increment: 1 } },
        });
        expect(await s.claim.inspect(s.intent.id)).toMatchObject({
          kind: "held",
        });
      } finally {
        if (previous)
          await f.db.platformConfiguration.update({
            where: { id: previous.id },
            data: {
              value: previous.value as never,
              version: previous.version,
              updatedAt: previous.updatedAt,
            },
          });
        else await f.db.platformConfiguration.deleteMany({ where: key });
        await other.close();
        await f.close();
      }
    },
    120_000,
  );
  it("admits explicitly reviewed unknown temporary code but not a terminal disposition", async () => {
    const f = await createInitialOutreachCreditFixture({
      sentAgeMs: 60 * 60_000,
    });
    try {
      const s = await failure(f, "999999");
      const actor = await f.db.platformAdmin.create({
        data: { email: `${randomUUID()}@example.test` },
      });
      expect(await s.claim.inspect(s.intent.id)).toMatchObject({
        kind: "held",
      });
      const now = new Date();
      await f.db.$transaction(async (tx) => {
        await tx.recoveryOutreachRetryIntent.update({
          where: { id: s.intent.id },
          data: { notBeforeAt: now },
        });
        await tx.recoveryOutreachRetryRepairResolution.create({
          data: {
            intentId: s.intent.id,
            providerFailureCode: "999999",
            actorPlatformAdminId: actor.id,
            evidenceReference: "provider-case",
            reason: "Verified temporary",
            disposition: "REVIEW_TEMPORARY",
            resolvedAt: now,
          },
        });
      });
      expect(await s.claim.inspect(s.intent.id)).toMatchObject({
        kind: "ready",
      });
      await f.db.recoveryOutreachRetryRepairResolution.update({
        where: { intentId: s.intent.id },
        data: { disposition: "REVIEW_TERMINAL" },
      });
      expect(await s.claim.inspect(s.intent.id)).toMatchObject({
        kind: "held",
      });
      expect(
        await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
      ).toBe(1);
    } finally {
      await f.close();
    }
  }, 120_000);
});
