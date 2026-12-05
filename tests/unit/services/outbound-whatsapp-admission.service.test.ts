vi.mock(
  "../../../src/services/recovery-sender-pool/dispatch-sender.js",
  () => ({
    readDispatchSenderSnapshot: async () => ({
      rowId: "fixture-config",
      version: 1,
      environment: "test",
      providerAccountId: "waba-1",
      providerPhoneNumberId: "phone-1",
    }),
    checkDispatchSender: async () => ({
      providerAccountId: "waba-1",
      providerPhoneNumberId: "phone-1",
    }),
    readRecoveryDispatchSender: async () => ({
      providerAccountId: "waba-1",
      providerPhoneNumberId: "phone-1",
    }),
  }),
);
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  TERMINAL_MESSAGE,
  runCommerceAgentAfterAdmission,
} from "../../../src/services/outbound-whatsapp-admission.service.js";
import { EffectiveBillingPolicyError } from "../../../src/services/effective-billing-policy.service.js";
import {
  admissionHarness,
  baseAdmissionInput,
} from "./outbound-whatsapp-admission/outbound-admission.test-support.js";

const textInput = {
  ...baseAdmissionInput,
  to: "+15551234567",
  text: "Hello",
};

describe("OutboundWhatsAppAdmissionService", () => {
  it("keeps low-level WhatsApp transport imports inside the admission boundary", () => {
    for (const relativePath of [
      "src/workers/whatsapp.worker.ts",
      "src/services/checkout-recovery.service.ts",
    ]) {
      const source = readFileSync(resolve(process.cwd(), relativePath), "utf8");
      expect(source).not.toMatch(/from ["'][./]+whatsapp\.service\.js["']/);
      expect(source).not.toMatch(
        /whatsAppService\.sendWhatsApp(?:Text|Template)/,
      );
    }
  });

  describe("original scheduled follow-up scope", () => {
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

    it("reserves once and sends the original message through the scoped resume permit", async () => {
      const { facade } = admissionHarness();
      const admitted = {
        kind: "admitted" as const,
        shopId: input.shopId,
        conversationId: input.conversationId,
        messageId: "message-2",
        terminal: false,
        executionScope: "recovery" as const,
      };
      const reserve = vi.spyOn(facade, "reserve").mockResolvedValue(admitted);
      const resume = vi
        .spyOn(facade, "resumeScheduledFollowUpTemplate")
        .mockResolvedValue(admitted);
      expect(await facade.sendTemplate(input)).toEqual(admitted);
      expect(reserve).toHaveBeenCalledOnce();
      expect(resume).toHaveBeenCalledExactlyOnceWith({
        ...scope,
        shopId: input.shopId,
        conversationId: input.conversationId,
        messageId: admitted.messageId,
        template: input,
      });
    });

    it.each([
      { senderType: "AGENT" as const },
      { idempotencyKey: "different-attempt" },
      { recoveryCreditSourceKey: "different-funding" },
      { expectedControlRevision: undefined },
      { templateRegistration: undefined },
      { clarification: true as const },
      {
        initialOutreach: {
          shopId: input.shopId,
          recoveryId: scope.recoveryId,
          outreachAttemptId: "attempt-1",
        },
      },
    ])("rejects mismatched scope before reservation: %j", async (override) => {
      const { facade } = admissionHarness();
      const reserve = vi.spyOn(facade, "reserve");
      const resume = vi.spyOn(facade, "resumeScheduledFollowUpTemplate");
      expect(
        await facade.sendTemplate({ ...input, ...override }),
      ).toMatchObject({
        kind: "suppressed",
        deliveryOutcome: { reasonCode: "SCHEDULED_FOLLOW_UP_SCOPE_INVALID" },
      });
      expect(reserve).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
    });
  });

  it("persists durable intent before provider delivery", async () => {
    const test = admissionHarness();

    const result = await test.facade.sendText(textInput);

    expect(result).toMatchObject({
      kind: "admitted",
      shopId: "shop-1",
      terminal: false,
    });
    expect(test.transaction.conversationMessage.create).toHaveBeenCalledBefore(
      test.providerMock.sendWhatsAppText,
    );
    expect(test.providerMock.sendWhatsAppText).toHaveBeenCalledWith({
      expectedSender: {
        providerAccountId: "waba-1",
        providerPhoneNumberId: "phone-1",
      },
      to: textInput.to,
      text: textInput.text,
    });
    expect(test.messages.get("message-1")).toMatchObject({
      status: "SENT",
      content: "Hello",
    });
  });

  it("rejects legacy automated recovery templates without a Moda registration, while retaining reserved credit attribution", async () => {
    const test = admissionHarness({
      recoveryLinked: true,
      durableReservation: {
        shopId: "shop-1",
        status: "RESERVED",
        counter: { counter: "PURCHASED_RECOVERY_CREDITS" },
      },
    });
    test.resolver.resolve.mockRejectedValueOnce(
      new EffectiveBillingPolicyError("NO_CONTRACT", "contract ended"),
    );
    const result = await test.facade.sendTemplate({
      ...baseAdmissionInput,
      idempotencyKey: "recovery-outreach:attempt-1",
      recoveryCreditSourceKey: "recovery:shop-1:attempt-1",
      senderType: "AUTOMATION",
      to: "+14155552671",
      templateName: "recovery",
      languageCode: "en",
    });
    expect(result).toMatchObject({
      kind: "suppressed",
      reason: "TEMPLATE_REGISTRATION_UNAVAILABLE",
      deliveryOutcome: { reasonCode: "TEMPLATE_REGISTRATION_UNAVAILABLE" },
    });
    expect(test.postContractResolver.resolve).toHaveBeenCalledWith("shop-1");
    expect(test.executionEligibility.evaluate).toHaveBeenCalledWith(
      "shop-1",
      undefined,
      "recovery",
    );
    expect(test.providerMock.sendWhatsAppTemplate).not.toHaveBeenCalled();
  });

  it("composes terminal admission with deterministic text instead of template transport", async () => {
    const test = admissionHarness({
      usageRows: [{ sourceType: "OUTBOUND_AUTOMATED_MESSAGE", quantity: 2 }],
    });

    await test.facade.sendTemplate({
      ...baseAdmissionInput,
      idempotencyKey: "terminal-template",
      to: "+15551234567",
      templateName: "recovery",
      languageCode: "en",
    });

    expect(test.providerMock.sendWhatsAppTemplate).not.toHaveBeenCalled();
    expect(test.providerMock.sendWhatsAppText).toHaveBeenCalledWith({
      expectedSender: {
        providerAccountId: "waba-1",
        providerPhoneNumberId: "phone-1",
      },
      to: "+15551234567",
      text: TERMINAL_MESSAGE,
    });
  });

  it("does not invoke CommerceAgent for a terminal admission", async () => {
    const runAgent = vi.fn().mockResolvedValue({ replyText: "ordinary reply" });
    const sendPreparedText = vi.fn().mockResolvedValue({
      kind: "admitted",
      shopId: "shop-1",
      messageId: "message-1",
      conversationId: "conversation-1",
      terminal: true,
    });
    const admission = {
      kind: "admitted" as const,
      shopId: "shop-1",
      messageId: "message-1",
      conversationId: "conversation-1",
      terminal: true,
    };

    await expect(
      runCommerceAgentAfterAdmission({
        admission,
        to: "+15551234567",
        context: { recovery: true },
        runAgent,
        sendPreparedText,
        failPrepared: vi.fn(),
      }),
    ).resolves.toBeNull();

    expect(runAgent).not.toHaveBeenCalled();
    expect(sendPreparedText).toHaveBeenCalledWith({
      ...admission,
      to: "+15551234567",
      text: TERMINAL_MESSAGE,
    });
  });

  it("fails the prepared durable intent when CommerceAgent fails before provider delivery", async () => {
    const failure = new Error("agent failed");
    const failPrepared = vi.fn().mockResolvedValue(undefined);
    const admission = {
      kind: "admitted" as const,
      shopId: "shop-1",
      messageId: "message-1",
      conversationId: "conversation-1",
      terminal: false,
    };

    await expect(
      runCommerceAgentAfterAdmission({
        admission,
        to: "+15551234567",
        context: { recovery: false },
        runAgent: vi.fn().mockRejectedValue(failure),
        sendPreparedText: vi.fn(),
        failPrepared,
      }),
    ).rejects.toThrow("agent failed");

    expect(failPrepared).toHaveBeenCalledWith("message-1");
  });
});

describe("generation-only recovery before reservation cleanup", () => {
  const admission = {
    kind: "admitted" as const,
    shopId: "shop",
    messageId: "same",
    conversationId: "conversation",
    terminal: false,
  };
  it("returns typed recovery on the same reservation without invoking a sender or cleanup", async () => {
    const failure = Error("generation"),
      failPrepared = vi.fn(),
      sendPreparedText = vi.fn(),
      outcome = { kind: "fallback", body: "trusted" };
    const recoverGenerationFailure = vi.fn(async () => outcome);
    expect(
      await runCommerceAgentAfterAdmission({
        admission,
        to: "447400123456",
        context: {},
        runAgent: async () => {
          throw failure;
        },
        recoverGenerationFailure,
        failPrepared,
        sendPreparedText,
      }),
    ).toBe(outcome);
    expect(recoverGenerationFailure).toHaveBeenCalledWith(failure);
    expect(failPrepared).not.toHaveBeenCalled();
    expect(sendPreparedText).not.toHaveBeenCalled();
  });
  it.each(["refused", "failed"])(
    "preserves original cleanup/error when recovery %s",
    async (mode) => {
      const failure = Error("original"),
        failPrepared = vi.fn(),
        sendPreparedText = vi.fn();
      await expect(
        runCommerceAgentAfterAdmission({
          admission,
          to: "447400123456",
          context: {},
          runAgent: async () => {
            throw failure;
          },
          recoverGenerationFailure: async () => {
            if (mode === "failed") throw Error("snapshot unavailable");
            return undefined;
          },
          failPrepared,
          sendPreparedText,
        }),
      ).rejects.toBe(failure);
      expect(failPrepared).toHaveBeenCalledExactlyOnceWith("same");
      expect(sendPreparedText).not.toHaveBeenCalled();
    },
  );
});
