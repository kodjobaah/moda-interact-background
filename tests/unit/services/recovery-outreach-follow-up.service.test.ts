import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queue: { add: vi.fn(), getJob: vi.fn(), close: vi.fn() },
}));
vi.mock("bullmq", () => ({
  Queue: class {
    constructor() {
      return mocks.queue;
    }
  },
}));
vi.mock("../../../src/lib/redis.js", () => ({ connectionRedis: {} }));
import { recoveryOutreachFollowUpService } from "../../../src/services/recovery-outreach-follow-up.service.js";
import {
  createRecoveryOutreachFollowUpJobId,
  RECOVERY_OUTREACH_FOLLOW_UP_JOB,
} from "../../../src/domain/recovery-outreach-follow-up.js";

const data = { checkoutRecoveryId: "recovery-1", sequence: 2 as const };
const dueAt = new Date("2026-10-01T00:00:00Z");
const jobId = createRecoveryOutreachFollowUpJobId(data, dueAt);

function existing(state: string) {
  const job = {
    name: RECOVERY_OUTREACH_FOLLOW_UP_JOB,
    data,
    getState: vi.fn(async () => state),
    retry: vi.fn(async () => {}),
  };
  mocks.queue.getJob.mockResolvedValue(job);
  return job;
}

describe("Scheduled follow-up job repair", () => {
  beforeEach(() => vi.resetAllMocks());

  it("recreates only the canonical missing job", async () => {
    mocks.queue.getJob.mockResolvedValue(undefined);
    expect(
      await recoveryOutreachFollowUpService.repairScheduled(data, dueAt),
    ).toBe("scheduled");
    expect(mocks.queue.getJob).toHaveBeenCalledWith(jobId);
    expect(mocks.queue.add).toHaveBeenCalledWith(
      RECOVERY_OUTREACH_FOLLOW_UP_JOB,
      data,
      expect.objectContaining({ jobId }),
    );
  });

  it.each(["active", "waiting", "delayed", "completed", "unknown"])(
    "retains a %s job without changing its delay or outcome",
    async (state) => {
      const job = existing(state);
      expect(
        await recoveryOutreachFollowUpService.repairScheduled(data, dueAt),
      ).toBe("retained");
      expect(job.retry).not.toHaveBeenCalled();
      expect(mocks.queue.add).not.toHaveBeenCalled();
    },
  );

  it("redrives a failed job without creating another job", async () => {
    const job = existing("failed");
    expect(
      await recoveryOutreachFollowUpService.repairScheduled(data, dueAt),
    ).toBe("retried");
    expect(job.retry).toHaveBeenCalledWith("failed", {
      resetAttemptsMade: true,
      resetAttemptsStarted: true,
    });
    expect(mocks.queue.add).not.toHaveBeenCalled();
  });

  it("preserves an already redriven job during a concurrent retry", async () => {
    const job = existing("failed");
    job.retry.mockRejectedValueOnce(new Error("concurrent retry"));
    job.getState
      .mockResolvedValueOnce("failed")
      .mockResolvedValueOnce("waiting");
    expect(
      await recoveryOutreachFollowUpService.repairScheduled(data, dueAt),
    ).toBe("retained");
  });

  it("propagates the original error if the retry remains failed", async () => {
    const job = existing("failed");
    const error = new Error("Redis unavailable");
    job.retry.mockRejectedValueOnce(error);
    await expect(
      recoveryOutreachFollowUpService.repairScheduled(data, dueAt),
    ).rejects.toBe(error);
  });

  it("refuses an existing job with a different payload", async () => {
    const job = existing("failed");
    job.data = { ...data, checkoutRecoveryId: "other-recovery" };
    await expect(
      recoveryOutreachFollowUpService.repairScheduled(data, dueAt),
    ).rejects.toThrow("Scheduled follow-up job identity mismatch");
    expect(job.retry).not.toHaveBeenCalled();
    expect(mocks.queue.add).not.toHaveBeenCalled();
  });
});
