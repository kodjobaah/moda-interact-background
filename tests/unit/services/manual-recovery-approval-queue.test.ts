import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MANUAL_RECOVERY_APPROVED_JOB,
  closeManualRecoveryApprovalQueue,
  manualRecoveryApprovedJobId,
  reopenFailedManualApprovals,
} from "../../../src/services/manual-recovery-approval-queue.js";
import {
  WOO_INITIAL_DISPATCH_JOB,
  wooInitialDispatchJobId,
} from "../../../src/services/woocommerce-recovery/woo-initial-dispatch.queue.js";

const mocks = vi.hoisted(() => ({
  getJob: vi.fn(),
  add: vi.fn(),
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
}));

vi.mock("bullmq", () => ({
  Queue: class {
    add = mocks.add;
    getJob = mocks.getJob;
    async close() {}
  },
}));
vi.mock("../../../src/lib/db.js", () => {
  const prisma = { $queryRaw: mocks.queryRaw, $executeRaw: mocks.executeRaw };
  return { default: prisma, prisma };
});
vi.mock("../../../src/lib/redis.js", () => ({ connectionRedis: {} }));

const approvedAt = new Date("2026-12-18T08:06:31Z");
const approval = {
  shopId: "shop-1",
  recoveryId: "recovery-1",
  attemptId: "attempt-1",
  platform: "WOOCOMMERCE",
  approvedAt,
};
const wooJobData = {
  source: "woocommerce",
  recoveryId: approval.recoveryId,
  attemptId: approval.attemptId,
} as const;

beforeEach(async () => {
  await closeManualRecoveryApprovalQueue();
  vi.resetAllMocks();
  mocks.queryRaw.mockResolvedValue([approval]);
});

describe("returning failed manual approvals to the queue", () => {
  it("reopens the exact terminal Woo approval even when the worker clock is behind", async () => {
    const data = { ...wooJobData, approvedAtMs: approvedAt.getTime() };
    mocks.getJob.mockResolvedValue({
      name: WOO_INITIAL_DISPATCH_JOB,
      data,
      finishedOn: approvedAt.getTime() - 6000,
      getState: async () => "failed",
    });

    expect(await reopenFailedManualApprovals(20)).toBeNull();
    expect(mocks.getJob).toHaveBeenCalledExactlyOnceWith(
      wooInitialDispatchJobId(data),
    );
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...parameters] = mocks.executeRaw.mock.calls[0]!;
    const { sql } = Prisma.sql(strings, ...parameters);
    expect(sql).toContain('"manualApprovalGrantedAt" = NULL');
    expect(sql).toContain('r."manualApprovalGrantedAt" = ');
    expect(sql).toContain('FROM whatsapp."Conversation"');
    expect(sql).toContain("m.direction = 'OUTBOUND'");
    expect(sql).toContain("INITIAL_DISPATCH_FAILED");
    expect(parameters).toContain(approval.recoveryId);
    expect(parameters).toContain(approvedAt);
  });

  it.each([
    ["active", 1000],
    ["delayed", 1000],
    ["failed", -1000],
  ] as const)(
    "keeps the approval when the Woo dispatch is %s at offset %i",
    async (state, offset) => {
      mocks.getJob.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
        name: WOO_INITIAL_DISPATCH_JOB,
        data: wooJobData,
        finishedOn: approvedAt.getTime() + offset,
        getState: async () => state,
      });
      await reopenFailedManualApprovals(20);
      expect(mocks.executeRaw).not.toHaveBeenCalled();
    },
  );

  it("ignores a retained failure for an older approval version", async () => {
    const data = { ...wooJobData, approvedAtMs: approvedAt.getTime() - 1 };
    mocks.getJob.mockImplementation(async (id: string) =>
      id === wooInitialDispatchJobId(data)
        ? {
            name: WOO_INITIAL_DISPATCH_JOB,
            data,
            finishedOn: approvedAt.getTime() + 1000,
            getState: async () => "failed",
          }
        : undefined,
    );

    await reopenFailedManualApprovals(20);

    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it("waits for the current manual dispatch even if an older unversioned job failed", async () => {
    const data = { ...wooJobData, approvedAtMs: approvedAt.getTime() };
    mocks.getJob.mockResolvedValueOnce({
      name: WOO_INITIAL_DISPATCH_JOB,
      data,
      getState: async () => "active",
    });

    await reopenFailedManualApprovals(20);

    expect(mocks.getJob).toHaveBeenCalledExactlyOnceWith(wooInitialDispatchJobId(data));
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it("accepts a failed Shopify approval job for the same approval version", async () => {
    mocks.queryRaw.mockResolvedValue([{ ...approval, platform: "SHOPIFY" }]);
    mocks.getJob.mockResolvedValue({
      name: MANUAL_RECOVERY_APPROVED_JOB,
      data: {
        recoveryId: approval.recoveryId,
        shopId: approval.shopId,
        approvedAtMs: approvedAt.getTime(),
      },
      finishedOn: approvedAt.getTime() + 1000,
      getState: async () => "failed",
    });
    await reopenFailedManualApprovals(20);
    expect(mocks.getJob).toHaveBeenCalledExactlyOnceWith(
      manualRecoveryApprovedJobId(approval.recoveryId, approvedAt.getTime()),
    );
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
  });
});
