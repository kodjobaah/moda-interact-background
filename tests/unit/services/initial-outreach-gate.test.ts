import type { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
import { admitInitialOutreach } from "../../../src/services/initial-outreach-gate.service.js";
import { holdForManualApproval } from "../../../src/services/manual-recovery-approval.service.js";

vi.mock("../../../src/services/manual-recovery-approval.service.js", () => ({
  holdForManualApproval: vi.fn(),
}));

const scope = {
  shopId: "shop",
  recoveryId: "recovery",
  outreachAttemptId: "attempt",
};

function transaction({
  approved = false,
  admitted = false,
  eligible = true,
} = {}) {
  const create = vi.fn().mockResolvedValue({});
  const query = vi
    .fn()
    .mockResolvedValueOnce([{ id: scope.shopId }])
    .mockResolvedValueOnce(eligible ? [{ generation: 2, approved }] : [])
    .mockResolvedValueOnce([{ admitted }]);
  return {
    tx: {
      $queryRaw: query,
      checkoutRecoveryStatusHistory: { create },
    } as unknown as Prisma.TransactionClient,
    create,
  };
}

it("keeps an eligible fresh recovery waiting when automatic recovery is off", async () => {
  vi.mocked(holdForManualApproval).mockClear().mockResolvedValueOnce(true);
  const { tx, create } = transaction();
  await expect(admitInitialOutreach(scope, tx)).resolves.toBe(
    "awaiting-approval",
  );
  expect(holdForManualApproval).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
});

it("admits a released recovery even while automatic recovery is off", async () => {
  vi.mocked(holdForManualApproval).mockClear().mockResolvedValue(true);
  const { tx, create } = transaction({ approved: true });
  await expect(admitInitialOutreach(scope, tx)).resolves.toBe("admitted");
  expect(holdForManualApproval).not.toHaveBeenCalled();
  expect(create).toHaveBeenCalledWith({
    data: {
      checkoutRecoveryId: scope.recoveryId,
      fromStatus: "DETECTED",
      toStatus: "DETECTED",
      source: "initial-outreach-gate",
      reason: "manual",
      metadata: { generation: 2, outreachAttemptId: scope.outreachAttemptId },
    },
  });
});

it("keeps an existing decision and rejects an ineligible or superseded recovery", async () => {
  vi.mocked(holdForManualApproval).mockClear();
  const admitted = transaction({ admitted: true });
  await expect(admitInitialOutreach(scope, admitted.tx)).resolves.toBe(
    "admitted",
  );
  expect(admitted.create).not.toHaveBeenCalled();
  const stale = transaction({ eligible: false });
  await expect(admitInitialOutreach(scope, stale.tx)).resolves.toBe(
    "ineligible",
  );
  expect(stale.create).not.toHaveBeenCalled();
  expect(holdForManualApproval).not.toHaveBeenCalled();
});

it("records admission for a new attempt when automatic recovery is enabled", async () => {
  vi.mocked(holdForManualApproval).mockClear().mockResolvedValueOnce(false);
  const { tx, create } = transaction();
  await expect(admitInitialOutreach(scope, tx)).resolves.toBe("admitted");
  expect(holdForManualApproval).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledWith({
    data: expect.objectContaining({ reason: "automatic" }),
  });
});
