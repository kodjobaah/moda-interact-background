import { describe, expect, it } from "vitest";
import {
  InitialPreparationDeferred,
  isRecoverableInitialPreparation,
} from "../../../src/domain/initial-preparation-deferral.js";
import { createRecoveryCapacityResumePreparationSuccessor } from "../../../src/domain/recovery-capacity-resume.js";
import { isTargetedRecoveryWakeup } from "../../../src/services/checkout-recovery/recovery-capacity-resume-maturity.js";

describe("initial preparation deferral", () => {
  it.each([
    "NO_APPROVED_ASSIGNMENT",
    "MEDIA_NOT_READY",
    "PROVIDER_UNAVAILABLE",
  ])(
    "reconsiders %s after a delay without granting provider permission",
    (reason) => {
      const now = new Date("2026-12-04T12:00:00Z");
      const held = new InitialPreparationDeferred(reason, now);
      expect(held.reason).toBe(reason);
      expect(held.dueAtMs).toBe(now.getTime() + 300_000);
    },
  );

  it.each([
    "RECOVERY_UNAVAILABLE",
    "CHECKOUT_UNAVAILABLE",
    "IDENTITY_MISMATCH",
    "INITIAL_EVALUATION_MISMATCH",
    "INITIAL_FALLBACK_INVALID_ATTEMPT",
    "INITIAL_FALLBACK_INELIGIBLE_RECOVERY",
    "INITIAL_FALLBACK_PROVIDER_OUTCOME_UNCERTAIN",
    "LOCAL_NO_CONTACT",
    "CONSENT_BLOCKED",
    "131049",
    "unknown",
  ])("never classifies %s as preparation retry", (reason) => {
    expect(isRecoverableInitialPreparation(reason)).toBe(false);
    expect(() => new InitialPreparationDeferred(reason)).toThrow();
  });

  it("generates a targeted successor distinct from the active job", () => {
    const first = createRecoveryCapacityResumePreparationSuccessor({
      shopId: "shop",
      recoveryId: "recovery",
      currentTrigger: "repair",
      dueAtMs: 123,
    });
    const second = createRecoveryCapacityResumePreparationSuccessor({
      shopId: "shop",
      recoveryId: "recovery",
      currentTrigger: first.trigger,
      dueAtMs: 123,
    });
    expect(second.trigger).not.toBe(first.trigger);
    expect(isTargetedRecoveryWakeup(first.trigger, "recovery")).toBe(true);
    expect(isTargetedRecoveryWakeup(first.trigger, "other")).toBe(false);
  });
});
