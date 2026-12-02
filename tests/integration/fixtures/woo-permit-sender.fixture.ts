import { randomInt } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterEach, vi } from "vitest";
import { platformConsumerConfiguration } from "../../../src/services/platform-configuration/consumers.js";
import type {
  BackgroundReadableKey,
  ConfigurationSnapshot,
} from "../../../src/services/platform-configuration/contracts.js";
import { RecoverySenderPoolService } from "../../../src/services/recovery-sender-pool/sender-pool.service.js";
import { seedWooInitialPermit } from "./woo-initial-send-fence.fixture.js";

// Keep this inventory separate from the emulator and explicit sender tests.
const PERMIT_TEST_WABA = "987654322";
const readUnmockedConfiguration = platformConsumerConfiguration.read.bind(
  platformConsumerConfiguration,
);
let restoreSenderReader: (() => void) | undefined;

afterEach(() => {
  restoreSenderReader?.();
  restoreSenderReader = undefined;
});

/** Real persisted sender ownership, without credentials or provider I/O.
 * All rows are owned by the disposable database, including immutable consent
 * and sender evidence. The runner disposes of them together. */
export async function seedWooInitialPermitWithSender(
  db: PrismaClient,
  providerAccountId = PERMIT_TEST_WABA,
) {
  if (process.env.MODA_DISPOSABLE_INTEGRATION !== "1") {
    throw new Error(
      "Woo permit sender fixture requires disposable infrastructure",
    );
  }
  const seeded = await seedWooInitialPermit(db, providerAccountId);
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
  restoreSenderReader?.();
  const senderRead = vi.spyOn(platformConsumerConfiguration, "read");
  restoreSenderReader = () => senderRead.mockRestore();
  senderRead.mockImplementation(
    async <K extends BackgroundReadableKey>(
      key: K,
    ): Promise<ConfigurationSnapshot<K>> => {
      if (key === "messaging.sender") {
        return {
          key,
          rowId: configuration.id,
          version: configuration.version,
          value: {
            accessToken: "integration-fixture-token",
            phoneNumberId: "987654320",
            businessAccountId: providerAccountId,
          },
        } as ConfigurationSnapshot<K>;
      }
      return readUnmockedConfiguration(key);
    },
  );
  await db.backgroundRuntimeConfig.upsert({
    where: { id: "default" },
    create: { id: "default", checkoutRecoveryLifetimeDays: 21 },
    update: {},
  });
  await db.whatsAppPoolSender.create({
    data: {
      providerPhoneNumberId: String(
        randomInt(70_000_000_000_000, 80_000_000_000_000),
      ),
      providerAccountId,
      allocationEnabled: true,
      verifiedAt: new Date(Date.now() - 60_000),
    },
  });
  const allocation = await new RecoverySenderPoolService(db).allocate({
    conversationId: seeded.input.conversationId,
    canonicalRecipient: seeded.input.recipient,
  });
  if (allocation.kind !== "assigned") {
    throw new Error(`Woo permit sender allocation failed: ${allocation.kind}`);
  }
  if (allocation.sender.providerAccountId !== providerAccountId) {
    throw new Error("Woo permit sender and template WABA do not match");
  }
  const sender = {
    providerAccountId: allocation.sender.providerAccountId,
    providerPhoneNumberId: allocation.sender.providerPhoneNumberId,
  };
  return { ...seeded, sender };
}
