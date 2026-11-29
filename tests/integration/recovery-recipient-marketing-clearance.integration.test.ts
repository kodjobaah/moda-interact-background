import { createHash, randomInt, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createInitialOutreachCreditFixture } from "./fixtures/arch056-initial-outreach-credit.fixture.js";
import {
  failure,
  type Fixture,
} from "./fixtures/recovery-retry-claim.fixture.js";
import {
  lockRecipientRetryWindow,
  readRecipientRetryWindow,
} from "../../src/services/recovery-delivery-retry/recipient-window.js";
import { retryOutreachAttemptId } from "../../src/domain/recovery-outreach-identity.js";
import { prepareCompensatedFollowUp } from "./fixtures/follow-up-retry.fixture.js";

const suite =
  process.env.TEST_DATABASE_URL &&
  process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;
const recipient = () => `447${randomInt(100_000_000, 1_000_000_000)}`;
const options = { isolationLevel: "ReadCommitted" as const, timeout: 60_000 };
const day = 86_400_000;
const sender = {
  providerAccountId: "918273645546372819",
  providerPhoneNumberId: "1370308486172846",
};
const nowAfterWrites = () => new Date(Date.now() + 1_000);

/** Seed the same immutable identity and normalized positive status facts as
 * the actual permit and status writers. Never reverse a set-once identity. */
async function admitOriginal(f: Fixture, admittedAt: Date, wrongKey = false) {
  const key =
    f.provider === "SHOPIFY"
      ? `arch040-auto-${createHash("sha256").update(f.messageId).digest("hex")}`
      : `arch046-woo-initial-${createHash("sha256").update(f.shopId).update("\0").update(f.attemptId).digest("hex")}`;
  await f.db.usageEvent.create({
    data: {
      shopId: f.shopId,
      provider: f.provider,
      metric: "OUTBOUND_AUTOMATED_MESSAGE",
      quantity: 1,
      idempotencyKey: `recovery-outreach:${f.attemptId}`,
      sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
      sourceId: f.messageId,
    },
  });
  await f.db.conversationMessage.update({
    where: { id: f.messageId },
    data: {
      providerDispatchKey: wrongKey ? `unrelated-${f.messageId}` : key,
      providerDispatchAdmittedAt: admittedAt,
      providerDispatchControlRevision: 0,
      dispatchProviderAccountId: sender.providerAccountId,
      dispatchProviderPhoneNumberId: sender.providerPhoneNumberId,
    },
  });
}
async function acceptOriginal(f: Fixture, sentAt: Date) {
  await f.db.conversationMessage.update({
    where: { id: f.messageId },
    data: { status: "SENT", providerMessageId: f.providerMessageId, sentAt },
  });
  await f.db.recoveryOutreachAttempt.update({
    where: { id: f.attemptId },
    data: {
      outboundMessageId: f.messageId,
      sentAt,
      status: "WAITING_FOR_RESPONSE",
    },
  });
}
async function positiveOriginal(
  f: Fixture,
  deliveredAt: Date,
  options: {
    wrongSender?: boolean;
    read?: boolean;
    malformedSummary?: boolean;
  } = {},
) {
  await f.db.conversationMessage.update({
    where: { id: f.messageId },
    data: {
      status: options.read ? "READ" : "DELIVERED",
      deliveredAt,
      ...(options.read ? { readAt: deliveredAt } : {}),
    },
  });
  return f.db.usageEvent.create({
    data: {
      shopId: f.shopId,
      metric: "DELIVERED_WHATSAPP_MESSAGE",
      quantity: 1,
      idempotencyKey: `whatsapp-delivered:${f.messageId}`,
      sourceType: "WHATSAPP_PROVIDER_STATUS",
      sourceId: f.messageId,
      occurredAt: deliveredAt,
      shopifyReportState: "NOT_APPLICABLE",
      providerResponseSummary: options.malformedSummary
        ? "not-json"
        : JSON.stringify({
            ...sender,
            ...(options.wrongSender
              ? { providerPhoneNumberId: "123456789" }
              : {}),
            status: options.read ? "READ" : "DELIVERED",
          }),
    },
  });
}
async function count(f: Fixture, ids: string[]) {
  return f.db.recoveryRecipientMarketingClearance.count({
    where: { failedMessageId: { in: ids } },
  });
}

