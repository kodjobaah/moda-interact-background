import { afterEach, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { RecoveryOutreachAttemptService } from "../../../src/services/recovery-outreach-attempt.service.js";

vi.mock("../../../src/services/platform-configuration/consumers.js", () => ({
  readDeliveryContinuityPolicy: async () => ({
    initialPreparationRetryDelayMs: 300_000,
  }),
}));

afterEach(() => vi.useRealTimers());

it("spaces rechecks, honours the opt-in and cancels only when the allowance is spent", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-06T15:12:00Z"));
  const history: { metadata?: { dueAtMs: number } }[] = [];
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: "owned" }]),
    subscription: {
      findUnique: vi.fn().mockResolvedValue({
        status: "ACTIVE",
        plan: {
          active: true,
          features: [
            {
              featureId: "feature",
              enabled: true,
              feature: { active: true, activationMode: "MERCHANT_OPT_IN" },
            },
          ],
        },
      }),
    },
    shopFeaturePreference: {
      findUnique: vi.fn().mockResolvedValue({ enabled: false }),
    },
    recoveryOutreachAttempt: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    backgroundRuntimeConfig: {
      findUniqueOrThrow: vi
        .fn()
        .mockResolvedValue({ recoveryDeliveryMaxRetries: 1 }),
    },
    checkoutRecovery: { update: vi.fn() },
    checkoutRecoveryStatusHistory: {
      findFirst: vi.fn(async () => history.at(-1)),
      count: vi.fn(async () => history.length),
      create: vi.fn(async ({ data }) => history.push(data)),
    },
  };
  const db = {
    $transaction: (fn: (transaction: typeof tx) => unknown) => fn(tx),
  } as unknown as PrismaClient;
  const service = new RecoveryOutreachAttemptService(db);
  const scope = {
    shopId: "shop",
    recoveryId: "recovery",
    outreachAttemptId: "attempt",
  };

  const first = await service.recheckDisabledInitialRecovery(scope);
  expect(first).toMatchObject({
    reason: "CHECKOUT_RECOVERY_DISABLED",
    dueAtMs: Date.now() + 300_000,
  });
  expect(await service.recheckDisabledInitialRecovery(scope)).toMatchObject(
    first as object,
  );
  expect(history).toHaveLength(1);

  vi.advanceTimersByTime(300_000);
  tx.shopFeaturePreference.findUnique.mockResolvedValueOnce({ enabled: true });
  expect(await service.recheckDisabledInitialRecovery(scope)).toBeNull();
  expect(tx.checkoutRecovery.update).not.toHaveBeenCalled();

  expect(await service.recheckDisabledInitialRecovery(scope)).toBe("discarded");
  expect(tx.checkoutRecovery.update).toHaveBeenCalledWith({
    where: { id: scope.recoveryId },
    data: expect.objectContaining({ status: "CANCELLED" }),
  });
  expect(history.at(-1)).toMatchObject({
    reason: "CHECKOUT_RECOVERY_RECHECK_EXHAUSTED",
    toStatus: "CANCELLED",
  });
});
