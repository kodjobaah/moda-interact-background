import { describe, expect, it } from "vitest";
import {
  InitialPreparationDeferred,
  isRecoverableInitialPreparation,
  isOriginalInitialTemplatePermitDeferral,
  isOriginalInitialPreparationOutcome,
} from "../../../src/domain/initial-preparation-deferral.js";
import { createRecoveryCapacityResumePreparationSuccessor } from "../../../src/domain/recovery-capacity-resume.js";
import { isTargetedRecoveryWakeup } from "../../../src/services/checkout-recovery/recovery-capacity-resume-maturity.js";

describe("initial preparation deferral", () => {
  it.each([
    "NO_APPROVED_ASSIGNMENT",
    "MEDIA_NOT_READY",
    "PROVIDER_UNAVAILABLE",
    "OUTREACH_EVALUATION_PROVIDER_UNAVAILABLE",
    "OUTREACH_EVALUATION_DEADLINE",
    "OUTREACH_EVALUATION_BUDGET_EXHAUSTED",
    "OUTREACH_EVALUATION_CURRENT_FACTS_CHANGED",
  ])(
    "reconsiders %s after a delay without granting provider permission",
    (reason) => {
      const now = new Date("2026-12-04T12:00:00Z");
      const held = new InitialPreparationDeferred(reason, 300_000, now);
      expect(held.reason).toBe(reason);
      expect(held.dueAtMs).toBe(now.getTime() + 300_000);
    },
  );

  it.each([
    "RECOVERY_UNAVAILABLE",
    "CHECKOUT_UNAVAILABLE",
    "IDENTITY_MISMATCH",
    "OUTREACH_EVALUATION_PROVIDER_UNAVAILABLE_NON_RETRYABLE",
    "OUTREACH_EVALUATION_DENIED",
    "OUTREACH_EVALUATION_CANCELLED",
    "OUTREACH_EVALUATION_IDENTITY_MISMATCH",
    "OUTREACH_EVALUATION_INVALID_RESULT",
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
    expect(() => new InitialPreparationDeferred(reason, 300_000)).toThrow();
  });

  it.each([
    "TEMPLATE_REGISTRATION_UNAVAILABLE",
    "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
    "TEMPLATE_PROVIDER_STATUS_STALE",
    "sender-assignment-unavailable",
    "recipient-suppressed",
    "checkout-lifetime-policy-unavailable",
  ])(
    "preserves only original initial template permit refusals: %s",
    (reason) => {
      const deliveryOutcome = {
        stage: "final_permit",
        providerDispatchState: "NOT_DISPATCHED",
        reasonCode: reason,
      };
      const result = { reason, deliveryOutcome };
      expect(isOriginalInitialTemplatePermitDeferral(reason, "attempt-1")).toBe(
        true,
      );
      expect(isOriginalInitialPreparationOutcome(result, "attempt-1")).toBe(
        true,
      );
      expect(isOriginalInitialPreparationOutcome(result, "retry_1")).toBe(
        false,
      );
      expect(isOriginalInitialPreparationOutcome({ reason }, "attempt-1")).toBe(
        false,
      );
      expect(
        isOriginalInitialPreparationOutcome(
          {
            reason,
            deliveryOutcome: { ...deliveryOutcome, stage: "preparation" },
          },
          "attempt-1",
        ),
      ).toBe(false);
      expect(
        isOriginalInitialPreparationOutcome(
          {
            reason,
            deliveryOutcome: {
              ...deliveryOutcome,
              providerDispatchState: "UNKNOWN",
            },
          },
          "attempt-1",
        ),
      ).toBe(false);
      expect(
        isOriginalInitialPreparationOutcome(
          {
            reason,
            deliveryOutcome: {
              ...deliveryOutcome,
              reasonCode: "local-no-contact",
            },
          },
          "attempt-1",
        ),
      ).toBe(false);
      expect(new InitialPreparationDeferred(reason, 300_000).reason).toBe(
        reason,
      );
    },
  );

  it("defers a stale offer without treating other admission denials as template deferrals", () => {
    expect(
      new InitialPreparationDeferred(
        "OFFER_SOURCE_CHANGED_BEFORE_PERMIT",
        300_000,
      ).reason,
    ).toBe("OFFER_SOURCE_CHANGED_BEFORE_PERMIT");
    for (const reason of [
      "local-no-contact",
      "stored-consent-denied",
      "stored-consent-revision-changed",
      "woo-consent-changed",
      "MODERATION_BLOCKED",
      "MODERATION_REVIEW_REQUIRED",
      "initial-credit-unavailable",
      "woo-recovery-credit-not-reserved",
      "terminal-recovery",
      "already-admitted-or-sent",
      "recipient-retry-cooldown",
      "normal-cap-reached",
      "TEMPLATE_REGISTRATION_IDENTITY_MISMATCH",
    ]) {
      expect(isOriginalInitialTemplatePermitDeferral(reason, "attempt-1")).toBe(
        false,
      );
    }
  });

  it("retains only the exact original initial stale moderation outcome", () => {
    const reason = "MODERATION_ALLOWANCE_STALE";
    const result = {
      reason,
      deliveryOutcome: {
        reasonCode: reason,
        stage: "moderation",
        providerDispatchState: "NOT_DISPATCHED",
      },
    };
    expect(isOriginalInitialPreparationOutcome(result, "attempt-1")).toBe(true);
    expect(isOriginalInitialPreparationOutcome(result, "retry_1")).toBe(false);
    expect(
      isOriginalInitialPreparationOutcome(
        { ...result, reason: "conversation-invalid" },
        "attempt-1",
      ),
    ).toBe(false);
    expect(
      isOriginalInitialPreparationOutcome(
        {
          ...result,
          deliveryOutcome: { ...result.deliveryOutcome, stage: "final_permit" },
        },
        "attempt-1",
      ),
    ).toBe(false);
    for (const denied of ["MODERATION_BLOCKED", "MODERATION_REVIEW_REQUIRED"]) {
      expect(
        isOriginalInitialPreparationOutcome(
          {
            reason: denied,
            deliveryOutcome: { ...result.deliveryOutcome, reasonCode: denied },
          },
          "attempt-1",
        ),
      ).toBe(false);
    }
    expect(new InitialPreparationDeferred(reason, 300_000).reason).toBe(reason);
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