suite("Recipient marketing restriction clearance", () => {
  for (const source of ["free", "purchased"] as const) {
    it(`uses verified ${source === "free" ? "Shopify" : "WooCommerce"} delivery to close exactly the prior failures, not future episodes`, async () => {
      const phone = recipient();
      const a = await createInitialOutreachCreditFixture({
        source: source === "free" ? "purchased" : "free",
        recipient: phone,
        sentAgeMs: 3 * day,
      });
      try {
        const first = await failure(a, "131049", {
          recipient: phone,
          phone: "1456" + randomInt(100000, 999999),
          account: sender.providerAccountId,
        });
        const b = await createInitialOutreachCreditFixture({
          source,
          recipient: phone,
          outreachState: "prepared",
        });
        try {
          const admitted = new Date(Date.now() - 60 * 60_000);
          await admitOriginal(b, admitted);
          await acceptOriginal(b, new Date(admitted.getTime() + 1_000));
          const scope = () => ({
            intentId: null,
            recipient: `+${phone}`,
            now: nowAfterWrites(),
          });
          expect(await readRecipientRetryWindow(b.db, scope())).toMatchObject({
            kind: "held",
            reason: "recipient-retry-cooldown",
          });
          expect(await count(a, [a.messageId])).toBe(0);
          const evidence = await positiveOriginal(
            b,
            new Date(admitted.getTime() + 2_000),
            { read: source === "purchased" },
          );
          // No transient raw status receipt is needed; the normal durable,
          // sender-validated status UsageEvent is the positive proof.
          expect(
            await b.db.conversationDeliveryStatusReceipt.count({
              where: { providerMessageId: b.providerMessageId },
            }),
          ).toBe(0);
          expect(await readRecipientRetryWindow(b.db, scope())).toEqual({
            kind: "ready",
          });
          expect(await count(a, [a.messageId])).toBe(0);
          await expect(
            b.db.$transaction(async (tx) => {
              expect(await lockRecipientRetryWindow(tx, scope())).toEqual({
                kind: "ready",
              });
              expect(
                await tx.recoveryRecipientMarketingClearance.count({
                  where: { failedMessageId: a.messageId },
                }),
              ).toBe(1);
              throw new Error("rollback clearance");
            }, options),
          ).rejects.toThrow("rollback clearance");
          expect(await count(a, [a.messageId])).toBe(0);
          expect(
            await b.db.$transaction(
              (tx) => lockRecipientRetryWindow(tx, scope()),
              options,
            ),
          ).toEqual({ kind: "ready" });
          expect(
            await a.db.recoveryRecipientMarketingClearance.findUniqueOrThrow({
              where: { failedMessageId: a.messageId },
            }),
          ).toMatchObject({
            evidenceMessageId: b.messageId,
            evidenceUsageEventId: evidence.id,
            evidenceAdmittedAt: admitted,
          });
          // The original persisted intent and its restored credit are untouched.
          expect(
            await a.db.recoveryOutreachRetryIntent.findUniqueOrThrow({
              where: { id: first.intent.id },
            }),
          ).toEqual(first.intent);
          expect(
            await a.db.usageReservation.findUniqueOrThrow({
              where: { id: first.reservation.id },
            }),
          ).toEqual(first.reservation);
          const c = await createInitialOutreachCreditFixture({
            source: "free",
            recipient: phone,
            outreachState: "prepared",
          });
          try {
            const nextAdmitted = new Date();
            await admitOriginal(c, nextAdmitted);
            // A later ordinary permit must not re-open the closed episode,
            // including when evaluating a retry of the old failed message.
            expect(await readRecipientRetryWindow(c.db, scope())).toEqual({
              kind: "ready",
            });
            expect(
              await readRecipientRetryWindow(c.db, {
                ...scope(),
                intentId: first.intent.id,
              }),
            ).toEqual({ kind: "ready" });
            await acceptOriginal(c, new Date(nextAdmitted.getTime() + 100));
            const failedAt = new Date(nextAdmitted.getTime() + 1_000);
            await c.db.conversationMessage.update({
              where: { id: c.messageId },
              data: {
                status: "FAILED",
                failedAt,
                providerFailureCode: "131049",
              },
            });
            const config = await c.db.backgroundRuntimeConfig.findUniqueOrThrow(
              { where: { id: "default" } },
            );
            expect(
              await readRecipientRetryWindow(c.db, {
                ...scope(),
                now: new Date(failedAt.getTime() + 1_000),
              }),
            ).toEqual({
              kind: "held",
              reason: "recipient-retry-cooldown",
              notBeforeAt: new Date(
                failedAt.getTime() +
                  config.recoveryDeliveryMarketingRetryDelayMinutes * 60_000,
              ),
            });
            expect(await count(c, [a.messageId, c.messageId])).toBe(1);
          } finally {
            await c.close();
          }
        } finally {
          await b.close();
        }
      } finally {
        await a.close();
      }
    }, 300_000);
  }

  it("completion and expiry cannot clear a recipient restriction, and unresolved competing permits prevent closure", async () => {
    const phone = recipient();
    const a = await createInitialOutreachCreditFixture({
      recipient: phone,
      sentAgeMs: 3 * day,
    });
    try {
      const first = await failure(a, "131049", {
        recipient: phone,
        phone: "1456" + randomInt(100000, 999999),
        account: sender.providerAccountId,
      });
      await a.db.checkoutRecovery.update({
        where: { id: a.recoveryId },
        data: { status: "COMPLETED", completedAt: new Date() },
      });
      await a.db.recoveryOutreachRetryIntent.update({
        where: { id: first.intent.id },
        data: { cancelledAt: new Date() },
      });
      const during = {
        intentId: null,
        recipient: phone,
        now: new Date(first.intent.notBeforeAt!.getTime() - 1),
      };
      expect(await readRecipientRetryWindow(a.db, during)).toMatchObject({
        kind: "held",
        reason: "recipient-retry-cooldown",
      });
      const b = await createInitialOutreachCreditFixture({
        source: "purchased",
        recipient: phone,
        outreachState: "prepared",
      });
      try {
        const admitted = new Date(Date.now() - 60 * 60_000);
        await admitOriginal(b, admitted);
        await acceptOriginal(b, new Date(admitted.getTime() + 1_000));
        await positiveOriginal(b, new Date(admitted.getTime() + 2_000));
        const c = await createInitialOutreachCreditFixture({
          recipient: phone,
          outreachState: "prepared",
        });
        try {
          const competing = new Date(Date.now() - 30 * 60_000);
          await admitOriginal(c, competing);
          await c.db.checkoutRecovery.update({
            where: { id: c.recoveryId },
            data: { status: "EXPIRED", expiredAt: new Date() },
          });
          const scope = () => ({
            intentId: null,
            recipient: phone,
            now: nowAfterWrites(),
          });
          expect(
            await c.db.$transaction(
              (tx) => lockRecipientRetryWindow(tx, scope()),
              options,
            ),
          ).toMatchObject({ kind: "held", reason: "recipient-retry-cooldown" });
          expect(await count(c, [a.messageId])).toBe(0);
          // A definitive negative receipt resolves uncertainty; a newer
          // 131049 would instead extend the episode and defeat the old proof.
          await acceptOriginal(c, new Date(competing.getTime() + 1_000));
          await c.db.conversationMessage.update({
            where: { id: c.messageId },
            data: {
              status: "FAILED",
              failedAt: new Date(competing.getTime() + 2_000),
              providerFailureCode: "131016",
            },
          });
          expect(
            await c.db.$transaction(
              (tx) => lockRecipientRetryWindow(tx, scope()),
              options,
            ),
          ).toEqual({ kind: "ready" });
          expect(await count(c, [a.messageId])).toBe(1);
        } finally {
          await c.close();
        }
      } finally {
        await b.close();
      }
    } finally {
      await a.close();
    }
  }, 300_000);

  for (const trigger of ["INITIAL", "NO_RESPONSE_FOLLOW_UP"] as const) {
    it(`accepts exact physical ${trigger} retry delivery as clearance evidence`, async () => {
      const phone = recipient();
      const a = await createInitialOutreachCreditFixture({
        recipient: phone,
        sentAgeMs: 3 * day,
      });
      try {
        const first = await failure(a, "131049", {
          recipient: phone,
          phone: "1456" + randomInt(100000, 999999),
          account: sender.providerAccountId,
        });
        const followUp =
          trigger === "NO_RESPONSE_FOLLOW_UP"
            ? await prepareCompensatedFollowUp("purchased", phone)
            : null;
        const f = followUp?.f ?? a;
        try {
          const intent = followUp?.intent ?? first.intent;
          const conversation = followUp?.conversation ?? first.conversation;
          const attemptId = retryOutreachAttemptId(intent.id);
          const admitted = new Date(Date.now() - 60 * 60_000);
          const sentAt = new Date(admitted.getTime() + 1_000);
          const message = await f.db.conversationMessage.create({
            data: {
              conversationId: conversation.id,
              direction: "OUTBOUND",
              senderType: "AUTOMATION",
              status: "PENDING",
              content: "Prepared marketing retry",
            },
          });
          // These are exact persisted final-permit identities. The existing
          // emulator suites separately exercise the provider/funding owners.
          await f.db.recoveryOutreachAttempt.create({
            data: {
              id: attemptId,
              checkoutRecoveryId: f.recoveryId,
              sequence: 3,
              trigger,
              recipient: phone,
              configuredOfferMode: "NONE",
              status: "PENDING",
              ...(trigger === "NO_RESPONSE_FOLLOW_UP"
                ? {
                    initiatedBy: "AUTOMATION" as const,
                    initiationKey: `scheduled-no-response-retry:${intent.id}`,
                    claimedAt: admitted,
                  }
                : {}),
            },
          });
          const prefix =
            trigger === "INITIAL"
              ? "recovery-retry-"
              : "recovery-follow-up-retry-";
          const key =
            prefix + createHash("sha256").update(attemptId).digest("hex");
          await f.db.usageEvent.create({
            data: {
              shopId: f.shopId,
              provider: f.provider,
              metric: "OUTBOUND_AUTOMATED_MESSAGE",
              quantity: 1,
              idempotencyKey: `recovery-outreach:${attemptId}`,
              sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
              sourceId: message.id,
            },
          });
          await f.db.conversationMessage.update({
            where: { id: message.id },
            data: {
              providerDispatchKey: key,
              providerDispatchAdmittedAt: admitted,
              providerDispatchControlRevision: 0,
              dispatchProviderAccountId: sender.providerAccountId,
              dispatchProviderPhoneNumberId: sender.providerPhoneNumberId,
            },
          });
          const retry = {
            ...f,
            attemptId,
            messageId: message.id,
            providerMessageId: `wamid-${randomUUID()}`,
          };
          await acceptOriginal(retry, sentAt);
          await positiveOriginal(retry, new Date(admitted.getTime() + 2_000));
          expect(
            await f.db.$transaction(
              (tx) =>
                lockRecipientRetryWindow(tx, {
                  intentId: null,
                  recipient: phone,
                  now: nowAfterWrites(),
                }),
              options,
            ),
          ).toEqual({ kind: "ready" });
          expect(
            await a.db.recoveryRecipientMarketingClearance.findUniqueOrThrow({
              where: { failedMessageId: a.messageId },
            }),
          ).toMatchObject({ evidenceMessageId: message.id });
        } finally {
          if (followUp) await followUp.f.close();
        }
      } finally {
        await a.close();
      }
    }, 300_000);
  }

  for (const problem of [
    "wrong-sender",
    "invalid-summary",
    "wrong-permit",
  ] as const) {
    it(`does not clear on positive evidence with ${problem}`, async () => {
      const phone = recipient();
      const a = await createInitialOutreachCreditFixture({
        recipient: phone,
        sentAgeMs: 3 * day,
      });
      try {
        await failure(a, "131049", {
          recipient: phone,
          phone: "1456" + randomInt(100000, 999999),
          account: sender.providerAccountId,
        });
        const b = await createInitialOutreachCreditFixture({
          source: "purchased",
          recipient: phone,
          outreachState: "prepared",
        });
        try {
          const admitted = new Date(Date.now() - 60 * 60_000);
          await admitOriginal(b, admitted, problem === "wrong-permit");
          await acceptOriginal(b, new Date(admitted.getTime() + 1_000));
          await positiveOriginal(b, new Date(admitted.getTime() + 2_000), {
            wrongSender: problem === "wrong-sender",
            malformedSummary: problem === "invalid-summary",
          });
          expect(
            await b.db.$transaction(
              (tx) =>
                lockRecipientRetryWindow(tx, {
                  intentId: null,
                  recipient: phone,
                  now: nowAfterWrites(),
                }),
              options,
            ),
          ).toMatchObject({ kind: "held", reason: "recipient-retry-cooldown" });
          expect(await count(a, [a.messageId])).toBe(0);
        } finally {
          await b.close();
        }
      } finally {
        await a.close();
      }
    }, 300_000);
  }
});
