import { randomInt, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";
import { failure, policy } from "./fixtures/recovery-retry-claim.fixture.js";
import { prepareCompensatedFollowUp } from "./fixtures/follow-up-retry.fixture.js";
import {
  readRecipientRetryWindow,
  lockRecipientRetryWindow,
} from "../../src/services/recovery-delivery-retry/recipient-window.js";
import { expectedInitialRetryDispatchKey } from "../../src/services/recovery-delivery-retry/provider-dispatch-key.js";
import { retryOutreachAttemptId } from "../../src/domain/recovery-outreach-identity.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;
const uniqueRecipient = () => `447${randomInt(100_000_000, 1_000_000_000)}`;
const sender = (recipient: string) => ({
  recipient,
  phone: BigInt(`0x${randomUUID().replace(/-/g, "")}`).toString(),
  account: "918273645546372819",
});
const options = { isolationLevel: "ReadCommitted" as const, timeout: 60_000 };

suite("Recipient-wide delivery retry admission", () => {
  it("holds a follow-up at another merchant for an initial 131049 failure without a retry intent", async () => {
    const recipient = uniqueRecipient();
    const a = await createInitialOutreachCreditFixture({
      source: "free",
      recipient,
      sentAgeMs: 60 * 60_000,
    });
    try {
      const b = await prepareCompensatedFollowUp("purchased", recipient);
      try {
        expect(a.shopId).not.toBe(b.f.shopId);
        expect(a.provider).toBe("SHOPIFY");
        expect(b.f.provider).toBe("WOOCOMMERCE");
        const now = new Date();
        await a.db.conversationMessage.update({
          where: { id: a.messageId },
          data: {
            status: "FAILED",
            providerFailureCode: "131049",
            failedAt: now,
          },
        });
        expect(
          await a.db.recoveryOutreachRetryIntent.findUnique({
            where: { failedAttemptId: a.attemptId },
          }),
        ).toBeNull();
        const config = await a.db.backgroundRuntimeConfig.findUniqueOrThrow({
          where: { id: "default" },
        });
        const due = new Date(
          now.getTime() +
            config.recoveryDeliveryMarketingRetryDelayMinutes * 60_000,
        );
        const scope = {
          intentId: b.intent.id,
          recipient: `+${recipient}`,
          now,
        };
        expect(await readRecipientRetryWindow(b.f.db, scope)).toEqual({
          kind: "held",
          reason: "recipient-retry-cooldown",
          notBeforeAt: due,
        });
        expect(
          await readRecipientRetryWindow(b.f.db, { ...scope, now: due }),
        ).toEqual({ kind: "ready" });
        // A newly abandoned basket must not bypass an earlier failure merely
        // because its outreach has no retry-intent ID yet.
        expect(
          await readRecipientRetryWindow(b.f.db, { ...scope, intentId: null }),
        ).toEqual({
          kind: "held",
          reason: "recipient-retry-cooldown",
          notBeforeAt: due,
        });
        expect(
          await readRecipientRetryWindow(b.f.db, {
            ...scope,
            intentId: null,
            now: due,
          }),
        ).toEqual({ kind: "ready" });
        expect(
          await readRecipientRetryWindow(b.f.db, {
            ...scope,
            recipient: uniqueRecipient(),
          }),
        ).toMatchObject({
          kind: "held",
          reason: "recipient-retry-evidence-unavailable",
        });
      } finally {
        await b.f.close();
      }
    } finally {
      await a.close();
    }
  }, 300_000);

  it("serializes different merchant/sender permits; rollback leaves no hold, committed unknown outcome does", async () => {
    const recipient = uniqueRecipient();
    const a = await createInitialOutreachCreditFixture({
      source: "free",
      recipient,
      sentAgeMs: 48 * 60 * 60_000,
    });
    try {
      const b = await createInitialOutreachCreditFixture({
        source: "purchased",
        recipient,
        sentAgeMs: 48 * 60 * 60_000,
      });
      try {
        const first = await failure(a, "131049", sender(recipient));
        const second = await failure(b, "131049", sender(recipient));
        const now = new Date(
          Math.max(
            first.intent.notBeforeAt!.getTime(),
            second.intent.notBeforeAt!.getTime(),
          ) + 1_000,
        );
        const scopeA = { intentId: first.intent.id, recipient, now };
        const scopeB = {
          intentId: second.intent.id,
          recipient: `+${recipient}`,
          now,
        };
        const config = await a.db.backgroundRuntimeConfig.findUniqueOrThrow({
          where: { id: "default" },
        });
        const due = new Date(
          now.getTime() +
            config.recoveryDeliveryMarketingRetryDelayMinutes * 60_000,
        );
        // Both independent Prisma clients see the cooldown as elapsed.
        expect(await readRecipientRetryWindow(a.db, scopeA)).toEqual({
          kind: "ready",
        });
        expect(await readRecipientRetryWindow(b.db, scopeB)).toEqual({
          kind: "ready",
        });
        expect(await first.claim.claim(first.intent.id, policy)).toMatchObject({
          kind: "claimed",
        });
        const attemptId = retryOutreachAttemptId(first.intent.id);
        const original = await a.db.conversationMessage.findUniqueOrThrow({
          where: { id: a.messageId },
        });
        const other = await b.db.conversationMessage.findUniqueOrThrow({
          where: { id: b.messageId },
        });
        expect(original.dispatchProviderPhoneNumberId).not.toBe(
          other.dispatchProviderPhoneNumberId,
        );
        const message = await a.db.conversationMessage.create({
          data: {
            conversationId: first.conversation.id,
            direction: "OUTBOUND",
            senderType: "AUTOMATION",
            status: "PENDING",
            content: "Prepared retry",
          },
        });
        await a.db.usageEvent.create({
          data: {
            shopId: a.shopId,
            provider: a.provider,
            metric: "OUTBOUND_AUTOMATED_MESSAGE",
            quantity: 1,
            idempotencyKey: `recovery-outreach:${attemptId}`,
            sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
            sourceId: message.id,
          },
        });
        const stamp = {
          providerDispatchKey: expectedInitialRetryDispatchKey(
            a.provider,
            a.shopId,
            attemptId,
          ),
          providerDispatchAdmittedAt: now,
          providerDispatchControlRevision: 0,
          dispatchProviderAccountId: original.dispatchProviderAccountId,
          dispatchProviderPhoneNumberId: original.dispatchProviderPhoneNumberId,
        };
        await expect(
          a.db.$transaction(async (tx) => {
            expect(await lockRecipientRetryWindow(tx, scopeA)).toEqual({
              kind: "ready",
            });
            expect(
              await b.db.$transaction(
                (otherTx) => lockRecipientRetryWindow(otherTx, scopeB),
                options,
              ),
            ).toEqual({ kind: "held", reason: "recipient-retry-busy" });
            await tx.conversationMessage.update({
              where: { id: message.id },
              data: stamp,
            });
            throw new Error("recipient test rollback");
          }, options),
        ).rejects.toThrow("recipient test rollback");
        expect(
          await b.db.$transaction(
            (tx) => lockRecipientRetryWindow(tx, scopeB),
            options,
          ),
        ).toEqual({ kind: "ready" });
        await a.db.$transaction(async (tx) => {
          expect(await lockRecipientRetryWindow(tx, scopeA)).toEqual({
            kind: "ready",
          });
          await tx.conversationMessage.update({
            where: { id: message.id },
            data: stamp,
          });
        }, options);
        expect(
          await a.db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: attemptId },
          }),
        ).toMatchObject({ outboundMessageId: null });
        expect(
          await a.db.conversationMessage.findUniqueOrThrow({
            where: { id: message.id },
          }),
        ).toMatchObject({ status: "PENDING", providerMessageId: null });
        expect(
          await b.db.$transaction(
            (tx) => lockRecipientRetryWindow(tx, scopeB),
            options,
          ),
        ).toEqual({
          kind: "held",
          reason: "recipient-retry-cooldown",
          notBeforeAt: due,
        });
        expect(
          await readRecipientRetryWindow(b.db, { ...scopeB, now: due }),
        ).toEqual({ kind: "ready" });
        // Replay of the same permit remains the existing per-attempt owner's responsibility.
        expect(await readRecipientRetryWindow(a.db, scopeA)).toEqual({
          kind: "ready",
        });
      } finally {
        await b.close();
      }
    } finally {
      await a.close();
    }
  }, 300_000);

  it("serializes original and retry permits across merchants before a provider acknowledgement", async () => {
    const recipient = uniqueRecipient();
    const a = await createInitialOutreachCreditFixture({
      source: "free",
      recipient,
      sentAgeMs: 48 * 60 * 60_000,
    });
    try {
      const b = await createInitialOutreachCreditFixture({
        source: "purchased",
        recipient,
        withCredit: false,
      });
      try {
        const first = await failure(a, "131049", sender(recipient));
        const now = new Date(first.intent.notBeforeAt!.getTime() + 1_000);
        const initial = { intentId: null, recipient: `+${recipient}`, now };
        const retry = { intentId: first.intent.id, recipient, now };
        const config = await a.db.backgroundRuntimeConfig.findUniqueOrThrow({
          where: { id: "default" },
        });
        const due = new Date(
          now.getTime() +
            config.recoveryDeliveryMarketingRetryDelayMinutes * 60_000,
        );
        const conversation = await b.db.conversation.findFirstOrThrow({
          where: { checkoutRecoveryId: b.recoveryId },
        });
        const message = await b.db.conversationMessage.create({
          data: {
            conversationId: conversation.id,
            direction: "OUTBOUND",
            senderType: "AUTOMATION",
            status: "PENDING",
            content: "Prepared original initial",
          },
        });
        await b.db.usageEvent.create({
          data: {
            shopId: b.shopId,
            provider: b.provider,
            metric: "OUTBOUND_AUTOMATED_MESSAGE",
            quantity: 1,
            idempotencyKey: `recovery-outreach:${b.attemptId}`,
            sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
            sourceId: message.id,
          },
        });
        const original = await a.db.conversationMessage.findUniqueOrThrow({
          where: { id: a.messageId },
        });
        const stamp = {
          providerDispatchKey: `original-${message.id}`,
          providerDispatchAdmittedAt: now,
          providerDispatchControlRevision: 0,
          dispatchProviderAccountId: original.dispatchProviderAccountId,
          dispatchProviderPhoneNumberId: original.dispatchProviderPhoneNumberId,
        };
        expect(await readRecipientRetryWindow(b.db, initial)).toEqual({
          kind: "ready",
        });
        await b.db.$transaction(async (tx) => {
          expect(await lockRecipientRetryWindow(tx, initial)).toEqual({
            kind: "ready",
          });
          expect(
            await a.db.$transaction(
              (other) => lockRecipientRetryWindow(other, retry),
              options,
            ),
          ).toEqual({ kind: "held", reason: "recipient-retry-busy" });
          await tx.conversationMessage.update({
            where: { id: message.id },
            data: stamp,
          });
        }, options);
        expect(
          await b.db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: b.attemptId },
          }),
        ).toMatchObject({ outboundMessageId: null });
        expect(
          await a.db.$transaction(
            (tx) => lockRecipientRetryWindow(tx, retry),
            options,
          ),
        ).toEqual({
          kind: "held",
          reason: "recipient-retry-cooldown",
          notBeforeAt: due,
        });
        expect(await readRecipientRetryWindow(a.db, initial)).toEqual({
          kind: "held",
          reason: "recipient-retry-cooldown",
          notBeforeAt: due,
        });
        expect(
          await readRecipientRetryWindow(a.db, { ...retry, now: due }),
        ).toEqual({ kind: "ready" });
      } finally {
        await b.close();
      }
    } finally {
      await a.close();
    }
  }, 300_000);
});
