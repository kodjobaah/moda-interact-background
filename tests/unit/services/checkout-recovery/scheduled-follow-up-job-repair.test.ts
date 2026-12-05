import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../src/lib/db.js", () => ({ default: {} }));
vi.mock(
  "../../../../src/services/recovery-outreach-follow-up.service.js",
  () => ({ recoveryOutreachFollowUpService: {} }),
);
vi.mock(
  "../../../../src/services/recovery-conversation/recovery-stored-consent.service.js",
  () => ({ recoveryStoredConsentService: {} }),
);
vi.mock(
  "../../../../src/services/shop-execution-eligibility.service.js",
  () => ({ shopExecutionEligibilityService: {} }),
);
vi.mock(
  "../../../../src/services/checkout-recovery/recovery-recipient-suppression-admission.service.js",
  () => ({ recoveryRecipientSuppressionAdmissionService: {} }),
);
vi.mock(
  "../../../../src/services/recovery-allowance/prepared-scheduled-follow-up.js",
  () => ({ isPreparedScheduledFollowUpRepairable: vi.fn() }),
);
import { ScheduledFollowUpJobRepair } from "../../../../src/services/checkout-recovery/scheduled-follow-up-job-repair.js";

const now = new Date("2026-12-05T01:00:00Z");
const candidate = {
  id: "initial-1",
  recoveryId: "recovery-1",
  shopId: "shop-1",
  recipient: "15551234567",
  followUpDueAt: new Date("2026-12-05T00:59:00Z"),
  lastExternalActivityAt: new Date("2026-12-04T00:00:00Z"),
};
const input = { limit: 2, checkoutRecoveryLifetimeDays: 21, now };

function harness() {
  const db = { $queryRaw: vi.fn().mockResolvedValue([candidate]) };
  const queue = { repairScheduled: vi.fn().mockResolvedValue("scheduled") };
  const consent = {
    preflight: vi.fn().mockResolvedValue({ kind: "allowed", snapshot: null }),
  };
  const execution = { isShopExecutionActive: vi.fn().mockResolvedValue(true) };
  const suppression = {
    evaluate: vi.fn().mockResolvedValue({ kind: "allowed" }),
  };
  const log = { error: vi.fn() };
  const recipientWindow = vi.fn().mockResolvedValue({ kind: "ready" });
  const preparedProof = vi.fn().mockResolvedValue(true);
  const service = new ScheduledFollowUpJobRepair(
    db as never,
    queue,
    consent,
    execution,
    suppression,
    log,
    recipientWindow,
    preparedProof,
  );
  return {
    db,
    queue,
    consent,
    execution,
    suppression,
    log,
    recipientWindow,
    preparedProof,
    service,
  };
}

describe("Durable scheduled follow-up discovery", () => {
  beforeEach(() => vi.resetAllMocks());
  it("discovers both no-response states and reuses the persisted due time", async () => {
    const h = harness();
    expect(await h.service.runPage(input)).toMatchObject({
      scanned: 1,
      scheduled: 1,
      errors: 0,
    });
    expect(h.queue.repairScheduled).toHaveBeenCalledWith(
      { checkoutRecoveryId: candidate.recoveryId, sequence: 2 },
      candidate.followUpDueAt,
    );
    expect(h.preparedProof).not.toHaveBeenCalled();
    const sql = h.db.$queryRaw.mock.calls[0]![0].join(" ");
    for (const condition of [
      "'WAITING_FOR_RESPONSE','NO_RESPONSE'",
      "newer.generation>recovery.generation",
      "retry.sequence>=3",
      'followup."outboundMessageId" IS NULL',
      'block."repairDeadlineAt"',
      "block.\"fundingKind\"='FOLLOW_UP'",
      'inbound."createdAt">=initial."sentAt"',
    ])
      expect(sql).toContain(condition);
  });

  it.each([true, false])(
    "requires exact prepared evidence before repairing a job (%s)",
    async (proven) => {
      const h = harness();
      h.db.$queryRaw.mockResolvedValue([
        {
          ...candidate,
          preparedAttemptId: "attempt-2",
          conversationId: "conversation-1",
          controlRevision: 3,
        },
      ]);
      h.preparedProof.mockResolvedValue(proven);
      expect(await h.service.runPage(input)).toMatchObject({
        scanned: 1,
        scheduled: proven ? 1 : 0,
        skipped: proven ? 0 : 1,
      });
      expect(h.preparedProof).toHaveBeenCalledWith(
        {
          shopId: candidate.shopId,
          recoveryId: candidate.recoveryId,
          recipient: candidate.recipient,
          conversationId: "conversation-1",
          attemptId: "attempt-2",
          expectedControlRevision: 3,
        },
        h.db,
        now,
      );
      expect(h.queue.repairScheduled).toHaveBeenCalledTimes(proven ? 1 : 0);
    },
  );

  it.each([
    "expiry",
    "execution",
    "consent",
    "suppression",
    "marketing cooldown",
  ])("does not schedule a candidate blocked by %s", async (condition) => {
    const h = harness();
    if (condition === "expiry")
      h.db.$queryRaw.mockResolvedValue([
        { ...candidate, lastExternalActivityAt: new Date("2026-01-01") },
      ]);
    if (condition === "execution")
      h.execution.isShopExecutionActive.mockResolvedValue(false);
    if (condition === "consent")
      h.consent.preflight.mockResolvedValue({
        kind: "denied",
        reason: "stored-consent-denied",
      });
    if (condition === "suppression")
      h.suppression.evaluate.mockResolvedValue({
        kind: "suppressed",
        until: new Date(now.getTime() + 60_000),
      });
    if (condition === "marketing cooldown")
      h.recipientWindow.mockResolvedValue({
        kind: "held",
        reason: "recipient-retry-cooldown",
      });
    expect(await h.service.runPage(input)).toMatchObject({
      scanned: 1,
      skipped: 1,
      scheduled: 0,
    });
    expect(h.queue.repairScheduled).not.toHaveBeenCalled();
  });

  it("advances the cursor past failures and retains the original diagnostic", async () => {
    const h = harness();
    h.db.$queryRaw
      .mockResolvedValueOnce([
        candidate,
        { ...candidate, id: "initial-2", recoveryId: "recovery-2" },
      ])
      .mockResolvedValueOnce([]);
    h.queue.repairScheduled.mockRejectedValueOnce(
      new Error("Redis test failure"),
    );
    expect(await h.service.runPage(input)).toMatchObject({
      scanned: 2,
      scheduled: 1,
      errors: 1,
    });
    expect(h.log.error).toHaveBeenCalledWith(
      "recovery.follow_up.job_repair_failed",
      expect.objectContaining({
        recoveryId: "recovery-1",
        sourceError: expect.objectContaining({ message: "Redis test failure" }),
      }),
    );
    await h.service.runPage(input);
    expect(h.db.$queryRaw.mock.calls[1]).toContain("initial-2");
    await h.service.runPage(input);
    expect(h.db.$queryRaw.mock.calls[2]).toContain(null);
  });

  it.each([0, -1, 251, 1.5])("rejects invalid page size %s", async (limit) => {
    const h = harness();
    await expect(h.service.runPage({ ...input, limit })).rejects.toThrow(
      "Invalid scheduled follow-up repair page",
    );
    expect(h.db.$queryRaw).not.toHaveBeenCalled();
  });
});
