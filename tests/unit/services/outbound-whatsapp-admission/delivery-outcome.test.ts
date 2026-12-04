import { describe, expect, it } from "vitest";
import {
  acceptedOutcome,
  classifyProviderFailure,
  classifyRefusal,
  receiptFailureOutcome,
  suppressed,
} from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/delivery-outcome.js";

function providerRejection(providerCode?: string) {
  return Object.assign(new Error("provider rejection"), {
    name: "WhatsAppServiceError",
    code: "provider-rejected",
    providerCode,
  });
}

describe("delivery outcome classification", () => {
  it.each([
    ["local-no-contact", "PROHIBITED", "DO_NOT_SEND_CURRENT_REQUEST"],
    ["woo-local-no-contact", "PROHIBITED", "DO_NOT_SEND_CURRENT_REQUEST"],
    ["stored-consent-denied", "PROHIBITED", "DO_NOT_SEND_CURRENT_REQUEST"],
    ["terminal-recovery", "SUPERSEDED", "CLOSE_OR_TRANSFER_STALE_REQUEST"],
    ["stale-inbound-version", "SUPERSEDED", "CLOSE_OR_TRANSFER_STALE_REQUEST"],
    ["sender-assignment-unavailable", "DEFERRED", "RESUME_WHEN_ELIGIBLE"],
    ["recipient-retry-cooldown", "DEFERRED", "RESUME_WHEN_ELIGIBLE"],
    ["initial-funding-deferred", "DEFERRED", "RESUME_WHEN_ELIGIBLE"],
    ["stored-consent-unavailable", "DEFERRED", "RESUME_WHEN_ELIGIBLE"],
    ["TEMPLATE_PROVIDER_STATUS_STALE", "DEFERRED", "RESUME_WHEN_ELIGIBLE"],
    ["brand-media-stale", "REPREPARE", "REPREPARE_CONTENT"],
    ["TEMPLATE_REGISTRATION_UNAVAILABLE", "REPREPARE", "REPREPARE_CONTENT"],
    ["automated_template_invalid_media", "REPREPARE", "REPREPARE_CONTENT"],
    [
      "woo-recovery-terminal-or-mismatched",
      "REPAIR_REQUIRED",
      "REPAIR_OR_REVIEW",
    ],
    ["unrecognised-reason", "REPAIR_REQUIRED", "REPAIR_OR_REVIEW"],
  ])(
    "classifies %s without erasing the reason",
    (reason, disposition, nextAction) => {
      expect(classifyRefusal(reason!, "final_permit")).toEqual({
        disposition,
        nextAction,
        reasonCode: reason,
        providerDispatchState: "NOT_DISPATCHED",
        stage: "final_permit",
      });
    },
  );

  it.each([
    "already-admitted-or-sent",
    "duplicate",
    "PREPARATION_WRITE_REFUSED",
    "MULTIPART_OUTCOME_FAILED",
    "MULTIPART_OUTCOME_CANCELLED",
  ])("does not infer non-delivery from %s", (reason) => {
    expect(classifyRefusal(reason, "final_permit")).toMatchObject({
      disposition: "RECONCILE",
      providerDispatchState: "UNKNOWN",
      nextAction: "RECONCILE_EXISTING_EVIDENCE",
    });
  });

  it.each([
    ["131049", "DEFERRED"],
    ["131056", "DEFERRED"],
    ["131016", "DEFERRED"],
    ["190", "REPAIR_REQUIRED"],
    ["131026", "PROHIBITED"],
    ["131050", "PROHIBITED"],
    ["999999", "REPAIR_REQUIRED"],
  ])("describes a definitive provider rejection %s", (code, disposition) => {
    expect(classifyProviderFailure(providerRejection(code))).toMatchObject({
      disposition,
      providerCode: code,
      providerDispatchState: "REJECTED",
      reasonCode: "provider-rejected",
    });
  });

  it("does not infer a retry from a missing or untrusted provider code", () => {
    for (const code of [undefined, "Bearer unsafe credential"]) {
      const outcome = classifyProviderFailure(providerRejection(code));
      expect(outcome.disposition).toBe("REPAIR_REQUIRED");
      expect(outcome).not.toHaveProperty("providerCode");
    }
  });

  it("distinguishes configuration from an uncertain provider outcome", () => {
    const error = Object.assign(new Error("sender configuration missing"), {
      name: "WhatsAppServiceError",
      code: "configuration-missing",
    });
    expect(classifyProviderFailure(error)).toMatchObject({
      disposition: "REPAIR_REQUIRED",
      providerDispatchState: "NOT_DISPATCHED",
    });
    expect(classifyProviderFailure(new Error("timeout"))).toMatchObject({
      disposition: "RECONCILE",
      providerDispatchState: "UNKNOWN",
    });
    expect(
      classifyProviderFailure(
        Object.assign(error, { code: "invalid-provider-response" }),
      ),
    ).toMatchObject({
      disposition: "RECONCILE",
      reasonCode: "invalid-provider-response",
      providerDispatchState: "UNKNOWN",
    });
  });

  it("preserves legacy suppression and original moderation evidence", () => {
    expect(
      suppressed(
        "conversation-invalid",
        "MODERATION_BLOCKED",
        "moderation",
        "POLICY_DENIED",
      ),
    ).toMatchObject({
      kind: "suppressed",
      reason: "conversation-invalid",
      deliveryOutcome: {
        disposition: "PROHIBITED",
        sourceReasonCode: "POLICY_DENIED",
      },
    });
  });

  it("distinguishes acceptance from receipt-persistence failure and delivery", () => {
    expect(acceptedOutcome()).toMatchObject({
      disposition: "ACCEPTED",
      nextAction: "TRACK_RECEIPTS",
      providerDispatchState: "ACCEPTED",
    });
    expect(receiptFailureOutcome()).toMatchObject({
      disposition: "RECONCILE",
      nextAction: "RECONCILE_EXISTING_EVIDENCE",
      providerDispatchState: "ACCEPTED",
    });
  });
});
