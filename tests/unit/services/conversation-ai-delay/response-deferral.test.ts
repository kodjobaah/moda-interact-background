import { describe, expect, it } from "vitest";
import { agentResponseRetryDisposition } from "../../../../src/services/conversation-ai-delay/response-deferral.js";
import type { OutboundAdmissionResult } from "../../../../src/services/outbound-whatsapp-admission/outbound-whatsapp-admission.types.js";

const suppression = (
  stage: string,
  disposition: string,
  reasonCode: string,
  providerDispatchState = "NOT_DISPATCHED",
) =>
  ({
    kind: "suppressed",
    reason: "conversation-invalid",
    deliveryOutcome: { stage, disposition, reasonCode, providerDispatchState },
  }) as OutboundAdmissionResult;

describe("bounded AI response deferral policy", () => {
  it.each([
    ["eligibility", "DEFERRED", "SYNC_ERROR"],
    ["eligibility", "DEFERRED", "SUBSCRIPTION_FROZEN"],
    ["moderation", "DEFERRED", "MODERATION_RETRY"],
    ["moderation", "REPREPARE", "MODERATION_ALLOWANCE_STALE"],
    ["final_permit", "DEFERRED", "sender-assignment-unavailable"],
    ["final_permit", "DEFERRED", "recipient-suppressed"],
    ["final_permit", "DEFERRED", "allowance-funding-unavailable"],
  ])(
    "defers %s / %s / %s only before dispatch",
    (stage, disposition, reasonCode) => {
      expect(
        agentResponseRetryDisposition(
          suppression(stage, disposition, reasonCode),
          false,
        ),
      ).toBe("deferred");
      expect(
        agentResponseRetryDisposition(
          suppression(stage, disposition, reasonCode, "UNKNOWN"),
          false,
        ),
      ).toBeNull();
      expect(
        agentResponseRetryDisposition(
          suppression(stage, disposition, reasonCode),
          true,
        ),
      ).toBeNull();
    },
  );
  it.each([
    ["moderation", "PROHIBITED", "MODERATION_BLOCKED"],
    ["final_permit", "PROHIBITED", "LOCAL_NO_CONTACT"],
    ["final_permit", "SUPERSEDED", "conversation-invalid"],
    ["final_permit", "DEFERRED", "unrecognised-reason"],
  ])(
    "does not broaden eligibility for %s / %s / %s",
    (stage, disposition, reasonCode) => {
      expect(
        agentResponseRetryDisposition(
          suppression(stage, disposition, reasonCode),
          false,
        ),
      ).toBeNull();
    },
  );
  it("preserves existing immediate capacity continuation", () => {
    expect(
      agentResponseRetryDisposition(
        { kind: "suppressed", reason: "allowance-capacity-reopened" },
        false,
      ),
    ).toBe("immediate");
  });
});
