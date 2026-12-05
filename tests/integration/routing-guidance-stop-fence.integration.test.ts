import "dotenv/config";
import { randomInt, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { WhatsAppInboundEvent } from "../../src/integration/whatsapp/types.js";
import { platformConsumerConfiguration } from "../../src/services/platform-configuration/consumers.js";
import type {
  BackgroundReadableKey,
  ConfigurationSnapshot,
} from "../../src/services/platform-configuration/contracts.js";
import { sendRoutingGuidance } from "../../src/services/routing-guidance.service.js";
import { writeLocalStop } from "../../src/services/whatsapp-contact-opt-out/stop-writer.js";

const url = process.env.TEST_DATABASE_URL;
const describeWithDatabase =
  url && process.env.MODA_DISPOSABLE_INTEGRATION === "1"
    ? describe
    : describe.skip;
function recipientFor(group: number) {
  const phone = `+447400${group}${randomInt(1000, 10_000)}`;
  return { phone, canonical: phone.slice(1) };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}
async function untilSignalled(
  promise: Promise<void>,
  description: string,
): Promise<void> {
  let timeout!: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Timed out waiting for ${description}`)),
          4_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
const sender = {
  providerAccountId: "900451",
  providerPhoneNumberId: "800451",
};

function fakeGuidance(canonical: string) {
  const provider = {
    resolveSender: vi.fn(async () => sender),
    sendWhatsAppText: vi.fn(async () => ({ providerMessageId: randomUUID() })),
  };
  const cache = {
    set: vi.fn(async () => "OK" as const),
    eval: vi.fn(async () => 0),
  };
  const event: WhatsAppInboundEvent = {
    schemaVersion: 1,
    provider: "whatsapp",
    ...sender,
    providerMessageId: `wamid-${randomUUID()}`,
    customerPhone: canonical,
    contextMessageId: null,
    occurredAt: "2026-10-23T00:00:00Z",
    content: { type: "text", text: "Help" },
  } as WhatsAppInboundEvent;
  return { provider, cache, event };
}

describeWithDatabase(
  "ARCH-045 platform guidance and STOP recipient-lock ordering",
  () => {
    const db = new PrismaClient({ datasourceUrl: url! });
    let createdSenderPolicyId: string | undefined;
    let restoreSenderReader: (() => void) | undefined;

    beforeAll(async () => {
      const where = {
        environment_key: { environment: "test", key: "messaging.sender" },
      };
      let row = await db.platformConfiguration.findUnique({ where });
      if (!row) {
        row = await db.platformConfiguration.create({
          data: { ...where.environment_key, value: { fixture: true } },
        });
        createdSenderPolicyId = row.id;
      }
      const { id: rowId, version } = row;
      // Keep the real SQL version and sender-eligibility checks. Only the
      // credential reader and provider transport use fixture values.
      const readConfiguration = platformConsumerConfiguration.read.bind(
        platformConsumerConfiguration,
      );
      const reader = vi.spyOn(platformConsumerConfiguration, "read");
      restoreSenderReader = () => reader.mockRestore();
      reader.mockImplementation(
        async <K extends BackgroundReadableKey>(
          key: K,
        ): Promise<ConfigurationSnapshot<K>> => {
          if (key !== "messaging.sender") return readConfiguration(key);
          return {
            key,
            rowId,
            version,
            value: {
              businessAccountId: sender.providerAccountId,
              phoneNumberId: sender.providerPhoneNumberId,
              accessToken: "fixture-token",
            },
          } as ConfigurationSnapshot<K>;
        },
      );
    });

    afterAll(async () => {
      restoreSenderReader?.();
      try {
        if (createdSenderPolicyId)
          await db.platformConfiguration.deleteMany({
            where: { id: createdSenderPolicyId },
          });
      } finally {
        await db.$disconnect();
      }
    });

    it("STOP that acquires the recipient lock first prevents a later platform provider call", async () => {
      const suffix = randomUUID().replaceAll("-", "");
      const { phone, canonical } = recipientFor(41);
      const shopId = `guidance-stop-${suffix}`;
      const holdingStop = deferred();
      const releaseStop = deferred();
      const attemptedGuidanceLock = deferred();
      const pending: Array<Promise<unknown>> = [];
      try {
        await db.shop.create({
          data: {
            id: shopId,
            domain: `${shopId}.example.com`,
            defaultCountryCode: "GB",
          },
        });
        const customer = await db.customer.create({ data: { shopId } });
        const registered = await db.customerPhone.create({
          data: {
            customerId: customer.id,
            phone,
            whatsappCanonicalPhone: canonical,
          },
        });
        const stopDatabase = {
          $transaction: (
            fn: (tx: unknown) => Promise<unknown>,
            options: never,
          ) =>
            db.$transaction(
              async (tx) =>
                fn({
                  customerPhone: tx.customerPhone,
                  $queryRawUnsafe: async (sql: string, ...args: unknown[]) => {
                    const value = await tx.$queryRawUnsafe(sql, ...args);
                    if (sql.includes("WITH recipient_lock AS MATERIALIZED")) {
                      holdingStop.resolve();
                      await releaseStop.promise;
                    }
                    return value;
                  },
                }),
              options,
            ),
        };
        const guidanceDatabase = {
          $transaction: (
            fn: (tx: unknown) => Promise<unknown>,
            options: never,
          ) =>
            db.$transaction(
              async (tx) =>
                fn({
                  $queryRawUnsafe: async (sql: string, ...args: unknown[]) => {
                    if (sql.includes("WITH recipient_lock AS MATERIALIZED"))
                      attemptedGuidanceLock.resolve();
                    return tx.$queryRawUnsafe(sql, ...args);
                  },
                }),
              options,
            ),
        };
        const { event, provider, cache } = fakeGuidance(canonical);
        const stop = writeLocalStop(stopDatabase as never, {
          canonical,
          shopId,
          eventId: `stop-${suffix}`,
          at: new Date(),
        });
        pending.push(stop);
        await untilSignalled(
          holdingStop.promise,
          "STOP to acquire recipient lock",
        );

        const guidance = sendRoutingGuidance(event, "NO_RECOVERY", {
          database: guidanceDatabase as never,
          cache,
          provider,
        });
        pending.push(guidance);
        await untilSignalled(
          attemptedGuidanceLock.promise,
          "guidance to attempt recipient lock",
        );
        // STOP still holds the exact recipient advisory lock; the provider must
        // not be called merely because the earlier Redis NX guard succeeded.
        expect(cache.set).toHaveBeenCalledOnce();
        expect(provider.sendWhatsAppText).not.toHaveBeenCalled();
        releaseStop.resolve();
        expect((await stop).changed).toBe(1);
        expect(await guidance).toEqual({
          kind: "suppressed",
          reason: "NO_CONTACT",
        });
        expect(provider.sendWhatsAppText).not.toHaveBeenCalled();
        expect(
          (
            await db.customerPhone.findUniqueOrThrow({
              where: { id: registered.id },
            })
          ).whatsappNoContact,
        ).toBe(true);
      } finally {
        releaseStop.resolve();
        await Promise.allSettled(pending);
        await db.shop.deleteMany({ where: { id: shopId } });
      }
    }, 15_000);

    it("guidance admitted before STOP can finish, but future guidance is suppressed", async () => {
      const suffix = randomUUID().replaceAll("-", "");
      const { phone, canonical } = recipientFor(42);
      const shopId = `guidance-first-${suffix}`;
      const admissionRead = deferred();
      const releaseGuidance = deferred();
      const stopAttemptedLock = deferred();
      const pending: Array<Promise<unknown>> = [];
      try {
        await db.shop.create({
          data: {
            id: shopId,
            domain: `${shopId}.example.com`,
            defaultCountryCode: "GB",
          },
        });
        const customer = await db.customer.create({ data: { shopId } });
        await db.customerPhone.create({
          data: {
            customerId: customer.id,
            phone,
            whatsappCanonicalPhone: canonical,
          },
        });
        const guidanceDatabase = {
          $transaction: (
            fn: (tx: unknown) => Promise<unknown>,
            options: never,
          ) =>
            db.$transaction(
              async (tx) =>
                fn({
                  $queryRawUnsafe: async (sql: string, ...args: unknown[]) => {
                    const value = await tx.$queryRawUnsafe(sql, ...args);
                    if (sql.includes('FROM "commerce"."CustomerPhone" cp')) {
                      admissionRead.resolve();
                      await releaseGuidance.promise;
                    }
                    return value;
                  },
                }),
              options,
            ),
        };
        const stopDatabase = {
          $transaction: (
            fn: (tx: unknown) => Promise<unknown>,
            options: never,
          ) =>
            db.$transaction(
              async (tx) =>
                fn({
                  customerPhone: tx.customerPhone,
                  $queryRawUnsafe: async (sql: string, ...args: unknown[]) => {
                    if (sql.includes("WITH recipient_lock AS MATERIALIZED"))
                      stopAttemptedLock.resolve();
                    return tx.$queryRawUnsafe(sql, ...args);
                  },
                }),
              options,
            ),
        };
        const { event, provider, cache } = fakeGuidance(canonical);
        const first = sendRoutingGuidance(event, "NO_RECOVERY", {
          database: guidanceDatabase as never,
          cache,
          provider,
        });
        pending.push(first);
        await untilSignalled(
          admissionRead.promise,
          "guidance pre-admission read",
        );
        const stop = writeLocalStop(stopDatabase as never, {
          canonical,
          shopId,
          eventId: `stop-${suffix}`,
          at: new Date(),
        });
        pending.push(stop);
        await untilSignalled(
          stopAttemptedLock.promise,
          "STOP to attempt recipient lock",
        );
        expect(provider.sendWhatsAppText).not.toHaveBeenCalled();
        releaseGuidance.resolve();
        expect(await first).toEqual({ kind: "sent" });
        expect(provider.sendWhatsAppText).toHaveBeenCalledOnce();
        expect((await stop).changed).toBe(1);

        const later = fakeGuidance(canonical);
        await expect(
          sendRoutingGuidance(later.event, "NO_RECOVERY", {
            database: db,
            cache: later.cache,
            provider: later.provider,
          }),
        ).resolves.toEqual({ kind: "suppressed", reason: "NO_CONTACT" });
        expect(later.provider.sendWhatsAppText).not.toHaveBeenCalled();
      } finally {
        releaseGuidance.resolve();
        await Promise.allSettled(pending);
        await db.shop.deleteMany({ where: { id: shopId } });
      }
    }, 15_000);
  },
);
