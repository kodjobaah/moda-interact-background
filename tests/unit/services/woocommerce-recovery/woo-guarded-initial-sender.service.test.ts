import { describe, expect, it, vi } from "vitest";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { WooGuardedInitialSenderService } from "../../../../src/services/woocommerce-recovery/woo-guarded-initial-sender.service.js";

const attemptId = "woo-attempt-1";
const idempotencyKey = `recovery-outreach:${attemptId}`;
const recoveryCreditSourceKey = createRecoveryIdempotencyKey(
  "shop-1",
  idempotencyKey,
);
const input = {
  recovery: {
    id: "recovery-1",
    shopId: "shop-1",
    checkoutToken: "checkout-1",
    customerId: "customer-1",
    status: "DETECTED" as const,
    completedAt: null,
    shop: { status: "ACTIVE", platform: "WOOCOMMERCE" },
  },
  attemptId,
  conversationId: "conversation-1",
  recipient: "+447400123456",
  consent: {
    shopId: "shop-1",
    installationId: "install",
    credentialVersion: 1,
    customerId: "customer-1",
    customerPhoneId: "phone-1",
    canonicalRecipient: "447400123456",
    consentRevision: 1n,
    consentDecisionSequence: 1n,
    noContactRevision: 0n,
  },
  template: {
    name: "woo_recovery",
    languageCode: "en_GB",
    canonicalLanguageTag: "en-GB",
    verifiedCategory: "MARKETING" as const,
    sendFields: {
      templateName: "woo_recovery",
      languageCode: "en_GB",
      bodyParameters: ["Hello"],
      templateRegistration: {
        shopId: "shop-1",
        purpose: "INITIAL_NO_OFFER",
        senderWabaId: "waba-1",
        variantId: "v-1",
        registrationId: "r-1",
        definitionId: "d-1",
        providerTemplateId: "meta-1",
        providerTemplateName: "woo_recovery",
        providerLanguageCode: "en_GB",
        submittedContentHash: "a".repeat(64),
        bindingFingerprint: "a".repeat(64),
      },
    },
  },
  idempotencyKey,
  recoveryCreditSourceKey,
};

function harness() {
  const records: unknown[] = [];
  const logger = createLogger({
    serviceName: "test-background",
    environment: "test",
    sink: (record) => {
      records.push(JSON.parse(JSON.stringify(record)));
    },
  });
  const inspectInitialOutreachAdmission = vi
    .fn()
    .mockResolvedValue({ kind: "absent" });
  const read = vi.fn(async () => ({ kind: "none-observed" as const }));
  const findExistingAdmission = vi.fn(
    async () =>
      null as null | {
        id: string;
        conversationId: string;
        status: string;
        sentAt: Date | null;
      },
  );
  const reserve = vi.fn(async () => ({
    kind: "admitted" as const,
    shopId: "shop-1",
    messageId: "message-1",
    conversationId: "conversation-1",
    terminal: false,
  }));
  const sendPreparedWooInitialTemplate = vi.fn(async () => ({
    kind: "admitted" as const,
    shopId: "shop-1",
    conversationId: "conversation-1",
    messageId: "message-1",
    terminal: false,
  }));
  const service = new WooGuardedInitialSenderService(
    { read },
    logger,
    {
      findExistingAdmission,
      inspectInitialOutreachAdmission,
      reserve,
    } as never,
    { sendPreparedWooInitialTemplate } as never,
  );
  return {
    read,
    records,
    inspectInitialOutreachAdmission,
    reserve,
    sendPreparedWooInitialTemplate,
    service,
  };
}

