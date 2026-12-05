import { describe, expect, it, vi } from "vitest";
import { DELIVERY_CONTINUITY_DEFAULTS } from "../../../../src/services/platform-configuration/delivery-continuity-policy.js";

const mocks = vi.hoisted(() => ({ readDeliveryContinuityPolicy: vi.fn() }));
vi.mock(
  "../../../../src/services/platform-configuration/consumers.js",
  () => mocks,
);

import {
  configuredInitialPreparationDeferral,
  configuredScheduledFollowUpDeferral,
} from "../../../../src/services/platform-configuration/delivery-continuity.js";

describe("configured recovery delivery continuity", () => {
  it("honours saved initial and follow-up retry intervals rather than fixed defaults", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
      mocks.readDeliveryContinuityPolicy
        .mockResolvedValueOnce({
          ...DELIVERY_CONTINUITY_DEFAULTS,
          initialPreparationRetryDelayMs: 42_000,
        })
        .mockResolvedValueOnce({
          ...DELIVERY_CONTINUITY_DEFAULTS,
          scheduledFollowUpRetryDelayMs: 180_000,
        });
      expect(
        (await configuredInitialPreparationDeferral("NO_APPROVED_ASSIGNMENT"))
          .dueAtMs,
      ).toBe(Date.now() + 42_000);
      expect(
        await configuredScheduledFollowUpDeferral(
          "capacity",
          "capacity-exhausted",
        ),
      ).toEqual({
        kind: "follow-up-deferred",
        stage: "capacity",
        reason: "capacity-exhausted",
        dueAtMs: Date.now() + 180_000,
      });
      expect(mocks.readDeliveryContinuityPolicy).toHaveBeenCalledTimes(2);
      expect(
        await configuredScheduledFollowUpDeferral(
          "prepared",
          "LOCAL_NO_CONTACT",
        ),
      ).toBeNull();
      expect(mocks.readDeliveryContinuityPolicy).toHaveBeenCalledTimes(2);
    } finally {
      mocks.readDeliveryContinuityPolicy.mockReset();
      vi.useRealTimers();
    }
  });

  it("propagates invalid or unavailable policy rather than silently using an old constant", async () => {
    const error = new Error("configuration unavailable");
    mocks.readDeliveryContinuityPolicy.mockRejectedValueOnce(error);
    await expect(
      configuredInitialPreparationDeferral("NO_APPROVED_ASSIGNMENT"),
    ).rejects.toBe(error);
    mocks.readDeliveryContinuityPolicy.mockRejectedValueOnce(error);
    await expect(
      configuredScheduledFollowUpDeferral("capacity", "capacity-exhausted"),
    ).rejects.toBe(error);
  });
});
