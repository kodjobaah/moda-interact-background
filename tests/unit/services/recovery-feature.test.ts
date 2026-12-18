import { expect, it, vi } from "vitest";
import type { EffectiveBillingPolicy } from "../../../src/services/effective-billing-policy.service.js";
import { hasInitialOutreachAdmission } from "../../../src/services/initial-outreach-gate.service.js";
import { recoveryFundingFeatureEnabled } from "../../../src/services/recovery-billing/recovery-feature.js";

vi.mock("../../../src/services/initial-outreach-gate.service.js", () => ({
  hasInitialOutreachAdmission: vi.fn(),
}));

it("honours the recorded admission with automatic recovery off, while keeping plan and retry checks", async () => {
  const policy = {
    checkoutRecoveryOffered: true,
    features: new Set<string>(),
  } as EffectiveBillingPolicy;
  const scope = {
    shopId: "shop",
    recoveryId: "recovery",
    outreachAttemptId: "attempt",
  };
  vi.mocked(hasInitialOutreachAdmission).mockResolvedValue(true);
  await expect(
    recoveryFundingFeatureEnabled(policy, scope, true),
  ).resolves.toBe(true);
  await expect(
    recoveryFundingFeatureEnabled(policy, scope, false),
  ).resolves.toBe(false);
  await expect(
    recoveryFundingFeatureEnabled(
      { ...policy, checkoutRecoveryOffered: false },
      scope,
      true,
    ),
  ).resolves.toBe(false);
});
