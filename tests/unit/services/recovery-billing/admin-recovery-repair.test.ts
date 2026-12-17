import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const db = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
    platformAdmin: { findUnique: vi.fn() },
    shop: { findUnique: vi.fn() },
    usageReservation: { findUnique: vi.fn() },
    conversationMessage: { findUnique: vi.fn() },
    merchantSupportThread: { upsert: vi.fn(), updateMany: vi.fn() },
    merchantSupportMessage: { createMany: vi.fn() },
  };
  return { db, repairFunding: vi.fn() };
});

vi.mock("../../../../src/lib/db.js", () => ({ default: mocks.db }));
vi.mock(
  "../../../../src/services/recovery-billing/deferred-initial-funding.js",
  () => ({
    repairAmbiguousPreparedInitialFunding: mocks.repairFunding,
  }),
);

import { processAdminRecoveryRepairs } from "../../../../src/services/recovery-billing/admin-recovery-repair.js";
import { RecoveryCompensationLineageError } from "../../../../src/services/recovery-delivery-compensation/types.js";

const request = {
  recoveryId: "recovery-1",
  shopId: "shop-1",
  attemptId: "attempt-1",
  outboundMessageId: "message-1",
  reservationId: "reservation-1",
  platformAdminId: "admin-1",
  state: "REQUESTED",
  queuedAt: null,
};

function queueStub() {
  return {
    initial: vi.fn().mockResolvedValue(undefined),
    state: vi.fn().mockResolvedValue("active"),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.repairFunding.mockResolvedValue("repaired");
  mocks.db.$queryRaw
    .mockResolvedValueOnce([request])
    .mockResolvedValueOnce([{ recoveryId: request.recoveryId }]);
  mocks.db.$executeRaw.mockResolvedValue(1);
  mocks.db.$transaction.mockImplementation(async (run) => run(mocks.db));
  mocks.db.platformAdmin.findUnique.mockResolvedValue({
    active: true,
    role: "SUPER_ADMIN",
  });
  mocks.db.shop.findUnique.mockResolvedValue({
    status: "ACTIVE",
    platform: "WOOCOMMERCE",
  });
  mocks.db.usageReservation.findUnique.mockResolvedValue({
    status: "RESERVED",
  });
  mocks.db.merchantSupportThread.upsert.mockResolvedValue({ id: "thread-1" });
});

describe("administrator recovery repair", () => {
  it("records a merchant approval hold without publishing a retry", async () => {
    const queue = queueStub();
    mocks.repairFunding.mockResolvedValueOnce("awaiting-approval");
    await processAdminRecoveryRepairs(queue, vi.fn());
    expect(queue.initial).not.toHaveBeenCalled();
    expect(mocks.db.merchantSupportMessage.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            systemCode: "RECOVERY_ADMIN_REPAIR_AWAITING_APPROVAL",
            checkoutRecoveryId: request.recoveryId,
          }),
        ],
      }),
    );
  });

  it("queues the original attempt after an awaiting repair becomes eligible", async () => {
    const queue = queueStub();
    mocks.db.$queryRaw
      .mockReset()
      .mockResolvedValueOnce([{ ...request, state: "AWAITING_APPROVAL" }])
      .mockResolvedValueOnce([{ recoveryId: request.recoveryId }]);
    await processAdminRecoveryRepairs(queue, vi.fn());
    expect(queue.initial).toHaveBeenCalledExactlyOnceWith(
      request.recoveryId,
      request.attemptId,
    );
  });

  it("repairs the original reservation and records the queued retry once", async () => {
    const queue = queueStub();
    await processAdminRecoveryRepairs(queue, vi.fn());
    expect(mocks.repairFunding).toHaveBeenCalledWith(
      mocks.db,
      {
        shopId: request.shopId,
        recoveryId: request.recoveryId,
        outreachAttemptId: request.attemptId,
        outboundMessageId: request.outboundMessageId,
      },
      request.reservationId,
      expect.any(Date),
    );
    expect(queue.initial).toHaveBeenCalledExactlyOnceWith(
      request.recoveryId,
      request.attemptId,
    );
    expect(mocks.db.merchantSupportMessage.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            systemCode: "RECOVERY_ADMIN_REPAIR_QUEUED",
          }),
        ],
      }),
    );
  });

  it("leaves a repair on hold when the locked billing proof fails", async () => {
    const queue = queueStub();
    mocks.repairFunding.mockRejectedValueOnce(
      new RecoveryCompensationLineageError("dispatch evidence found"),
    );
    await processAdminRecoveryRepairs(queue, vi.fn());
    expect(queue.initial).not.toHaveBeenCalled();
    expect(mocks.db.merchantSupportMessage.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({ systemCode: "RECOVERY_ADMIN_REPAIR_HELD" }),
        ],
      }),
    );
  });

  it("waits for a delivery receipt after the provider accepts the send", async () => {
    const queue = queueStub();
    const queued = { ...request, state: "QUEUED" };
    const sent = {
      status: "SENT",
      providerMessageId: "provider-id",
      deliveredAt: null,
      readAt: null,
    };
    mocks.db.$queryRaw.mockReset().mockResolvedValue([queued]);
    mocks.db.conversationMessage.findUnique
      .mockResolvedValueOnce(sent)
      .mockResolvedValueOnce({ ...sent, deliveredAt: new Date() });
    await processAdminRecoveryRepairs(queue, vi.fn());
    expect(mocks.db.merchantSupportMessage.createMany).not.toHaveBeenCalled();
    await processAdminRecoveryRepairs(queue, vi.fn());
    expect(mocks.db.merchantSupportMessage.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            systemCode: "RECOVERY_ADMIN_REPAIR_DELIVERED",
          }),
        ],
      }),
    );
  });
});
