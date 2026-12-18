import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock(
  "../../../../src/services/platform-configuration/consumers.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../../src/services/platform-configuration/consumers.js")
      >();
    const { DELIVERY_CONTINUITY_DEFAULTS } =
      await import("../../../../src/services/platform-configuration/delivery-continuity-policy.js");
    const { RECOVERY_EXECUTION_DEFAULTS } =
      await import("../../../../src/services/platform-configuration/contracts.js");
    return {
      ...actual,
      readDeliveryContinuityPolicy: vi.fn(
        async () => DELIVERY_CONTINUITY_DEFAULTS,
      ),
      readRecoveryExecutionPolicy: vi.fn(
        async () => RECOVERY_EXECUTION_DEFAULTS,
      ),
    };
  },
);
import { classifyRefusal } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/delivery-outcome.js";

const mocks = vi.hoisted(() => ({
  prisma: {
    $queryRaw: vi.fn(async () => []),
    shop: { findUniqueOrThrow: vi.fn(), findUnique: vi.fn() },
    checkoutRecovery: {
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    recoveryOutreachAttempt: { findUnique: vi.fn(), findFirst: vi.fn() },
  },
  senderPool: { allocate: vi.fn() },
  customer: { resolveCustomer: vi.fn() },
  conversation: { getOrCreateRecoveryConversation: vi.fn() },
  message: { buildRecoveryTemplateDescriptor: vi.fn() },
  outbound: {
    getProviderAccountId: vi.fn(),
    reserve: vi.fn(),
    sendTemplate: vi.fn(),
    findExistingAdmission: vi.fn(),
    inspectInitialOutreachAdmission: vi.fn(),
    resumeInitialTemplate: vi.fn(),
  },
  automated: { prepare: vi.fn(), validateAdmission: vi.fn() },
  policy: { resolve: vi.fn() },
  attempt: {
    getOrCreate: vi.fn(),
    markStatus: vi.fn(),
    markInitialFailureIfOpen: vi.fn(),
    recordInitialPreparationDenial: vi.fn().mockResolvedValue({ count: 0 }),
    markWaitingAfterConfirmedSend: vi.fn(),
  },
  initialOutreachFinalizer: { finalizeConfirmedInitial: vi.fn() },
  followUp: { schedule: vi.fn() },
  consent: {
    evaluateFirst: vi.fn(),
    evaluateReentry: vi.fn(),
    notifyMissingRecipient: vi.fn(),
  },
  suppression: {
    evaluate: vi.fn(),
    deferDetectedRecovery: vi.fn(),
    clearDetectedSuppression: vi.fn(),
  },
}));

vi.mock(
  "../../../../src/services/recovery-sender-pool/sender-pool.service.js",
  () => ({ recoverySenderPoolService: mocks.senderPool }),
);

vi.mock("../../../../src/services/initial-outreach-gate.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../src/services/initial-outreach-gate.service.js")>()),
  admitInitialOutreach: vi.fn().mockResolvedValue("admitted"),
}));
vi.mock("../../../../src/lib/db.js", () => ({ default: mocks.prisma }));
vi.mock(
  "../../../../src/services/checkout-recovery/recovery-shopify-customer.service.js",
  () => ({
    recoveryShopifyCustomerService: { resolve: mocks.customer.resolveCustomer },
  }),
);
vi.mock("../../../../src/services/conversation.service.js", () => ({
  conversationService: mocks.conversation,
}));
vi.mock("../../../../src/services/conversation.message.service.js", () => ({
  conversationMessageService: mocks.message,
}));
vi.mock(
  "../../../../src/services/outbound-whatsapp-admission.service.js",
  () => ({
    outboundWhatsAppAdmissionService: mocks.outbound,
  }),
);
vi.mock(
  "../../../../src/services/recovery-template-integration/automated-recovery-template.service.js",
  () => ({
    automatedRecoveryTemplateService: mocks.automated,
  }),
);
vi.mock("../../../../src/services/recovery-policy.service.js", () => ({
  recoveryPolicyService: mocks.policy,
}));
vi.mock(
  "../../../../src/services/recovery-outreach-attempt.service.js",
  () => ({
    recoveryOutreachAttemptService: mocks.attempt,
  }),
);
vi.mock(
  "../../../../src/services/recovery-outreach-follow-up.service.js",
  () => ({
    recoveryOutreachFollowUpService: mocks.followUp,
  }),
);
vi.mock(
  "../../../../src/services/checkout-recovery/recovery-recipient-suppression-admission.service.js",
  () => ({
    recoveryRecipientSuppressionAdmissionService: mocks.suppression,
  }),
);
vi.mock(
  "../../../../src/services/checkout-recovery/recovery-consent-admission.service.js",
  () => ({
    recoveryConsentAdmissionService: mocks.consent,
  }),
);

import type { RecoveryBillingService } from "../../../../src/services/recovery-billing.service.js";
import { RecoveryInitiationService } from "../../../../src/services/checkout-recovery/recovery-initiation.service.js";
import { RecoveryOutreachFinalizationService } from "../../../../src/services/checkout-recovery/recovery-outreach-finalization.service.js";
import { findLatestRecovery } from "../../../../src/services/checkout-recovery/latest-recovery.js";
import { admitInitialOutreach } from "../../../../src/services/initial-outreach-gate.service.js";

const recovery = {
  id: "recovery-1",
  shopId: "shop-1",
  status: "DETECTED",
  customerId: null,
};
const attempt = {
  id: "attempt-1",
  sequence: 1,
  recipient: "15551234567",
  followUpDueAt: null,
};
const admission = { kind: "paid", sourceKey: "recovery:shop-1:recovery-1" };
const sentAt = new Date("2026-09-16T10:00:00Z");
const confirmedMessage = {
  id: "message-1",
  conversationId: "conversation-1",
  status: "SENT",
  sentAt,
};
const event = {
  shop: "shop.myshopify.com",
  checkoutToken: "checkout-1",
  customer: { phone: "+15551234567" },
  internationalContext: { countryCode: "US" },
} as any;

