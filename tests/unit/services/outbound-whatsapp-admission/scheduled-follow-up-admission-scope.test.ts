import { afterEach, describe, expect, it, vi } from "vitest";
import type { OutboundAdmissionResult } from "../../../../src/services/outbound-whatsapp-admission.service.js";
import { OutboundMessageDeliveryService } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery.service.js";
import { inspectPreparedScheduledFollowUp } from "../../../../src/services/recovery-allowance/prepared-scheduled-follow-up.js";
import type { PreparedScheduledFollowUpEvidence } from "../../../../src/services/recovery-allowance/prepared-scheduled-follow-up.js";
import {
  admissionHarness,
  baseAdmissionInput,
} from "./outbound-admission.test-support.js";

vi.mock(
  "../../../../src/services/recovery-allowance/prepared-scheduled-follow-up.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../../src/services/recovery-allowance/prepared-scheduled-follow-up.js")
    >()),
    inspectPreparedScheduledFollowUp: vi.fn(),
  }),
);

const scope = {
  recoveryId: "recovery-1",
  attemptId: "attempt-2",
  sourceKey: "funding-2",
};
const input = {
  ...baseAdmissionInput,
  senderType: "AUTOMATION" as const,
  idempotencyKey: `recovery-outreach:${scope.attemptId}`,
  recoveryCreditSourceKey: scope.sourceKey,
  expectedControlRevision: 4,
  to: "+15551234567",
  templateName: "follow_up",
  languageCode: "en",
  scheduledFollowUp: scope,
  templateRegistration: {
    purpose: "FOLLOW_UP_NO_OFFER",
  } as NonNullable<
    Parameters<
      ReturnType<typeof admissionHarness>["facade"]["sendTemplate"]
    >[0]["templateRegistration"]
  >,
};
const proofInput = {
  shopId: input.shopId,
  conversationId: input.conversationId,
  ...scope,
  recipient: input.to,
  expectedControlRevision: input.expectedControlRevision,
  messageId: "message-2",
};
const reservation = {
  kind: "admitted",
  shopId: input.shopId,
  conversationId: input.conversationId,
  messageId: proofInput.messageId,
  terminal: false,
} as const;

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(inspectPreparedScheduledFollowUp).mockReset();
});

describe("Scheduled follow-up reservation billing scope", () => {
  it.each(["general", "recovery"] as const)(
    "requires the same recovery proof and delivery path for %s billing",
    async (executionScope) => {
      const { facade } = admissionHarness();
      const reserve = vi.spyOn(facade, "reserve").mockResolvedValue({
        ...reservation,
        executionScope,
      });
      const cleanup = vi.spyOn(facade, "failPrepared").mockResolvedValue();
      // This port proves the real persisted funding/ownership lineage in
      // integration tests. Its billing payload is not consumed by the facade.
      vi.mocked(inspectPreparedScheduledFollowUp).mockResolvedValue({
        kind: "ready",
        messageId: reservation.messageId,
        blockId: "block-2",
        admission: { sourceKey: scope.sourceKey } as Extract<
          PreparedScheduledFollowUpEvidence,
          { kind: "ready" }
        >["admission"],
      });
      const admitted = { ...reservation, executionScope: "recovery" } as const;
      const send = vi
        .spyOn(OutboundMessageDeliveryService.prototype, "sendPreparedTemplate")
        .mockResolvedValue(admitted);
      expect(await facade.sendTemplate(input)).toEqual(admitted);
      expect(reserve).toHaveBeenCalledOnce();
      expect(inspectPreparedScheduledFollowUp).toHaveBeenCalledExactlyOnceWith(
        proofInput,
        expect.anything(),
      );
      expect(send).toHaveBeenCalledExactlyOnceWith(admitted, input);
      expect(cleanup).not.toHaveBeenCalled();
    },
  );

  it.each(["general", "recovery"] as const)(
    "does not deliver or clean up held evidence from %s billing",
    async (executionScope) => {
      const { facade } = admissionHarness();
      vi.spyOn(facade, "reserve").mockResolvedValue({
        ...reservation,
        executionScope,
      });
      const cleanup = vi.spyOn(facade, "failPrepared").mockResolvedValue();
      vi.mocked(inspectPreparedScheduledFollowUp).mockResolvedValue({
        kind: "held",
        reason: "scheduled-follow-up-owner-changed",
      });
      const send = vi.spyOn(
        OutboundMessageDeliveryService.prototype,
        "sendPreparedTemplate",
      );
      expect(await facade.sendTemplate(input)).toMatchObject({
        kind: "suppressed",
        deliveryOutcome: { reasonCode: "scheduled-follow-up-owner-changed" },
      });
      expect(inspectPreparedScheduledFollowUp).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
    },
  );

  it.each([
    { ...reservation, terminal: true, executionScope: "general" as const },
    reservation,
  ] satisfies OutboundAdmissionResult[])(
    "rejects terminal or missing billing scope before recovery delivery",
    async (result) => {
      const { facade } = admissionHarness();
      vi.spyOn(facade, "reserve").mockResolvedValue(result);
      const cleanup = vi.spyOn(facade, "failPrepared").mockResolvedValue();
      const send = vi.spyOn(
        OutboundMessageDeliveryService.prototype,
        "sendPreparedTemplate",
      );
      expect(await facade.sendTemplate(input)).toMatchObject({
        kind: "suppressed",
        deliveryOutcome: { reasonCode: "SCHEDULED_FOLLOW_UP_SCOPE_INVALID" },
      });
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(reservation.messageId);
      expect(inspectPreparedScheduledFollowUp).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );
});