describe("ARCH-046-BACKGROUND-004 Woo initial sender adapter", () => {
  it.each([
    recoveryCreditSourceKey,
    `paid-included:period-1:${recoveryCreditSourceKey}`,
  ])(
    "passes the exact funding key %s to the Woo-only delivery permit",
    async (sourceKey) => {
      const f = harness();
      expect(
        await f.service.sendInitial({
          ...input,
          recoveryCreditSourceKey: sourceKey,
        }),
      ).toEqual({ kind: "admitted" });
      expect(f.reserve).toHaveBeenCalledWith({
        shopId: "shop-1",
        conversationId: "conversation-1",
        senderType: "AUTOMATION",
        idempotencyKey,
        recoveryCreditSourceKey: sourceKey,
        initialOutreach: {
          shopId: "shop-1",
          recoveryId: "recovery-1",
          outreachAttemptId: attemptId,
        },
      });
      expect(f.sendPreparedWooInitialTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: "message-1" }),
        { ...input.template.sendFields, to: input.recipient },
        expect.objectContaining({
          recoveryId: "recovery-1",
          attemptId,
          consent: input.consent,
          recoveryCreditSourceKey: sourceKey,
        }),
      );
    },
  );

  it("preserves the delivery outcome from the final template permit", async () => {
    const f = harness();
    const reason = "TEMPLATE_PROVIDER_STATUS_STALE";
    const result = {
      kind: "suppressed",
      reason,
      deliveryOutcome: {
        disposition: "DEFERRED",
        stage: "final_permit",
        reasonCode: reason,
        providerDispatchState: "NOT_DISPATCHED",
        nextAction: "RESUME_WHEN_ELIGIBLE",
      },
    };
    f.sendPreparedWooInitialTemplate.mockResolvedValueOnce(result as never);
    expect(await f.service.sendInitial(input)).toEqual(result);
  });

  it("rejects terminal, ambiguous or unavailable order evidence before reservation", async () => {
    const f = harness();
    f.read.mockResolvedValueOnce({
      kind: "order-paid",
      orderId: "order-1",
    } as never);
    expect(await f.service.sendInitial(input)).toEqual({
      kind: "suppressed",
      reason: "woo-observed-order-terminal",
    });
    f.read.mockResolvedValueOnce({
      kind: "ambiguous",
      reason: "different-order-id",
    } as never);
    await expect(f.service.sendInitial(input)).rejects.toThrow(
      "WOO_ORDER_EVIDENCE_AMBIGUOUS",
    );
    f.read.mockRejectedValueOnce(new Error("redis unavailable"));
    await expect(f.service.sendInitial(input)).rejects.toThrow(
      "redis unavailable",
    );
    expect(f.reserve).not.toHaveBeenCalled();
  });

  it("rejects cross-tenant reuse, changed recipient, invalid template and credit source", async () => {
    const f = harness();
    for (const tampered of [
      { ...input, idempotencyKey: "recovery-outreach:other" },
      { ...input, recoveryCreditSourceKey: "different" },
      {
        ...input,
        recoveryCreditSourceKey: `paid-included:period-1:${createRecoveryIdempotencyKey(
          "shop-1",
          "recovery-outreach:other",
        )}`,
      },
      { ...input, recipient: "+447400654321" },
      { ...input, consent: { ...input.consent, customerId: "different" } },
      {
        ...input,
        recovery: {
          ...input.recovery,
          shop: { status: "SUSPENDED", platform: "WOOCOMMERCE" },
        },
      },
    ]) {
      expect((await f.service.sendInitial(tampered)).kind).toBe("suppressed");
    }
    expect(f.read).not.toHaveBeenCalled();
    expect(f.reserve).not.toHaveBeenCalled();
  });

  it("resumes the prepared message without reserving, and holds a permitted message", async () => {
    const f = harness();
    f.inspectInitialOutreachAdmission.mockResolvedValueOnce({
      kind: "prepared",
      message: { id: "original", conversationId: "conversation-1" },
    });
    await expect(f.service.sendInitial(input)).resolves.toEqual({
      kind: "admitted",
    });
    expect(f.sendPreparedWooInitialTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "original" }),
      expect.anything(),
      expect.anything(),
    );
    f.inspectInitialOutreachAdmission.mockResolvedValueOnce({
      kind: "held",
      reason: "provider-outcome-unknown",
    });
    await expect(f.service.sendInitial(input)).rejects.toThrow(
      "WOO_INITIAL_PROVIDER_OUTCOME_UNCERTAIN",
    );
    expect(f.reserve).not.toHaveBeenCalled();
  });

  it("emits bounded source evidence through Shared and rethrows unchanged", async () => {
    const f = harness();
    const error = Object.assign(
      new Error(
        "harmless marker +447400123456 token=private https://example.test/private",
      ),
      {
        code: "P1001",
      },
    );
    f.sendPreparedWooInitialTemplate.mockRejectedValueOnce(error);
    await expect(f.service.sendInitial(input)).rejects.toBe(error);
    const serialized = JSON.stringify(f.records);
    expect(serialized).toContain("woocommerce.recovery.initial.permit.failed");
    expect(serialized).toContain("harmless marker");
    expect(serialized).toContain("P1001");
    expect(serialized).not.toMatch(/447400123456|private|example\.test/);
  });
});

it("distinguishes confirmed non-delivery from a pre-provider suppression", async () => {
  const f = harness();
  f.inspectInitialOutreachAdmission.mockResolvedValueOnce({
    kind: "failed",
    disposition: "confirmed-non-delivery",
    reconciliationRequired: false,
    message: {
      id: "message-1",
      conversationId: "conversation-1",
      status: "FAILED",
    },
  });
  expect(await f.service.sendInitial(input)).toEqual({
    kind: "suppressed",
    reason: "confirmed-non-delivery",
  });
  expect(f.reserve).not.toHaveBeenCalled();
  expect(f.sendPreparedWooInitialTemplate).not.toHaveBeenCalled();
});
