import { randomInt, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { vi } from "vitest";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { platformConsumerConfiguration } from "../../../src/services/platform-configuration/consumers.js";
import type {
  BackgroundReadableKey,
  ConfigurationSnapshot,
} from "../../../src/services/platform-configuration/contracts.js";
import { FreeRecoveryReservationService } from "../../../src/services/free-recovery-reservation.service.js";
import { currentAllowance } from "../../../src/services/recovery-allowance/storage.js";

/** Only mock the credential reader. The standalone permit must still prove the
 * real database configuration revision and absence of pooled membership. */
export async function mockStandaloneImageSender(db: PrismaClient) {
  if (process.env.MODA_DISPOSABLE_INTEGRATION !== "1")
    throw new Error(
      "Image dispatch fixture requires disposable infrastructure",
    );
  const configuration = await db.platformConfiguration.upsert({
    where: {
      environment_key: { environment: "test", key: "messaging.sender" },
    },
    create: {
      environment: "test",
      key: "messaging.sender",
      value: { fixture: true },
    },
    update: {},
  });
  const read = platformConsumerConfiguration.read.bind(
    platformConsumerConfiguration,
  );
  const phoneNumberId = String(
    randomInt(80_000_000_000_000, 90_000_000_000_000),
  );
  const mock = vi
    .spyOn(platformConsumerConfiguration, "read")
    .mockImplementation(
      async <K extends BackgroundReadableKey>(
        key: K,
      ): Promise<ConfigurationSnapshot<K>> => {
        if (key === "messaging.sender")
          return {
            key,
            rowId: configuration.id,
            version: configuration.version,
            value: {
              accessToken: "disposable-image-fixture-only",
              phoneNumberId,
              businessAccountId: "9001",
            },
          } as ConfigurationSnapshot<K>;
        return read(key);
      },
    );
  return () => mock.mockRestore();
}

/** Seed the actual initial recovery receipt and fund it through the production
 * Free ledger. The image permit must use a real active allowance block. */
export async function seedFundedImageAllowance(
  db: PrismaClient,
  input: {
    shopId: string;
    recoveryId: string;
    conversationId: string;
    recipient: string;
    sentAt: Date;
  },
) {
  if (process.env.MODA_DISPOSABLE_INTEGRATION !== "1")
    throw new Error("Image funding fixture requires disposable infrastructure");
  const plan = await db.billingPlan.create({
    data: {
      shopifyPlanHandle: `image-fixture-${randomUUID()}`,
      name: "Image fixture Free plan",
      kind: "FREE",
    },
  });
  try {
    await db.subscription.create({
      data: {
        shopId: input.shopId,
        planId: plan.id,
        status: "ACTIVE",
        observedShopifyPlanHandle: plan.shopifyPlanHandle,
      },
    });
    await db.shopEntitlementCounter.create({
      data: {
        shopId: input.shopId,
        counter: "LIFETIME_FREE_RECOVERY_CREDITS",
        grantedQuantity: 5,
      },
    });
    await db.platformBillingPolicy.upsert({
      where: { id: "default" },
      update: {},
      create: {
        id: "default",
        absoluteOutboundHardLimit: 20,
        defaultWarningPercent: 80,
        defaultOutboundSoftLimit: 10,
        defaultOutboundHardLimit: 20,
        terminalMessageReservedSlots: 1,
      },
    });
    const initialMessage = await db.conversationMessage.create({
      data: {
        conversationId: input.conversationId,
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "SENT",
        content: "Initial recovery outreach",
        providerMessageId: `wamid-image-fixture-${randomUUID()}`,
        createdAt: input.sentAt,
        sentAt: input.sentAt,
      },
    });
    const attempt = await db.recoveryOutreachAttempt.create({
      data: {
        checkoutRecoveryId: input.recoveryId,
        sequence: 1,
        trigger: "INITIAL",
        status: "WAITING_FOR_RESPONSE",
        configuredOfferMode: "NONE",
        recipient: input.recipient,
        sentAt: input.sentAt,
        outboundMessageId: initialMessage.id,
      },
    });
    const credits = new FreeRecoveryReservationService(db);
    const source = {
      shopId: input.shopId,
      sourceKey: createRecoveryIdempotencyKey(
        input.shopId,
        `recovery-outreach:${attempt.id}`,
      ),
      quantity: 1,
    };
    const reserved = await credits.reserve(source);
    if (reserved.kind !== "reserved")
      throw new Error(`Image fixture credit reserve: ${reserved.kind}`);
    const committed = await credits.commit(source);
    if (committed.kind !== "committed")
      throw new Error(`Image fixture credit commit: ${committed.kind}`);
    const block = await db.$transaction((tx) =>
      currentAllowance(tx, input.conversationId, {
        outboundHardLimit: 20,
        terminalMessageReservedSlots: 1,
      }),
    );
    return { blockId: block.id, planId: plan.id };
  } catch (error) {
    try {
      await db.subscription.deleteMany({
        where: { shopId: input.shopId, planId: plan.id },
      });
      await db.billingPlan.delete({ where: { id: plan.id } });
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Image funding fixture setup and cleanup failed",
      );
    }
    throw error;
  }
}
