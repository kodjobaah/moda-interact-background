import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { listDueInitialRetryIntents } from "../../src/services/recovery-delivery-retry/claim.js";
import { RecoveryRetryReviewReconsiderationService } from "../../src/services/recovery-delivery-retry/review-reconsideration.js";
import { failure, policy } from "./fixtures/recovery-retry-claim.fixture.js";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;
const log = createLogger({
  serviceName: "recovery-retry-repair-test",
  environment: "test",
});

suite("Recovery retry durable repair and review resolution", () => {
  it.each(["free", "purchased"] as const)(
    "releases only an exact audited repair for %s without funding or sending",
    async (source) => {
      const f = await createInitialOutreachCreditFixture({
        source,
        sentAgeMs: 60 * 60_000,
      });
      try {
        const s = await failure(f, "190");
        expect(s.intent).toMatchObject({
          policy: "REPAIR_REQUIRED",
          notBeforeAt: null,
        });
        expect(await s.claim.inspect(s.intent.id)).toMatchObject({
          kind: "held",
        });
        const now = new Date();
        const scan = () =>
          listDueInitialRetryIntents(f.db, {
            now: new Date(),
            limit: 250,
            after: { notBeforeAt: new Date(now.getTime() - 1), id: "0" },
          });
        // Corrupt/legacy due hint without evidence is not actionable.
        await f.db.recoveryOutreachRetryIntent.update({
          where: { id: s.intent.id },
          data: { notBeforeAt: now },
        });
        expect((await scan()).some((row) => row.id === s.intent.id)).toBe(
          false,
        );
        expect(await s.claim.inspect(s.intent.id)).toMatchObject({
          kind: "held",
        });
        const actor = await f.db.platformAdmin.create({
          data: { email: `${randomUUID()}@example.test` },
        });
        await f.db.recoveryOutreachRetryRepairResolution.create({
          data: {
            intentId: s.intent.id,
            providerFailureCode: "132001",
            actorPlatformAdminId: actor.id,
            evidenceReference: "incident-test",
            reason: "Verified repair",
            resolvedAt: now,
          },
        });
        expect(await s.claim.inspect(s.intent.id)).toMatchObject({
          kind: "held",
        });
        // Test fixture correction only: the real Admin writer never updates a resolution.
        await f.db.recoveryOutreachRetryRepairResolution.update({
          where: { intentId: s.intent.id },
          data: { providerFailureCode: "190" },
        });
        expect((await scan()).some((row) => row.id === s.intent.id)).toBe(true);
        expect(await s.claim.inspect(s.intent.id)).toMatchObject({
          kind: "ready",
        });
        expect(await s.claim.claim(s.intent.id, policy)).toMatchObject({
          kind: "claimed",
        });
        expect(
          await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
        ).toBe(1);
        expect(
          await f.db.conversationMessage.count({
            where: { conversationId: s.conversation.id },
          }),
        ).toBe(1);
      } finally {
        await f.close();
      }
    },
    60_000,
  );

  it.each([
    ["131016", "AFTER_COOLDOWN"],
    ["190", "REPAIR_REQUIRED"],
    ["131049", "PROVIDER_POLICY_HOLD"],
    ["131050", "DO_NOT_RETRY"],
    ["999999", "REVIEW_REQUIRED"],
  ] as const)(
    "reconsiders a review for %s under current configuration as %s",
    async (code, expected) => {
      const f = await createInitialOutreachCreditFixture({
        sentAgeMs: 60 * 60_000,
      });
      try {
        const s = await failure(f, code);
        // Simulate persisted review from a missing/invalid prior runtime configuration.
        await f.db.recoveryOutreachRetryIntent.update({
          where: { id: s.intent.id },
          data: { policy: "REVIEW_REQUIRED", notBeforeAt: null },
        });
        const service = new RecoveryRetryReviewReconsiderationService(
          f.db,
          log,
        );
        expect(await service.reconsider(s.intent.id)).toBe(
          expected === "REVIEW_REQUIRED" ? null : expected,
        );
        const actual = await f.db.recoveryOutreachRetryIntent.findUniqueOrThrow(
          { where: { id: s.intent.id } },
        );
        expect(actual).toMatchObject({
          policy: expected,
          providerFailureCode: code,
        });
        if (expected === "PROVIDER_POLICY_HOLD") {
          const m = await f.db.conversationMessage.findUniqueOrThrow({
            where: { id: s.intent.failedMessageId },
          });
          const settings = await f.db.backgroundRuntimeConfig.findUniqueOrThrow(
            { where: { id: "default" } },
          );
          expect(actual.notBeforeAt).toEqual(
            new Date(
              m.failedAt!.getTime() +
                settings.recoveryDeliveryMarketingRetryDelayMinutes * 60_000,
            ),
          );
        }
        expect(await service.reconsider(s.intent.id)).toBeNull();
        expect(
          await f.db.recoveryOutreachAttempt.count({
            where: { checkoutRecoveryId: f.recoveryId },
          }),
        ).toBe(1);
        expect(
          await f.db.usageReservation.count({ where: { shopId: f.shopId } }),
        ).toBe(1);
      } finally {
        await f.close();
      }
    },
    60_000,
  );
});