function createInitiation(
  overrides: {
    recovery?: typeof recovery;
    billing?: Partial<RecoveryBillingService>;
  } = {},
) {
  const billing = {
    admit: vi.fn(async () => ({ kind: "admitted" as const, admission })),
    revalidateExistingInitialOutreach: vi.fn(async () => ({
      kind: "absent" as const,
    })),
    resumeUnpreparedInitialOutreach: vi.fn(async () => ({
      kind: "admitted" as const,
      admission,
    })),
    settleConfirmedInitialOutreach: vi.fn(async () => ({
      kind: "settled" as const,
      disposition: "committed" as const,
      sourceKind: "paid" as const,
      sourceKey: admission.sourceKey,
      reservationId: "reservation-1",
      committedUsageEventId: "usage-1",
      outboundMessageId: confirmedMessage.id,
      sentAt,
    })),
    revalidateBeforeProvider: vi.fn(async () => ({
      kind: "admitted" as const,
      admission,
    })),
    releaseBeforeProvider: vi.fn(async () => undefined),
    handleProviderFailure: vi.fn(async () => undefined),
    commitSuccessfulInitiation: vi.fn(async () => undefined),
    ...overrides.billing,
  } as unknown as RecoveryBillingService;
  const finalizer = new RecoveryOutreachFinalizationService(
    billing,
    mocks.initialOutreachFinalizer as never,
  );
  const ports = {
    upsertRecovery: vi.fn(async () => overrides.recovery ?? recovery),
    resolveRecipient: vi.fn(() => "+15551234567"),
    markRecoveryCapacityBlocked: vi.fn(async () => undefined),
  };
  return {
    service: new RecoveryInitiationService(billing, finalizer, ports),
    billing,
    finalizer,
    ports,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.senderPool.allocate.mockResolvedValue({
    kind: "assigned",
    sender: {
      conversationId: "conversation-1",
      routeId: "route-1",
      threadId: "thread-1",
      canonicalRecipient: attempt.recipient,
      providerPhoneNumberId: "phone-1",
      providerAccountId: "provider-1",
    },
  });
  mocks.customer.resolveCustomer.mockResolvedValue(null);
  mocks.prisma.shop.findUniqueOrThrow.mockResolvedValue({ id: "shop-1" });
  mocks.prisma.shop.findUnique.mockResolvedValue({
    id: "shop-1",
    platform: "SHOPIFY",
  });
  mocks.prisma.checkoutRecovery.findFirst.mockResolvedValue(recovery);
  mocks.prisma.checkoutRecovery.findUnique.mockResolvedValue(recovery);
  mocks.consent.evaluateFirst.mockResolvedValue(true);
  mocks.consent.evaluateReentry.mockResolvedValue(true);
  mocks.consent.notifyMissingRecipient.mockResolvedValue(undefined);
  mocks.prisma.checkoutRecovery.update.mockResolvedValue(recovery);
  mocks.prisma.checkoutRecovery.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.recoveryOutreachAttempt.findUnique.mockResolvedValue(null);
  mocks.prisma.recoveryOutreachAttempt.findFirst.mockResolvedValue(null);
  mocks.conversation.getOrCreateRecoveryConversation.mockResolvedValue({
    id: "conversation-1",
  });
  mocks.message.buildRecoveryTemplateDescriptor.mockReturnValue(
    "template-content",
  );
  mocks.outbound.getProviderAccountId.mockReturnValue("provider-1");
  mocks.outbound.reserve.mockResolvedValue({
    kind: "admitted",
    shopId: "shop-1",
    messageId: "message-1",
    conversationId: "conversation-1",
    terminal: false,
    executionScope: "general",
  });
  mocks.outbound.sendTemplate.mockResolvedValue({ kind: "admitted" });
  mocks.outbound.inspectInitialOutreachAdmission.mockResolvedValue({
    kind: "absent",
  });
  mocks.outbound.resumeInitialTemplate.mockResolvedValue({
    kind: "admitted",
    shopId: "shop-1",
    messageId: "message-1",
    conversationId: "conversation-1",
    terminal: false,
    executionScope: "recovery",
  });
  mocks.outbound.findExistingAdmission.mockResolvedValue(confirmedMessage);
  mocks.automated.prepare.mockResolvedValue({
    kind: "prepared",
    admissionToken: {
      shopId: "shop-1",
      checkoutRecoveryId: "recovery-1",
      outreachAttemptId: "attempt-1",
      generation: 1,
      fingerprint: "fingerprint",
      mode: "NONE",
      authorisedDiscountIds: [],
      priceReconciliation: null,
      sourceFence: null,
    },
    prepared: {
      purpose: "INITIAL_NO_OFFER",
      providerTemplateName: "checkout_recovery",
      canonicalLanguageTag: "en-US",
      providerLanguageCode: "en_US",
    },
    send: {
      templateName: "checkout_recovery",
      languageCode: "en_US",
      templateRegistration: { shopId: "shop-1", purpose: "INITIAL_NO_OFFER" },
      recoveryPromise: { kind: "NO_OFFER" },
    },
  });
  mocks.automated.validateAdmission.mockResolvedValue(true);
  mocks.policy.resolve.mockResolvedValue({
    followUpEnabled: false,
    followUpDelayMinutes: null,
  });
  mocks.attempt.getOrCreate.mockResolvedValue(attempt);
  mocks.attempt.markStatus.mockResolvedValue(undefined);
  mocks.attempt.markInitialFailureIfOpen.mockResolvedValue({ count: 1 });
  mocks.attempt.markWaitingAfterConfirmedSend.mockResolvedValue({ count: 1 });
  mocks.initialOutreachFinalizer.finalizeConfirmedInitial.mockResolvedValue({
    outcome: "created",
    outreachAttemptId: attempt.id,
  });
  mocks.suppression.evaluate.mockResolvedValue({ kind: "allowed" });
  mocks.suppression.deferDetectedRecovery.mockResolvedValue(true);
  mocks.suppression.clearDetectedSuppression.mockResolvedValue(undefined);
});

describe("findLatestRecovery", () => {
  it("uses generation then id descending as the latest-generation tie-breaker", async () => {
    await findLatestRecovery("shop-1", "checkout-1");

    expect(mocks.prisma.checkoutRecovery.findFirst).toHaveBeenCalledWith({
      where: { shopId: "shop-1", checkoutToken: "checkout-1" },
      orderBy: [{ generation: "desc" }, { id: "desc" }],
    });
  });
});

describe("RecoveryInitiationService", () => {
  it("waits for the shared gate before preparing the first message and dispatches once after approval", async () => {
    const { service, billing } = createInitiation();
    vi.mocked(admitInitialOutreach)
      .mockResolvedValueOnce("awaiting-approval")
      .mockResolvedValueOnce("admitted");

    await service.handleCheckoutCreated(event);
    expect(mocks.automated.prepare).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.resumeInitialTemplate).not.toHaveBeenCalled();

    await service.handleCheckoutCreated(event);
    const sentRecovery = { ...recovery, status: "MESSAGE_SENT" };
    mocks.prisma.checkoutRecovery.findFirst.mockResolvedValue(sentRecovery);
    mocks.prisma.checkoutRecovery.findUnique.mockResolvedValue(sentRecovery);
    mocks.prisma.recoveryOutreachAttempt.findFirst.mockResolvedValue({
      ...attempt,
      checkoutRecoveryId: recovery.id,
      trigger: "INITIAL",
      status: "WAITING_FOR_RESPONSE",
      sentAt,
      outboundMessageId: confirmedMessage.id,
    });
    mocks.outbound.inspectInitialOutreachAdmission.mockResolvedValue({
      kind: "confirmed",
      message: confirmedMessage,
    });
    await service.handleCheckoutCreated(event);

    expect(admitInitialOutreach).toHaveBeenCalledTimes(2);
    expect(mocks.automated.prepare).toHaveBeenCalledOnce();
    expect(mocks.outbound.resumeInitialTemplate).toHaveBeenCalledOnce();
  });

  it("rejects a new checkout before recovery, attempt, billing and Meta when native opt-in is missing", async () => {
    mocks.prisma.checkoutRecovery.findFirst.mockResolvedValue(null);
    mocks.customer.resolveCustomer.mockResolvedValue({ id: "customer-1" });
    mocks.consent.evaluateFirst.mockResolvedValue(false);
    const { service, billing, ports } = createInitiation();

    await expect(service.handleCheckoutCreated(event)).resolves.toBeNull();

    expect(mocks.consent.evaluateFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        shopId: "shop-1",
        checkoutToken: "checkout-1",
        recipient: "15551234567",
        customerId: "customer-1",
      }),
    );
    expect(ports.upsertRecovery).not.toHaveBeenCalled();
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("forwards accepted checkout context before a first recovery insert, without leaking opaque references", async () => {
    mocks.prisma.checkoutRecovery.findFirst.mockResolvedValue(null);
    mocks.customer.resolveCustomer.mockResolvedValue({ id: "customer-1" });
    mocks.consent.evaluateFirst.mockResolvedValue(false);
    const { service, ports } = createInitiation();
    await service.handleCheckoutCreated({
      ...event,
      detectedAt: "2026-10-24T10:00:00Z",
      lastExternalActivityAt: "2026-10-24T10:30:00Z",
      currency: "GBP",
      totalPrice: "58.50",
      cartToken: "private-cart-token",
      checkoutUrl: "https://shop.test/secret?token=xxx",
      customer: {
        shopifyCustomerId: "gid://shopify/Customer/1",
        phone: "+15551234567",
        email: "Ada@Example.test",
        firstName: "Ada",
        lastName: "Lovelace",
      },
      lineItems: [{ quantity: 2 }, { quantity: 3 }],
    } as any);
    expect(mocks.consent.evaluateFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        noticeContext: {
          customerName: "Ada Lovelace",
          customerEmail: "Ada@Example.test",
          checkoutTotal: { amountDecimal: "58.50", currency: "GBP" },
          lastActivityAt: "2026-10-24T10:30:00Z",
        },
      }),
    );
    expect(ports.upsertRecovery).not.toHaveBeenCalled();
  });

  it("omits partial or unverified Shopify unit counts even when the seed has line items", async () => {
    mocks.consent.evaluateReentry.mockResolvedValue(false);
    const { service } = createInitiation();
    await service.handleCheckoutCreated({
      ...event,
      detectedAt: "2026-10-24T10:00:00Z",
      lineItems: [{ quantity: 2 }, { quantity: 3 }],
    });
    expect(mocks.consent.evaluateReentry).toHaveBeenCalledWith(
      expect.objectContaining({
        noticeContext: { lastActivityAt: "2026-10-24T10:00:00Z" },
      }),
    );
  });

  it("omits missing or unverifiable item totals on DETECTED reentry", async () => {
    mocks.consent.evaluateReentry.mockResolvedValue(false);
    const { service } = createInitiation();
    await service.handleCheckoutCreated({
      ...event,
      detectedAt: "2026-10-24T10:00:00Z",
      customer: { ...event.customer, firstName: null, lastName: null },
      lineItems: [],
      currency: null,
      totalPrice: null,
    });
    expect(mocks.consent.evaluateReentry).toHaveBeenCalledWith(
      expect.objectContaining({
        noticeContext: { lastActivityAt: "2026-10-24T10:00:00Z" },
      }),
    );
    expect(mocks.consent.evaluateFirst).not.toHaveBeenCalled();
  });

  it("forwards optional checkout context to the missing-recipient notice without new lookups", async () => {
    const { service, ports } = createInitiation();
    ports.resolveRecipient.mockReturnValue("");
    await service.handleCheckoutCreated({
      ...event,
      detectedAt: "2026-10-24T10:00:00Z",
      customer: {
        phone: null,
        firstName: "No",
        lastName: "Number",
        email: null,
      },
      lineItems: [],
    });
    expect(mocks.consent.notifyMissingRecipient).toHaveBeenCalledWith({
      shopId: "shop-1",
      checkoutToken: "checkout-1",
      noticeContext: {
        customerName: "No Number",
        lastActivityAt: "2026-10-24T10:00:00Z",
      },
    });
  });

  it("verifies Shopify once for a new checkout then reads stored consent for first dispatch", async () => {
    mocks.prisma.checkoutRecovery.findFirst.mockResolvedValue(null);
    mocks.customer.resolveCustomer.mockResolvedValue({ id: "customer-1" });
    const { service, ports } = createInitiation();
    await service.handleCheckoutCreated({
      ...event,
      customer: {
        ...event.customer,
        shopifyCustomerId: "gid://shopify/Customer/1",
      },
    });
    expect(mocks.consent.evaluateFirst).toHaveBeenCalledOnce();
    expect(mocks.consent.evaluateReentry).toHaveBeenCalledTimes(2);
    expect(ports.upsertRecovery).toHaveBeenCalledOnce();
  });

  it("prevents legacy DETECTED first-send retries after STOP even if Shopify previously granted", async () => {
    mocks.consent.evaluateReentry.mockResolvedValue(false);
    const { service, billing, ports } = createInitiation();
    await service.handleCheckoutCreated(event);
    expect(mocks.consent.evaluateFirst).not.toHaveBeenCalled();
    expect(mocks.consent.evaluateReentry).toHaveBeenCalledOnce();
    expect(ports.upsertRecovery).not.toHaveBeenCalled();
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("blocks an existing DETECTED first-send if local no-contact arrives after the first stored check", async () => {
    // The first gate observes a grant; a concurrent STOP / merchant opt-out
    // reaches CustomerPhone before the post-upsert first-send check.
    mocks.consent.evaluateReentry
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const { service, billing, ports } = createInitiation();

    await service.handleCheckoutCreated(event);

    expect(mocks.consent.evaluateFirst).not.toHaveBeenCalled();
    expect(mocks.consent.evaluateReentry).toHaveBeenCalledTimes(2);
    expect(ports.upsertRecovery).toHaveBeenCalledOnce();
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    expect(mocks.followUp.schedule).not.toHaveBeenCalled();
  });

  it("never reuses the checkout's old phone grant for a changed current recipient", async () => {
    mocks.prisma.checkoutRecovery.findFirst.mockResolvedValue(null);
    mocks.customer.resolveCustomer.mockResolvedValue({ id: "customer-1" });
    mocks.consent.evaluateFirst.mockResolvedValueOnce(false);
    const { service, ports, billing } = createInitiation();

    await expect(
      service.handleCheckoutCreated(
        {
          ...event,
          customer: {
            ...event.customer,
            shopifyCustomerId: "gid://shopify/Customer/123",
          },
        },
        1,
        "+44 7700 900002",
      ),
    ).resolves.toBeNull();

    expect(mocks.consent.evaluateFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: "customer-1",
        shopifyCustomerId: "gid://shopify/Customer/123",
        recipient: "447700900002",
      }),
    );
    expect(ports.upsertRecovery).not.toHaveBeenCalled();
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("releases a reserved initial charge when consent is revoked before provider admission", async () => {
    // Pre-insert, post-upsert and pre-provider checks are three separate gates.
    // The revocation occurs only after the credit has been reserved.
    mocks.consent.evaluateReentry
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const { service, billing } = createInitiation();
    await service.handleCheckoutCreated(event);
    expect(billing.releaseBeforeProvider).toHaveBeenCalledWith(admission);
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    expect(mocks.attempt.markStatus).toHaveBeenCalledWith(
      "attempt-1",
      "FAILED",
      {
        failureCode: "CONSENT_BLOCKED",
      },
    );
  });

  it("does not create a first recovery during active recipient reachability suppression", async () => {
    mocks.prisma.checkoutRecovery.findFirst.mockResolvedValue(null);
    mocks.customer.resolveCustomer.mockResolvedValue({ id: "customer-1" });
    mocks.suppression.evaluate.mockResolvedValue({
      kind: "suppressed",
      until: new Date("2026-10-24T00:00:00Z"),
    });
    const { service, ports, billing } = createInitiation();
    await expect(service.handleCheckoutCreated(event)).resolves.toBeNull();
    expect(ports.upsertRecovery).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.suppression.deferDetectedRecovery).not.toHaveBeenCalled();
  });

  it("retries a technical Shopify verification failure without creating a recovery", async () => {
    mocks.prisma.checkoutRecovery.findFirst.mockResolvedValue(null);
    mocks.customer.resolveCustomer.mockResolvedValue({ id: "customer-1" });
    mocks.consent.evaluateFirst.mockRejectedValue(
      new Error("SHOPIFY_RECOVERY_CONSENT_RETRY_REQUIRED"),
    );
    const { service, ports, billing } = createInitiation();
    await expect(service.handleCheckoutCreated(event)).rejects.toThrow(
      "SHOPIFY_RECOVERY_CONSENT_RETRY_REQUIRED",
    );
    expect(ports.upsertRecovery).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
  });

  it.each(["PROVIDER_UNAVAILABLE", "PROVIDER_DRIFT", "NO_APPROVED_ASSIGNMENT"])(
    "refuses %s from the Admin-approved template preparer before billing",
    async (reason) => {
      mocks.automated.prepare.mockResolvedValue({
        kind: "unavailable",
        reason,
      });
      const { service, billing } = createInitiation();
      await expect(service.handleCheckoutCreated(event)).rejects.toMatchObject({
        name: "InitialPreparationDeferred",
        reason,
        dueAtMs: expect.any(Number),
      });
      expect(mocks.automated.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          shopId: "shop-1",
          recoveryId: "recovery-1",
          stage: "INITIAL",
          conversationLanguageTag: null,
          outreachAttemptId: attempt.id,
        }),
      );
      expect(mocks.attempt.getOrCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          recoveryId: "recovery-1",
          sequence: 1,
          recipient: "15551234567",
        }),
      );
      expect(billing.admit).not.toHaveBeenCalled();
      expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    },
  );

  it.each([
    "RECOVERY_UNAVAILABLE",
    "CHECKOUT_UNAVAILABLE",
    "IDENTITY_MISMATCH",
  ])("does not schedule preparation re-entry for %s", async (reason) => {
    mocks.automated.prepare.mockResolvedValueOnce({
      kind: "unavailable",
      reason,
    });
    const { service, billing } = createInitiation();
    await expect(service.handleCheckoutCreated(event)).resolves.toEqual(
      recovery,
    );
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.reserve).not.toHaveBeenCalled();
  });

  it("does not use the test recipient override in production", () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousTestRecipient = process.env.TEST_WHATSAPP_RECIPIENT;
    process.env.NODE_ENV = "production";
    process.env.TEST_WHATSAPP_RECIPIENT = "15550000000";
    const { service } = createInitiation();

    try {
      expect(() =>
        service.resolveRecipient({
          ...event,
          customer: { ...event.customer, phone: null },
        }),
      ).toThrow(
        "TEST_WHATSAPP_RECIPIENT is only available in development or test",
      );
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousTestRecipient === undefined)
        delete process.env.TEST_WHATSAPP_RECIPIENT;
      else process.env.TEST_WHATSAPP_RECIPIENT = previousTestRecipient;
    }
  });

  it("skips attempt, billable, and provider admission when the resume gate rejects", async () => {
    const { service, billing } = createInitiation();
    const admissionGate = vi.fn(async () => false);

    await service.handleCheckoutCreated(
      event,
      1,
      undefined,
      undefined,
      admissionGate,
    );

    expect(admissionGate).toHaveBeenCalledOnce();
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("durably blocks capacity-exhausted admissions without a failure code", async () => {
    const { service, billing, ports } = createInitiation({
      billing: {
        admit: vi.fn(async () => ({
          kind: "blocked" as const,
          reason: "capacity-exhausted",
        })),
      },
    });

    await service.handleCheckoutCreated(event);

    expect(ports.markRecoveryCapacityBlocked).toHaveBeenCalledWith(recovery.id);
    expect(mocks.attempt.markStatus).toHaveBeenCalledWith(
      attempt.id,
      "CAPACITY_BLOCKED",
    );
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
  });

  it("defers an actively suppressed recipient before attempt, billing, or provider admission", async () => {
    const until = new Date("2026-10-12T00:00:00Z");
    mocks.suppression.evaluate.mockResolvedValue({ kind: "suppressed", until });
    const { service, billing } = createInitiation();

    await service.handleCheckoutCreated(event);

    expect(mocks.suppression.evaluate).toHaveBeenCalledWith(
      "shop-1",
      "15551234567",
    );
    expect(mocks.suppression.deferDetectedRecovery).toHaveBeenCalledWith(
      recovery.id,
      "shop-1",
      until,
      undefined,
    );
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("keeps active suppression non-billable when expiry enqueue fails", async () => {
    const enqueueError = new Error("queue unavailable");
    mocks.suppression.evaluate.mockResolvedValue({
      kind: "suppressed",
      until: new Date("2026-10-12T00:00:00Z"),
    });
    mocks.suppression.deferDetectedRecovery.mockRejectedValue(enqueueError);
    const { service, billing } = createInitiation();

    await expect(service.handleCheckoutCreated(event)).rejects.toBe(
      enqueueError,
    );

    expect(mocks.suppression.deferDetectedRecovery).toHaveBeenCalledOnce();
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("checks a changed current phone against its independent suppression key", async () => {
    const { service, billing } = createInitiation();
    mocks.suppression.evaluate.mockResolvedValue({
      kind: "suppressed",
      until: new Date("2026-10-12T00:00:00Z"),
    });

    await service.handleCheckoutCreated(event, 1, "447700900123");

    expect(mocks.suppression.evaluate).toHaveBeenCalledWith(
      "shop-1",
      "447700900123",
    );
    expect(mocks.suppression.deferDetectedRecovery).toHaveBeenCalledWith(
      recovery.id,
      "shop-1",
      expect.any(Date),
      undefined,
    );
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("passes the targeted wake-up lineage into the next suppression deferral", async () => {
    const until = new Date("2026-10-12T00:00:00Z");
    const wakeupTrigger = "recipient-suppression-recovery-1-1791763200000";
    mocks.suppression.evaluate.mockResolvedValue({ kind: "suppressed", until });
    const { service, billing } = createInitiation();

    await service.handleCheckoutCreated(event, 1, "15551234567", wakeupTrigger);

    expect(mocks.suppression.deferDetectedRecovery).toHaveBeenCalledWith(
      recovery.id,
      "shop-1",
      until,
      wakeupTrigger,
    );
    expect(mocks.attempt.getOrCreate).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("does not admit billing when conversation creation fails", async () => {
    const error = new Error("conversation unavailable");
    mocks.conversation.getOrCreateRecoveryConversation.mockRejectedValue(error);
    const { service, billing } = createInitiation();

    await expect(service.handleCheckoutCreated(event)).rejects.toBe(error);

    expect(billing.admit).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("classifies durable outreach progress before template preparation", async () => {
    const { service, billing } = createInitiation();

    await service.handleCheckoutCreated(event);

    expect(
      mocks.outbound.inspectInitialOutreachAdmission.mock
        .invocationCallOrder[0],
    ).toBeLessThan(mocks.automated.prepare.mock.invocationCallOrder[0]);
    expect(
      billing.revalidateExistingInitialOutreach.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.automated.prepare.mock.invocationCallOrder[0]);
  });

  it("marks revalidation blocks without durably blocking recovery or releasing admission", async () => {
    const { service, billing, ports } = createInitiation({
      billing: {
        revalidateBeforeProvider: vi.fn(async () => ({
          kind: "blocked" as const,
          reason: "policy-changed",
        })),
      },
    });

    await service.handleCheckoutCreated(event);

    expect(mocks.attempt.markStatus).toHaveBeenCalledWith(
      attempt.id,
      "CAPACITY_BLOCKED",
      {
        failureCode: "policy-changed",
      },
    );
    expect(ports.markRecoveryCapacityBlocked).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it.each(["reservation-expired", "unprepared-funding-released"] as const)(
    "reactivates %s only after successful initial preparation",
    async (reason) => {
      const { service, billing } = createInitiation({
        billing: {
          revalidateExistingInitialOutreach: vi
            .fn<RecoveryBillingService["revalidateExistingInitialOutreach"]>()
            .mockResolvedValueOnce({ kind: "held", reason })
            .mockResolvedValue({
              kind: "admitted",
              admission: admission as never,
              reservationId: "reservation-1",
            }),
        },
      });
      await service.handleCheckoutCreated(event);
      expect(billing.admit).not.toHaveBeenCalled();
      expect(billing.resumeUnpreparedInitialOutreach).toHaveBeenCalledWith({
        shopId: "shop-1",
        recoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
      });
      expect(mocks.automated.prepare.mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(billing.resumeUnpreparedInitialOutreach).mock
          .invocationCallOrder[0]!,
      );
      expect(billing.revalidateBeforeProvider).not.toHaveBeenCalled();
      expect(mocks.outbound.reserve).toHaveBeenCalledOnce();
      expect(mocks.outbound.resumeInitialTemplate).toHaveBeenCalledOnce();
    },
  );

  it("defers unprepared initial funding when reactivation is blocked", async () => {
    const { service, billing } = createInitiation({
      billing: {
        revalidateExistingInitialOutreach: vi.fn(async () => ({
          kind: "held" as const,
          reason: "reservation-expired" as const,
        })),
        resumeUnpreparedInitialOutreach: vi.fn(async () => ({
          kind: "blocked" as const,
          reason: "reservation-in-flight" as const,
        })),
      },
    });
    await expect(service.handleCheckoutCreated(event)).rejects.toMatchObject({
      name: "InitialMarketingDeferred",
      reason: "initial-funding-deferred",
    });
    expect(billing.admit).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.outbound.reserve).not.toHaveBeenCalled();
    expect(mocks.outbound.resumeInitialTemplate).not.toHaveBeenCalled();
  });

  it("retains existing credit when final consent revalidation fails technically", async () => {
    const error = new Error("consent storage unavailable");
    mocks.consent.evaluateReentry
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(error);
    const { service, billing } = createInitiation({
      billing: {
        revalidateExistingInitialOutreach: vi.fn(async () => ({
          kind: "admitted" as const,
          admission,
          reservationId: "reservation-1",
        })),
      },
    });

    await expect(service.handleCheckoutCreated(event)).rejects.toBe(error);

    expect(billing.admit).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.outbound.resumeInitialTemplate).not.toHaveBeenCalled();
  });

  it("retains existing credit when offer validation fails technically", async () => {
    const error = new Error("offer source unavailable");
    mocks.automated.validateAdmission.mockRejectedValueOnce(error);
    const { service, billing } = createInitiation({
      billing: {
        revalidateExistingInitialOutreach: vi.fn(async () => ({
          kind: "admitted" as const,
          admission,
          reservationId: "reservation-1",
        })),
      },
    });

    await expect(service.handleCheckoutCreated(event)).rejects.toBe(error);

    expect(billing.admit).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.outbound.resumeInitialTemplate).not.toHaveBeenCalled();
  });

  it("preserves technical provider errors without inventing a definitive failed attempt", async () => {
    const error = new Error("provider unavailable");
    mocks.outbound.resumeInitialTemplate.mockRejectedValue(error);
    const { service, billing } = createInitiation();

    await expect(service.handleCheckoutCreated(event)).rejects.toBe(error);

    expect(billing.handleProviderFailure).not.toHaveBeenCalled();
    expect(mocks.attempt.markStatus).not.toHaveBeenCalledWith(
      attempt.id,
      "FAILED",
      {
        failureCode: "PROVIDER_FAILURE",
      },
    );
  });

  it.each([0, 1])(
    "records a final refusal only through the guarded attempt transition (count=%s)",
    async (count) => {
      mocks.outbound.resumeInitialTemplate.mockResolvedValue({
        kind: "suppressed",
        reason: "TEMPLATE_REGISTRATION_UNAVAILABLE",
      });
      mocks.attempt.markInitialFailureIfOpen.mockResolvedValue({ count });
      const { service, billing } = createInitiation();

      await expect(service.handleCheckoutCreated(event)).resolves.toEqual(
        recovery,
      );
      expect(billing.releaseBeforeProvider).toHaveBeenCalledWith(admission);
      expect(mocks.attempt.markInitialFailureIfOpen).toHaveBeenCalledOnce();
      expect(mocks.attempt.markInitialFailureIfOpen).toHaveBeenCalledWith({
        shopId: recovery.shopId,
        recoveryId: recovery.id,
        outreachAttemptId: attempt.id,
        reason: "TEMPLATE_REGISTRATION_UNAVAILABLE",
      });
      expect(mocks.attempt.markStatus).not.toHaveBeenCalled();
      expect(billing.settleConfirmedInitialOutreach).not.toHaveBeenCalled();
    },
  );

  it("retains the ordinary failure transition when reservation itself is refused", async () => {
    mocks.outbound.reserve.mockResolvedValue({
      kind: "suppressed",
      reason: "normal-cap-reached",
    });
    const { service, billing } = createInitiation();

    await service.handleCheckoutCreated(event);

    expect(billing.releaseBeforeProvider).toHaveBeenCalledWith(admission);
    expect(mocks.outbound.resumeInitialTemplate).not.toHaveBeenCalled();
    expect(mocks.attempt.markInitialFailureIfOpen).toHaveBeenCalledWith({
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      outreachAttemptId: attempt.id,
      reason: "normal-cap-reached",
    });
    expect(mocks.attempt.markStatus).not.toHaveBeenCalled();
  });

  it("finalizes a duplicate only when its durable message is confirmed", async () => {
    mocks.outbound.resumeInitialTemplate.mockResolvedValue({
      kind: "suppressed",
      reason: "duplicate",
    });
    const { service, billing } = createInitiation();

    await service.handleCheckoutCreated(event);

    expect(billing.settleConfirmedInitialOutreach).toHaveBeenCalledWith({
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      outreachAttemptId: attempt.id,
      outboundMessageId: confirmedMessage.id,
    });
    expect(
      mocks.initialOutreachFinalizer.finalizeConfirmedInitial,
    ).toHaveBeenCalledWith({
      shopId: recovery.shopId,
      checkoutRecoveryId: recovery.id,
      outreachAttemptId: attempt.id,
      outboundMessageId: confirmedMessage.id,
      sentAt,
      followUpDueAt: null,
    });
  });

  it("retries a failed notice from the same confirmed idempotent admission without another provider send", async () => {
    const persistenceError = new Error("Support notice unavailable");
    mocks.initialOutreachFinalizer.finalizeConfirmedInitial
      .mockRejectedValueOnce(persistenceError)
      .mockResolvedValueOnce({
        outcome: "replayed",
        outreachAttemptId: attempt.id,
      });
    const { service, billing } = createInitiation();

    await expect(service.handleCheckoutCreated(event)).rejects.toBe(
      persistenceError,
    );
    expect(mocks.outbound.resumeInitialTemplate).toHaveBeenCalledTimes(1);
    expect(mocks.outbound.resumeInitialTemplate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        outreachAttemptId: attempt.id,
      }),
    );

    mocks.outbound.resumeInitialTemplate.mockResolvedValue({
      kind: "suppressed",
      reason: "duplicate",
    });
    await expect(service.handleCheckoutCreated(event)).resolves.toEqual(
      recovery,
    );

    expect(mocks.outbound.resumeInitialTemplate).toHaveBeenCalledTimes(2);
    expect(mocks.outbound.resumeInitialTemplate.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        outreachAttemptId: attempt.id,
      }),
    );
    expect(mocks.outbound.findExistingAdmission).toHaveBeenCalledTimes(2);
    expect(
      mocks.initialOutreachFinalizer.finalizeConfirmedInitial,
    ).toHaveBeenCalledTimes(2);
    expect(billing.settleConfirmedInitialOutreach).toHaveBeenCalledTimes(2);
    expect(billing.settleConfirmedInitialOutreach).toHaveBeenCalledWith({
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      outreachAttemptId: attempt.id,
      outboundMessageId: confirmedMessage.id,
    });
  });

  it.each([
    [
      "pending",
      {
        id: "message-1",
        conversationId: "conversation-1",
        status: "PENDING",
        sentAt: null,
      },
      /still pending/,
    ],
    ["missing", null, /has no durable message/],
  ])(
    "keeps duplicate %s admission non-convergent",
    async (_label, durableMessage, expectedError) => {
      mocks.outbound.resumeInitialTemplate.mockResolvedValue({
        kind: "suppressed",
        reason: "duplicate",
      });
      mocks.outbound.findExistingAdmission.mockResolvedValue(durableMessage);
      const { service, billing } = createInitiation();

      await expect(service.handleCheckoutCreated(event)).rejects.toThrow(
        expectedError,
      );

      expect(billing.commitSuccessfulInitiation).not.toHaveBeenCalled();
      expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
      expect(mocks.attempt.markStatus).not.toHaveBeenCalled();
    },
  );

  it("finalizes successful sends and transitions the recovery using provider sentAt", async () => {
    const { service, billing } = createInitiation();

    await service.handleCheckoutCreated(event);

    expect(billing.settleConfirmedInitialOutreach).toHaveBeenCalledWith({
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      outreachAttemptId: attempt.id,
      outboundMessageId: confirmedMessage.id,
    });
    expect(mocks.attempt.getOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: "15551234567",
      }),
    );
    expect(mocks.outbound.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `recovery-outreach:${attempt.id}`,
        recoveryCreditSourceKey: admission.sourceKey,
        initialOutreach: expect.objectContaining({
          outreachAttemptId: attempt.id,
        }),
      }),
    );
    expect(mocks.outbound.resumeInitialTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        outreachAttemptId: attempt.id,
        template: expect.objectContaining({ to: attempt.recipient }),
      }),
    );
    expect(
      mocks.initialOutreachFinalizer.finalizeConfirmedInitial,
    ).toHaveBeenCalledWith({
      shopId: recovery.shopId,
      checkoutRecoveryId: recovery.id,
      outreachAttemptId: attempt.id,
      outboundMessageId: confirmedMessage.id,
      sentAt,
      followUpDueAt: null,
    });
    expect(mocks.prisma.checkoutRecovery.updateMany).toHaveBeenCalledWith({
      where: { id: recovery.id, shopId: recovery.shopId, status: "DETECTED" },
      data: {
        status: "MESSAGE_SENT",
        messageSentAt: sentAt,
        admissionBlockedAt: null,
        admissionBlockReason: null,
      },
    });
  });

  it("persists and sends the exact canonical BACKGROUND-007 recipient", async () => {
    const { service } = createInitiation();

    await service.handleCheckoutCreated(event, 1, "+1 (555) 123-4567");

    expect(mocks.attempt.getOrCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: "15551234567",
      }),
    );
    expect(mocks.outbound.resumeInitialTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        outreachAttemptId: attempt.id,
        template: expect.objectContaining({ to: "15551234567" }),
      }),
    );
  });

  it("sends neutral fallback through the same billing and idempotent attempt without offer admission", async () => {
    mocks.automated.prepare.mockResolvedValueOnce({
      kind: "prepared",
      prepared: {
        purpose: "INITIAL_NO_OFFER",
        providerTemplateName: "approved_initial_no_offer",
        canonicalLanguageTag: "en-GB",
        providerLanguageCode: "en_GB",
      },
      send: {
        templateName: "approved_initial_no_offer",
        languageCode: "en_GB",
        templateRegistration: { shopId: "shop-1", purpose: "INITIAL_NO_OFFER" },
        recoveryPromise: { kind: "NO_OFFER" },
      },
    } as never);
    const { service, billing } = createInitiation();

    await service.handleCheckoutCreated(event);

    expect(billing.admit).toHaveBeenCalledOnce();
    expect(mocks.outbound.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "recovery-outreach:attempt-1",
        recoveryCreditSourceKey: admission.sourceKey,
        recoveryPromise: { kind: "NO_OFFER" },
      }),
    );
    expect(mocks.outbound.resumeInitialTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        outreachAttemptId: attempt.id,
        template: expect.objectContaining({
          recoveryPromise: { kind: "NO_OFFER" },
        }),
      }),
    );
    expect(mocks.automated.validateAdmission).not.toHaveBeenCalled();
    expect(
      mocks.initialOutreachFinalizer.finalizeConfirmedInitial,
    ).toHaveBeenCalledOnce();
  });

  it("defers with the same funding when late offer admission detects source churn", async () => {
    // The IMAGE preparation completed and produced a verified immutable URL,
    // but current price admission is stale. Prepared media is not send authority.
    mocks.automated.prepare.mockResolvedValueOnce({
      kind: "prepared",
      admissionToken: {
        shopId: "shop-1",
        checkoutRecoveryId: "recovery-1",
        outreachAttemptId: "attempt-1",
        generation: 1,
        fingerprint: "fingerprint",
        mode: "FIXED",
        authorisedDiscountIds: ["discount-1"],
        priceReconciliation: null,
        sourceFence: null,
      },
      prepared: {
        purpose: "INITIAL_CODE_OFFER",
        providerTemplateName: "checkout_recovery",
        canonicalLanguageTag: "en-US",
        providerLanguageCode: "en_US",
      },
      send: {
        templateName: "checkout_recovery",
        languageCode: "en_US",
        imageHeader: {
          link: "https://media.modainteract.com/outreach-products/shopify/shop/2026/10/31/attempt-1/p-abc/v-none/sha256-def.jpg",
        },
        templateRegistration: {
          shopId: "shop-1",
          purpose: "INITIAL_CODE_OFFER",
        },
        recoveryPromise: {
          kind: "CODE_OFFER",
          providerDiscountId: "discount-1",
          code: "SAVE10",
        },
      },
    } as never);
    mocks.automated.validateAdmission.mockResolvedValueOnce(false);
    const { service, billing } = createInitiation();

    await expect(service.handleCheckoutCreated(event)).rejects.toMatchObject({
      name: "InitialPreparationDeferred",
      reason: "OFFER_SOURCE_CHANGED_BEFORE_PERMIT",
    });

    expect(mocks.automated.validateAdmission).toHaveBeenCalledOnce();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.outbound.reserve).not.toHaveBeenCalled();
    expect(mocks.outbound.resumeInitialTemplate).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    expect(billing.commitSuccessfulInitiation).not.toHaveBeenCalled();
    expect(
      mocks.initialOutreachFinalizer.finalizeConfirmedInitial,
    ).not.toHaveBeenCalled();
    expect(mocks.prisma.checkoutRecovery.updateMany).not.toHaveBeenCalled();
    expect(mocks.attempt.markWaitingAfterConfirmedSend).not.toHaveBeenCalled();
    expect(billing.handleProviderFailure).not.toHaveBeenCalled();

    // Simulate the retained reservation returned by the existing SQL preflight
    // on the next execution. The worker must not request another credit.
    vi.mocked(billing.revalidateExistingInitialOutreach).mockResolvedValue({
      kind: "admitted",
      admission: admission as never,
      reservationId: "reservation-1",
    });
    await service.handleCheckoutCreated(event);
    expect(billing.admit).toHaveBeenCalledOnce();
    expect(mocks.outbound.reserve).toHaveBeenCalledOnce();
    expect(mocks.outbound.resumeInitialTemplate).toHaveBeenCalledOnce();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
  });

  it.each(
    (
      [
        "TEMPLATE_PROVIDER_STATUS_STALE",
        "sender-assignment-unavailable",
        "recipient-suppressed",
        "MODERATION_ALLOWANCE_STALE",
      ] as const
    ).flatMap((reason) =>
      (["prepared", "held", "confirmed"] as const).map(
        (kind) => [reason, kind] as const,
      ),
    ),
  )(
    "does not release or close an initial after %s with %s evidence",
    async (reason, kind) => {
      mocks.outbound.resumeInitialTemplate.mockResolvedValue({
        kind: "suppressed",
        reason,
        deliveryOutcome: classifyRefusal(
          reason,
          reason === "MODERATION_ALLOWANCE_STALE"
            ? "moderation"
            : "final_permit",
        ),
      });
      const message = { ...confirmedMessage, status: "PENDING", sentAt: null };
      mocks.outbound.inspectInitialOutreachAdmission
        .mockResolvedValueOnce({ kind: "absent" })
        .mockResolvedValueOnce(
          kind === "held"
            ? { kind, reason: "provider-outcome-unknown" }
            : {
                kind,
                message: kind === "confirmed" ? confirmedMessage : message,
              },
        );
      const { service, billing } = createInitiation();
      await expect(service.handleCheckoutCreated(event)).rejects.toMatchObject({
        name:
          kind === "prepared"
            ? "InitialPreparationDeferred"
            : "InitialOutreachHeldError",
        reason: kind === "prepared" ? reason : "provider-outcome-unknown",
      });
      expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
      expect(mocks.attempt.markInitialFailureIfOpen).not.toHaveBeenCalled();
      expect(billing.settleConfirmedInitialOutreach).not.toHaveBeenCalled();
    },
  );

  it("repairs initial follow-up scheduling for an already-sent recovery", async () => {
    const dueAt = new Date("2026-09-17T10:00:00Z");
    mocks.prisma.checkoutRecovery.findUnique.mockResolvedValue({
      ...recovery,
      status: "MESSAGE_SENT",
      outreachAttempts: [
        {
          sequence: 1,
          status: "WAITING_FOR_RESPONSE",
          sentAt,
          followUpDueAt: dueAt,
          customerRespondedAt: null,
        },
      ],
    });
    const { service } = createInitiation({
      recovery: { ...recovery, status: "MESSAGE_SENT" },
    });

    await service.handleCheckoutCreated(event);

    expect(mocks.followUp.schedule).toHaveBeenCalledWith(
      { checkoutRecoveryId: recovery.id, sequence: 2 },
      dueAt,
    );
  });
});

describe("sender inventory admission", () => {
  it("holds before credit/template/provider without replacing the initial attempt", async () => {
    mocks.senderPool.allocate.mockResolvedValue({
      kind: "held",
      reason: "sender-inventory-unavailable",
    });
    const { service, billing } = createInitiation();
    const event = {
      shop: "store.myshopify.com",
      checkoutToken: "checkout-1",
      customer: { phone: "+15551234567" },
    };
    await service.handleCheckoutCreated(event as never);
    expect(mocks.senderPool.allocate).toHaveBeenCalledWith({
      conversationId: "conversation-1",
      canonicalRecipient: attempt.recipient,
      initialAttemptId: attempt.id,
    });
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.automated.prepare).not.toHaveBeenCalled();
    expect(mocks.outbound.reserve).not.toHaveBeenCalled();
  });
});
