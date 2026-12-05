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

const mocks = vi.hoisted(() => ({
  prisma: {
    checkoutRecovery: { findUnique: vi.fn(), updateMany: vi.fn() },
    conversationMessage: { findFirst: vi.fn(), findUnique: vi.fn() },
    recoveryOutreachAttempt: { findUnique: vi.fn() },
    usageEvent: { findUnique: vi.fn() },
  },
  lock: { withCheckoutLock: vi.fn() },
  wooLock: { withCheckoutLock: vi.fn() },
  wooOrders: { read: vi.fn() },
  wooRecipient: { resolveStoredRecipient: vi.fn() },
  outbound: {
    getProviderAccountId: vi.fn(),
    sendTemplate: vi.fn(),
    resumeScheduledFollowUpTemplate: vi.fn(),
    findExistingAdmission: vi.fn(),
  },
  automated: { prepare: vi.fn() },
  preparedInspection: vi.fn(),
  preparedFundingRecovery: vi.fn(),
  eligibility: { evaluate: vi.fn() },
  attempt: {
    markNoResponseIfWaiting: vi.fn(),
    getOrCreate: vi.fn(),
    markEngagedFromInbound: vi.fn(),
    markStatus: vi.fn(),
    markWaitingAfterConfirmedSend: vi.fn(),
  },
  policy: { resolve: vi.fn() },
  claim: { claimSequenceTwo: vi.fn(), releaseScheduledClaim: vi.fn() },
  consent: { preflight: vi.fn() },
  message: { buildRecoveryTemplateDescriptor: vi.fn() },
  recipientResolver: { resolveForCustomerInShop: vi.fn() },
  followUp: { schedule: vi.fn() },
  suppression: { evaluate: vi.fn() },
}));

vi.mock("../../../../src/lib/db.js", () => ({ default: mocks.prisma }));
vi.mock(
  "../../../../src/services/pending-recovery-candidate.service.js",
  () => ({
    pendingRecoveryCandidateService: mocks.lock,
  }),
);
vi.mock(
  "../../../../src/services/woocommerce-recovery-consent.service.js",
  () => ({ wooRecoveryConsentReader: mocks.wooRecipient }),
);
vi.mock(
  "../../../../src/services/outbound-whatsapp-admission.service.js",
  () => ({
    outboundWhatsAppAdmissionService: mocks.outbound,
  }),
);
vi.mock(
  "../../../../src/services/recovery-allowance/prepared-scheduled-follow-up.js",
  () => ({
    inspectPreparedScheduledFollowUp: mocks.preparedInspection,
  }),
);
vi.mock(
  "../../../../src/services/recovery-allowance/prepared-scheduled-follow-up-funding.js",
  () => ({
    recoverPreparedScheduledFollowUpFunding: mocks.preparedFundingRecovery,
  }),
);
vi.mock(
  "../../../../src/services/recovery-template-integration/automated-recovery-template.service.js",
  () => ({
    automatedRecoveryTemplateService: mocks.automated,
  }),
);
vi.mock(
  "../../../../src/services/shop-execution-eligibility.service.js",
  () => ({
    shopExecutionEligibilityService: mocks.eligibility,
  }),
);
vi.mock(
  "../../../../src/services/recovery-outreach-attempt.service.js",
  () => ({
    recoveryOutreachAttemptService: mocks.attempt,
  }),
);
vi.mock("../../../../src/services/recovery-policy.service.js", () => ({
  recoveryPolicyService: mocks.policy,
}));
vi.mock("../../../../src/services/conversation.message.service.js", () => ({
  conversationMessageService: mocks.message,
}));
vi.mock(
  "../../../../src/services/checkout-recovery/recovery-recipient-resolver.service.js",
  () => ({ recoveryRecipientResolverService: mocks.recipientResolver }),
);
vi.mock(
  "../../../../src/services/recovery-outreach-follow-up.service.js",
  () => ({ recoveryOutreachFollowUpService: mocks.followUp }),
);
vi.mock(
  "../../../../src/services/checkout-recovery/recovery-recipient-suppression-admission.service.js",
  () => ({
    recoveryRecipientSuppressionAdmissionService: mocks.suppression,
  }),
);

import { AllowanceHeld } from "../../../../src/services/recovery-allowance/storage.js";
import type { ScheduledFollowUpFunding } from "../../../../src/services/recovery-allowance/scheduled-follow-up-funding.js";
import type { RecoveryBillingService } from "../../../../src/services/recovery-billing.service.js";
import { RecoveryOutreachFinalizationService } from "../../../../src/services/checkout-recovery/recovery-outreach-finalization.service.js";
import { RecoveryOutreachFollowUpProcessorService } from "../../../../src/services/checkout-recovery/recovery-outreach-follow-up-processor.service.js";

const sentAt = new Date("2026-09-16T10:00:00Z");
const dueAt = new Date("2026-09-16T11:00:00Z");
const recovery = {
  id: "recovery-1",
  shopId: "shop-1",
  checkoutToken: "checkout-1",
  customerId: "customer-1",
  status: "MESSAGE_SENT",
  shop: { domain: "shop.test", status: "ACTIVE", platform: "SHOPIFY" },
  outreachAttempts: [
    {
      id: "attempt-1",
      sequence: 1,
      trigger: "INITIAL",
      recipient: "15551234567",
      status: "WAITING_FOR_RESPONSE",
      sentAt,
      followUpDueAt: dueAt,
      outboundMessageId: "message-1",
    },
  ],
  conversation: {
    id: "conversation-1",
    languageTag: "fr-CA",
    countryCode: "CA",
  },
  customer: { phone: "+15551234567" },
};
const attempt = {
  id: "attempt-2",
  sequence: 2,
  recipient: "15551234567",
  followUpDueAt: null,
};
const admission = { kind: "paid", sourceKey: "recovery:shop-1:recovery-1" };
const confirmedMessage = {
  id: "message-2",
  conversationId: "conversation-1",
  status: "SENT",
  sentAt: new Date("2026-09-16T11:01:00Z"),
};

function createProcessor(
  billingOverrides: Partial<RecoveryBillingService> = {},
) {
  const billing = {
    admit: vi.fn(async () => ({ kind: "admitted" as const, admission })),
    revalidateBeforeProvider: vi.fn(async () => ({
      kind: "admitted" as const,
      admission,
    })),
    releaseBeforeProvider: vi.fn(async () => undefined),
    handleProviderFailure: vi.fn(async () => undefined),
    commitSuccessfulInitiation: vi.fn(async () => undefined),
    ...billingOverrides,
  } as unknown as RecoveryBillingService;
  const finalizer = new RecoveryOutreachFinalizationService(billing);
  // This suite exercises follow-up behavior after durable ownership/claim checks.
  // Inject those collaborators; their SQL and locks have separate tests.
  const ownership = {
    readTurnOwnership: vi.fn(async () => ({
      mode: "AI",
      shopId: "shop-1",
      revision: 4,
    })),
  };
  const allowance = {
    limits: vi.fn(async () => ({
      outboundHardLimit: 20,
      terminalMessageReservedSlots: 1,
    })),
    beginFollowUp: vi.fn(async () => ({ id: "allowance-2", token: "lease-2" })),
    attachFollowUp: vi.fn(async () => {}),
    resumeScheduledFollowUpFunding: vi.fn(
      async (): Promise<ScheduledFollowUpFunding> => ({ kind: "absent" }),
    ),
  };
  return {
    allowance,
    processor: new RecoveryOutreachFollowUpProcessorService(
      billing,
      finalizer,
      mocks.claim as never,
      ownership as never,
      mocks.consent as never,
      allowance,
      mocks.wooLock,
      mocks.wooOrders,
    ),
    billing,
  };
}

function setRecovery(value: unknown = recovery) {
  mocks.prisma.checkoutRecovery.findUnique
    .mockResolvedValueOnce({
      shopId: "shop-1",
      checkoutToken: "checkout-1",
      shop: {
        platform:
          (value as typeof recovery | null)?.shop?.platform ?? "SHOPIFY",
      },
    })
    .mockResolvedValueOnce(value);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lock.withCheckoutLock.mockImplementation(
    async (_shopId, _checkoutToken, callback) => callback(),
  );
  mocks.wooLock.withCheckoutLock.mockImplementation(
    async (_shopId, _checkoutToken, callback) => callback(),
  );
  mocks.wooOrders.read.mockResolvedValue({ kind: "none-observed" });
  mocks.wooRecipient.resolveStoredRecipient.mockResolvedValue("15551234567");
  mocks.prisma.checkoutRecovery.findUnique.mockResolvedValue(null);
  mocks.prisma.checkoutRecovery.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.conversationMessage.findFirst.mockResolvedValue(null);
  mocks.prisma.conversationMessage.findUnique.mockResolvedValue(null);
  mocks.prisma.usageEvent.findUnique.mockResolvedValue(null);
  mocks.prisma.recoveryOutreachAttempt.findUnique.mockResolvedValue({
    ...attempt,
    initiatedBy: "AUTOMATION",
    initiationKey: `scheduled-no-response:${recovery.id}`,
    status: "PENDING",
    outboundMessageId: null,
  });
  mocks.consent.preflight.mockResolvedValue({
    kind: "allowed",
    snapshot: null,
  });
  mocks.claim.releaseScheduledClaim.mockResolvedValue(true);
  mocks.claim.claimSequenceTwo.mockResolvedValue({
    kind: "claimed",
    attemptId: attempt.id,
    billingSource: `recovery-outreach:${attempt.id}`,
  });
  mocks.outbound.getProviderAccountId.mockReturnValue("provider-1");
  mocks.outbound.sendTemplate.mockResolvedValue({ kind: "admitted" });
  mocks.outbound.resumeScheduledFollowUpTemplate.mockResolvedValue({
    kind: "admitted",
    messageId: confirmedMessage.id,
  });
  mocks.preparedFundingRecovery.mockReset().mockResolvedValue({
    kind: "held",
    reason: "scheduled-follow-up-evidence-unavailable",
  });
  mocks.preparedInspection.mockReset().mockResolvedValue({
    kind: "held",
    reason: "scheduled-follow-up-evidence-unavailable",
  });
  mocks.outbound.findExistingAdmission.mockResolvedValue(confirmedMessage);
  mocks.automated.prepare.mockResolvedValue({
    kind: "prepared",
    prepared: {
      purpose: "FOLLOW_UP_NO_OFFER",
      providerTemplateName: "follow_up",
      canonicalLanguageTag: "fr-CA",
      providerLanguageCode: "fr_CA",
    },
    send: {
      templateName: "follow_up",
      languageCode: "fr_CA",
      templateRegistration: { shopId: "shop-1", purpose: "FOLLOW_UP_NO_OFFER" },
      recoveryPromise: { kind: "NO_OFFER" },
    },
  });
  mocks.eligibility.evaluate.mockResolvedValue({ allowed: true });
  mocks.attempt.markNoResponseIfWaiting.mockResolvedValue({ count: 1 });
  mocks.attempt.getOrCreate.mockResolvedValue({
    id: "attempt-1",
    status: "NO_RESPONSE",
  });
  mocks.attempt.markStatus.mockResolvedValue(undefined);
  mocks.attempt.markEngagedFromInbound.mockResolvedValue(undefined);
  mocks.attempt.markWaitingAfterConfirmedSend.mockResolvedValue({ count: 1 });
  mocks.policy.resolve.mockResolvedValue({});
  mocks.recipientResolver.resolveForCustomerInShop.mockResolvedValue(
    "15551234567",
  );
  mocks.message.buildRecoveryTemplateDescriptor.mockReturnValue(
    "follow-up-template",
  );
  mocks.suppression.evaluate.mockResolvedValue({ kind: "allowed" });
});

describe("RecoveryOutreachFollowUpProcessorService", () => {
  const wooRecovery = {
    ...recovery,
    shop: { ...recovery.shop, platform: "WOOCOMMERCE" },
  };

  it("dispatches a Woo follow-up through the same claim, allowance and billing path", async () => {
    setRecovery(wooRecovery);
    const { processor, billing, allowance } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "sent",
      attemptId: attempt.id,
    });
    expect(mocks.wooLock.withCheckoutLock).toHaveBeenCalledWith(
      "shop-1",
      "checkout-1",
      expect.any(Function),
    );
    expect(mocks.lock.withCheckoutLock).not.toHaveBeenCalled();
    expect(mocks.wooOrders.read).toHaveBeenCalledWith({
      shopId: "shop-1",
      checkoutToken: "checkout-1",
    });
    expect(mocks.wooRecipient.resolveStoredRecipient).toHaveBeenCalledWith(
      "customer-1",
      "shop-1",
    );
    expect(
      mocks.recipientResolver.resolveForCustomerInShop,
    ).not.toHaveBeenCalled();
    expect(mocks.consent.preflight).toHaveBeenCalledWith({
      shopId: "shop-1",
      recoveryId: recovery.id,
      recipient: attempt.recipient,
    });
    expect(mocks.claim.claimSequenceTwo).toHaveBeenCalledWith(
      expect.objectContaining({
        initiator: "scheduled_no_response",
        recoveryId: recovery.id,
        recipient: attempt.recipient,
      }),
    );
    expect(allowance.beginFollowUp).toHaveBeenCalledOnce();
    expect(billing.admit).toHaveBeenCalledOnce();
    expect(mocks.outbound.sendTemplate).toHaveBeenCalledOnce();
    expect(billing.commitSuccessfulInitiation).toHaveBeenCalledOnce();
  });

  it.each([
    { kind: "order-paid", orderId: "woo-order" },
    { kind: "ambiguous", reason: "conflicting-events" },
  ])(
    "suppresses Woo observed order evidence before claiming or charging: $kind",
    async (order) => {
      setRecovery(wooRecovery);
      mocks.wooOrders.read.mockResolvedValueOnce(order);
      const { processor, billing } = createProcessor();
      await expect(processor.process(recovery.id)).resolves.toEqual({
        kind: "suppressed",
        reason: "observed-order-terminal",
      });
      expect(mocks.claim.claimSequenceTwo).not.toHaveBeenCalled();
      expect(billing.admit).not.toHaveBeenCalled();
      expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    },
  );

  it("does not claim or send when current Woo consent is denied", async () => {
    setRecovery(wooRecovery);
    mocks.consent.preflight.mockResolvedValueOnce({
      kind: "denied",
      reason: "stored-consent-denied",
    });
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "stored-consent-denied",
    });
    expect(mocks.claim.claimSequenceTwo).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("suppresses a missing recovery before acquiring a checkout lock", async () => {
    const { processor } = createProcessor();

    await expect(processor.process("missing")).resolves.toEqual({
      kind: "suppressed",
      reason: "missing-recovery",
    });

    expect(mocks.lock.withCheckoutLock).not.toHaveBeenCalled();
  });

  it("keeps due prerequisites ahead of terminal and engagement checks", async () => {
    const notDue = {
      ...recovery,
      outreachAttempts: [
        {
          ...recovery.outreachAttempts[0],
          followUpDueAt: new Date("2999-01-01"),
        },
      ],
    };
    setRecovery(notDue);
    const { processor } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "not-due",
    });

    expect(mocks.prisma.conversationMessage.findFirst).not.toHaveBeenCalled();
    expect(mocks.attempt.markNoResponseIfWaiting).not.toHaveBeenCalled();
  });

  it.each([
    ["131026", "recipient-undeliverable"],
    ["131049", "initial-delivery-failed"],
    [null, "initial-delivery-failed"],
  ] as const)(
    "suppresses a due follow-up after initial failure %s",
    async (providerFailureCode, reason) => {
      setRecovery();
      mocks.prisma.conversationMessage.findUnique.mockResolvedValueOnce({
        status: "FAILED",
        providerFailureCode,
      });
      const { processor, billing } = createProcessor();

      await expect(processor.process(recovery.id)).resolves.toEqual({
        kind: "suppressed",
        reason,
      });

      expect(mocks.prisma.conversationMessage.findUnique).toHaveBeenCalledWith({
        where: { id: "message-1" },
        select: { status: true, providerFailureCode: true },
      });
      expect(mocks.attempt.markNoResponseIfWaiting).not.toHaveBeenCalled();
      expect(mocks.claim.claimSequenceTwo).not.toHaveBeenCalled();
      expect(mocks.policy.resolve).not.toHaveBeenCalled();
      expect(mocks.automated.prepare).not.toHaveBeenCalled();
      expect(billing.admit).not.toHaveBeenCalled();
      expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["SENT", null],
    ["DELIVERED", "131026"],
  ])(
    "continues normal follow-up handling for %s message code %s",
    async (status, providerFailureCode) => {
      setRecovery();
      mocks.prisma.conversationMessage.findUnique.mockResolvedValueOnce({
        status,
        providerFailureCode,
      });
      const { processor } = createProcessor();

      await expect(processor.process(recovery.id)).resolves.toEqual({
        kind: "sent",
        attemptId: attempt.id,
      });

      expect(mocks.attempt.markNoResponseIfWaiting).toHaveBeenCalledWith(
        "attempt-1",
      );
      expect(mocks.outbound.sendTemplate).toHaveBeenCalledOnce();
    },
  );

  it.each([null, "+19999999999"])(
    "uses the current Shop-scoped phone when legacy Customer.phone is %s",
    async (legacyPhone) => {
      setRecovery({ ...recovery, customer: { phone: legacyPhone } });
      const { processor } = createProcessor();

      await expect(processor.process(recovery.id)).resolves.toEqual({
        kind: "sent",
        attemptId: attempt.id,
      });

      expect(
        mocks.recipientResolver.resolveForCustomerInShop,
      ).toHaveBeenCalledWith("customer-1", "shop-1");
      expect(mocks.claim.claimSequenceTwo).toHaveBeenCalledWith(
        expect.objectContaining({
          recoveryId: recovery.id,
          initiator: "scheduled_no_response",
          initiationKey: `scheduled-no-response:${recovery.id}`,
          recipient: "15551234567",
        }),
      );
      expect(mocks.outbound.sendTemplate).toHaveBeenCalledWith(
        expect.objectContaining({ to: attempt.recipient }),
      );
    },
  );

  it("does not claim, create an attempt, bill, or send when no current recipient exists", async () => {
    setRecovery();
    mocks.recipientResolver.resolveForCustomerInShop.mockResolvedValue(null);
    const { processor, billing } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "no-recipient",
    });

    expect(mocks.attempt.markNoResponseIfWaiting).not.toHaveBeenCalled();
    expect(mocks.claim.claimSequenceTwo).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("denies revoked stored permission before the one sequence-two claim or billing", async () => {
    setRecovery();
    mocks.consent.preflight.mockResolvedValue({
      kind: "denied",
      reason: "stored-consent-denied",
    });
    const { processor, billing } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "stored-consent-denied",
    });
    expect(mocks.consent.preflight).toHaveBeenCalledWith({
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      recipient: attempt.recipient,
    });
    expect(mocks.claim.claimSequenceTwo).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it.each(["PROVIDER_UNAVAILABLE", "PROVIDER_DRIFT", "NO_APPROVED_ASSIGNMENT"])(
    "releases the claimed sequence two on %s before reserving credits",
    async (reason) => {
      setRecovery();
      mocks.automated.prepare.mockResolvedValue({
        kind: "unavailable",
        reason,
      });
      const { processor, billing } = createProcessor();
      await expect(processor.process(recovery.id)).resolves.toEqual({
        kind: "follow-up-deferred",
        stage: "preparation",
        reason,
        dueAtMs: expect.any(Number),
      });
      expect(mocks.claim.claimSequenceTwo).toHaveBeenCalledOnce();
      expect(mocks.claim.releaseScheduledClaim).toHaveBeenCalledWith({
        recoveryId: recovery.id,
        attemptId: attempt.id,
        initiationKey: `scheduled-no-response:${recovery.id}`,
      });
      expect(billing.admit).not.toHaveBeenCalled();
      expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    },
  );

  it("releases a claimed sequence two after final stored consent revocation without a send", async () => {
    setRecovery();
    mocks.outbound.sendTemplate.mockResolvedValue({
      kind: "suppressed",
      reason: "conversation-invalid",
    });
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "conversation-invalid",
    });
    expect(billing.releaseBeforeProvider).toHaveBeenCalledWith(admission);
    expect(mocks.claim.releaseScheduledClaim).toHaveBeenCalledOnce();
    expect(mocks.attempt.markStatus).not.toHaveBeenCalledWith(
      attempt.id,
      "FAILED",
      expect.anything(),
    );
  });

  it("reschedules an actively suppressed follow-up without claiming, billing, or sending", async () => {
    setRecovery();
    const until = new Date("2026-10-12T00:00:00Z");
    mocks.suppression.evaluate.mockResolvedValue({ kind: "suppressed", until });
    const { processor, billing } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "WHATSAPP_RECIPIENT_SUPPRESSED",
    });

    expect(mocks.followUp.schedule).toHaveBeenCalledWith(
      { checkoutRecoveryId: recovery.id, sequence: 2 },
      until,
    );
    expect(mocks.attempt.markNoResponseIfWaiting).not.toHaveBeenCalled();
    expect(mocks.claim.claimSequenceTwo).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("suppresses terminal recovery after due prerequisites", async () => {
    setRecovery({ ...recovery, status: "CANCELLED" });
    const { processor } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "terminal",
    });

    expect(mocks.prisma.conversationMessage.findFirst).not.toHaveBeenCalled();
  });

  it("suppresses only a waiting sequence-two attempt as already sent", async () => {
    setRecovery({
      ...recovery,
      outreachAttempts: [
        ...recovery.outreachAttempts,
        { sequence: 2, status: "WAITING_FOR_RESPONSE" },
      ],
    });
    const { processor } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "already-sent",
    });

    expect(mocks.prisma.conversationMessage.findFirst).not.toHaveBeenCalled();
  });

  it("does not treat other sequence-two statuses as already sent", async () => {
    setRecovery({
      ...recovery,
      outreachAttempts: [
        ...recovery.outreachAttempts,
        { sequence: 2, status: "FAILED" },
      ],
    });
    const { processor } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "sent",
      attemptId: attempt.id,
    });

    expect(mocks.prisma.conversationMessage.findFirst).toHaveBeenCalledOnce();
    expect(mocks.claim.claimSequenceTwo).toHaveBeenCalledOnce();
  });

  it("detects inbound engagement before claiming no-response", async () => {
    setRecovery();
    mocks.prisma.conversationMessage.findFirst.mockResolvedValue({
      createdAt: new Date("2026-09-16T10:30:00Z"),
    });
    const { processor } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "engaged",
    });

    expect(mocks.attempt.markEngagedFromInbound).toHaveBeenCalledWith(
      recovery.id,
      expect.any(Date),
    );
    expect(mocks.attempt.markNoResponseIfWaiting).not.toHaveBeenCalled();
  });

  it("converges a lost no-response CAS by rereading engagement state", async () => {
    setRecovery();
    mocks.attempt.markNoResponseIfWaiting.mockResolvedValue({ count: 0 });
    mocks.attempt.getOrCreate.mockResolvedValue({
      id: "attempt-1",
      status: "ENGAGED",
    });
    const { processor } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "engaged",
    });

    expect(mocks.attempt.getOrCreate).toHaveBeenCalledWith({
      recoveryId: recovery.id,
      sequence: 1,
      policy: {},
      recipient: expect.anything(),
    });
    expect(mocks.claim.claimSequenceTwo).toHaveBeenCalledOnce();
    expect(mocks.claim.releaseScheduledClaim).toHaveBeenCalledOnce();
  });

  it("does not read or send sequence two when durable claim denies it", async () => {
    setRecovery();
    mocks.claim.claimSequenceTwo.mockResolvedValue({
      kind: "suppressed",
      reason: "human-controlled",
    });
    const { processor, billing } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "human-controlled",
    });

    expect(mocks.claim.claimSequenceTwo).toHaveBeenCalledOnce();
    expect(
      mocks.prisma.recoveryOutreachAttempt.findUnique,
    ).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("cancels sequence two when shop execution is denied", async () => {
    setRecovery();
    mocks.eligibility.evaluate.mockResolvedValue({
      allowed: false,
      reason: "SUBSCRIPTION_FROZEN",
    });
    const { processor } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "SUBSCRIPTION_FROZEN",
    });

    expect(mocks.claim.claimSequenceTwo).not.toHaveBeenCalled();
    expect(mocks.automated.prepare).not.toHaveBeenCalled();
  });

  it("uses durable conversation locale and defers unavailable templates", async () => {
    setRecovery();
    mocks.automated.prepare.mockResolvedValue({
      kind: "unavailable",
      reason: "NO_APPROVED_ASSIGNMENT",
    });
    const { processor } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "follow-up-deferred",
      stage: "preparation",
      reason: "NO_APPROVED_ASSIGNMENT",
      dueAtMs: expect.any(Number),
    });

    expect(mocks.automated.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: "FOLLOW_UP",
        conversationLanguageTag: "fr-CA",
        mediaAttemptId: attempt.id,
      }),
    );
    expect(mocks.claim.claimSequenceTwo).toHaveBeenCalledOnce();
    expect(mocks.claim.releaseScheduledClaim).toHaveBeenCalledOnce();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("defers capacity exhaustion without durably blocking the recovery", async () => {
    setRecovery();
    const { processor } = createProcessor({
      admit: vi.fn(async () => ({
        kind: "blocked" as const,
        reason: "capacity-exhausted",
      })),
    });

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "follow-up-deferred",
      stage: "capacity",
      reason: "capacity-exhausted",
      dueAtMs: expect.any(Number),
    });

    expect(mocks.claim.releaseScheduledClaim).toHaveBeenCalledWith({
      recoveryId: recovery.id,
      attemptId: attempt.id,
      initiationKey: `scheduled-no-response:${recovery.id}`,
    });
    expect(mocks.prisma.checkoutRecovery.updateMany).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it.each(["SHOPIFY", "WOOCOMMERCE"])(
    "resumes the existing sequence two after a NO_RESPONSE observation on %s",
    async (platform) => {
      setRecovery({
        ...recovery,
        shop: { ...recovery.shop, platform },
        outreachAttempts: [
          { ...recovery.outreachAttempts[0], status: "NO_RESPONSE" },
        ],
      });
      mocks.outbound.findExistingAdmission.mockResolvedValueOnce(null);
      const { processor, billing } = createProcessor();
      await expect(processor.process(recovery.id)).resolves.toEqual({
        kind: "sent",
        attemptId: attempt.id,
      });
      expect(mocks.outbound.findExistingAdmission).toHaveBeenCalledWith(
        `recovery-outreach:${attempt.id}`,
      );
      expect(billing.admit).toHaveBeenCalledOnce();
      expect(mocks.outbound.sendTemplate).toHaveBeenCalledOnce();
    },
  );

  it.each(["PENDING", "SENT", "FAILED"])(
    "does not re-enter funding after NO_RESPONSE with an existing %s message",
    async (status) => {
      setRecovery({
        ...recovery,
        outreachAttempts: [
          { ...recovery.outreachAttempts[0], status: "NO_RESPONSE" },
        ],
      });
      mocks.outbound.findExistingAdmission.mockResolvedValueOnce({
        ...confirmedMessage,
        status,
      });
      const { processor, billing } = createProcessor();
      await expect(processor.process(recovery.id)).resolves.toEqual({
        kind: "suppressed",
        reason: "already-claimed",
      });
      expect(mocks.automated.prepare).not.toHaveBeenCalled();
      expect(billing.admit).not.toHaveBeenCalled();
      expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
      expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    },
  );

  function prepareReplay() {
    setRecovery({
      ...recovery,
      outreachAttempts: [
        { ...recovery.outreachAttempts[0], status: "NO_RESPONSE" },
      ],
    });
    mocks.prisma.usageEvent.findUnique.mockResolvedValueOnce({ id: "usage-2" });
    mocks.preparedInspection.mockResolvedValue({
      kind: "ready",
      messageId: confirmedMessage.id,
      blockId: "allowance-2",
      admission,
    });
  }

  it("resumes an exact prepared original without a new message, allowance or reservation", async () => {
    prepareReplay();
    const { processor, billing, allowance } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "sent",
      attemptId: attempt.id,
    });
    expect(mocks.outbound.resumeScheduledFollowUpTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        attemptId: attempt.id,
        messageId: confirmedMessage.id,
        sourceKey: admission.sourceKey,
      }),
    );
    expect(billing.admit).not.toHaveBeenCalled();
    expect(allowance.beginFollowUp).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
    expect(billing.commitSuccessfulInitiation).toHaveBeenCalledTimes(1);
  });

  it("recovers the existing prepared funding without fresh allowance admission", async () => {
    prepareReplay();
    mocks.preparedInspection.mockResolvedValueOnce({
      kind: "held",
      reason: "scheduled-follow-up-funding-lineage",
    });
    mocks.preparedFundingRecovery.mockResolvedValueOnce({
      kind: "ready",
      messageId: confirmedMessage.id,
      blockId: "allowance-2",
      admission,
    });
    const { processor, billing, allowance } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toMatchObject({
      kind: "sent",
    });
    expect(mocks.preparedFundingRecovery).toHaveBeenCalledOnce();
    expect(mocks.outbound.resumeScheduledFollowUpTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: confirmedMessage.id,
        sourceKey: admission.sourceKey,
      }),
    );
    expect(allowance.beginFollowUp).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(billing.commitSuccessfulInitiation).toHaveBeenCalledOnce();
  });

  it("defers a prepared funding denial without discarding the claim or message", async () => {
    prepareReplay();
    mocks.preparedInspection.mockResolvedValueOnce({
      kind: "held",
      reason: "scheduled-follow-up-funding-unavailable",
    });
    mocks.preparedFundingRecovery.mockResolvedValueOnce({
      kind: "funding-deferred",
      reason: "capacity-exhausted",
    });
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toMatchObject({
      kind: "follow-up-deferred",
      stage: "funding",
      reason: "capacity-exhausted",
    });
    expect(
      mocks.outbound.resumeScheduledFollowUpTemplate,
    ).not.toHaveBeenCalled();
    expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "only defers a stale moderation refusal with renewed non-dispatch proof (%s)",
    async (stillReady) => {
      prepareReplay();
      mocks.outbound.resumeScheduledFollowUpTemplate.mockResolvedValueOnce({
        kind: "suppressed",
        reason: "conversation-invalid",
        deliveryOutcome: {
          stage: "moderation",
          reasonCode: "MODERATION_ALLOWANCE_STALE",
          providerDispatchState: "NOT_DISPATCHED",
        },
      });
      if (!stillReady)
        mocks.preparedInspection
          .mockResolvedValueOnce({
            kind: "ready",
            messageId: confirmedMessage.id,
            blockId: "allowance-2",
            admission,
          })
          .mockResolvedValueOnce({
            kind: "held",
            reason: "scheduled-follow-up-message-not-pre-permit",
          });
      const { processor, billing } = createProcessor();
      await expect(processor.process(recovery.id)).resolves.toMatchObject(
        stillReady
          ? {
              kind: "follow-up-deferred",
              stage: "prepared",
              reason: "MODERATION_ALLOWANCE_STALE",
            }
          : { kind: "suppressed", reason: "conversation-invalid" },
      );
      expect(mocks.preparedInspection).toHaveBeenCalledTimes(2);
      expect(billing.admit).not.toHaveBeenCalled();
      expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
      expect(billing.commitSuccessfulInitiation).not.toHaveBeenCalled();
    },
  );

  it("does not retry or release a prepared message with an unknown provider outcome", async () => {
    prepareReplay();
    const error = new Error("provider timeout");
    mocks.outbound.resumeScheduledFollowUpTemplate.mockRejectedValueOnce(error);
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).rejects.toBe(error);
    expect(billing.handleProviderFailure).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
  });

  it("holds a NO_RESPONSE replay if the original usage identity already exists", async () => {
    setRecovery({
      ...recovery,
      outreachAttempts: [
        { ...recovery.outreachAttempts[0], status: "NO_RESPONSE" },
      ],
    });
    mocks.prisma.usageEvent.findUnique.mockResolvedValueOnce({ id: "usage-2" });
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "already-claimed",
    });
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("does not re-enter funding when a historical follow-up message has lost its usage link", async () => {
    setRecovery({
      ...recovery,
      outreachAttempts: [
        { ...recovery.outreachAttempts[0], status: "NO_RESPONSE" },
      ],
    });
    mocks.outbound.findExistingAdmission.mockResolvedValueOnce(null);
    mocks.prisma.conversationMessage.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "historical-message" });
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "already-claimed",
    });
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("does not defer a preparation identity conflict", async () => {
    setRecovery();
    mocks.automated.prepare.mockResolvedValue({
      kind: "unavailable",
      reason: "IDENTITY_MISMATCH",
    });
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "template-unavailable",
    });
    expect(billing.admit).not.toHaveBeenCalled();
  });

  it("does not defer when the exact scheduled claim was not released", async () => {
    setRecovery();
    mocks.automated.prepare.mockResolvedValue({
      kind: "unavailable",
      reason: "NO_APPROVED_ASSIGNMENT",
    });
    mocks.claim.releaseScheduledClaim.mockResolvedValue(false);
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "template-unavailable",
    });
    expect(billing.admit).not.toHaveBeenCalled();
  });

  it("does not treat an in-flight reservation as available for replay", async () => {
    setRecovery();
    const { processor } = createProcessor({
      admit: vi.fn(async () => ({
        kind: "blocked" as const,
        reason: "reservation-in-flight" as const,
      })),
    });
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "capacity-blocked",
      reason: "reservation-in-flight",
    });
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("reuses exact existing funding without another capacity admission", async () => {
    setRecovery();
    const { processor, billing, allowance } = createProcessor();
    allowance.resumeScheduledFollowUpFunding.mockResolvedValue({
      kind: "admitted",
      admission: admission as never,
    });
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "sent",
      attemptId: attempt.id,
    });
    expect(billing.admit).not.toHaveBeenCalled();
    expect(allowance.resumeScheduledFollowUpFunding).toHaveBeenCalledWith({
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      attemptId: attempt.id,
      intent: { id: "allowance-2", token: "lease-2" },
    });
    expect(allowance.attachFollowUp).toHaveBeenCalledWith(
      { id: "allowance-2", token: "lease-2" },
      admission.sourceKey,
    );
  });

  it("retains the claim on an unproven existing funding source", async () => {
    setRecovery();
    const { processor, billing, allowance } = createProcessor();
    allowance.resumeScheduledFollowUpFunding.mockResolvedValue({
      kind: "held",
      reason: "reservation-in-flight",
    });
    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "capacity-blocked",
      reason: "reservation-in-flight",
    });
    expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("defers a live allowance lease without disturbing the current claim", async () => {
    setRecovery();
    const { processor, billing, allowance } = createProcessor();
    allowance.beginFollowUp.mockRejectedValue(
      new AllowanceHeld("follow-up-funding-leased"),
    );
    await expect(processor.process(recovery.id)).resolves.toMatchObject({
      kind: "follow-up-deferred",
      stage: "funding",
      reason: "follow-up-funding-leased",
    });
    expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
    expect(billing.admit).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("defers a known pre-message funding revalidation denial", async () => {
    setRecovery();
    const { processor, billing } = createProcessor({
      revalidateBeforeProvider: vi.fn(async () => ({
        kind: "blocked" as const,
        reason: "billing-period-reconciliation" as const,
      })),
    });
    await expect(processor.process(recovery.id)).resolves.toMatchObject({
      kind: "follow-up-deferred",
      stage: "funding",
      reason: "billing-period-reconciliation",
    });
    expect(mocks.claim.releaseScheduledClaim).toHaveBeenCalledOnce();
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).not.toHaveBeenCalled();
  });

  it("marks revalidation blocks without releasing or durably blocking recovery", async () => {
    setRecovery();
    const { processor, billing } = createProcessor({
      revalidateBeforeProvider: vi.fn(async () => ({
        kind: "blocked" as const,
        reason: "policy-changed",
      })),
    });

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "capacity-blocked",
      reason: "policy-changed",
    });

    expect(mocks.claim.releaseScheduledClaim).toHaveBeenCalledOnce();
    // Billing revalidation has already handled the blocked credit release.
    expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
    expect(mocks.prisma.checkoutRecovery.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["final_permit", "TEMPLATE_REGISTRATION_UNAVAILABLE"],
    ["final_permit", "sender-assignment-unavailable"],
    ["final_permit", "recipient-suppressed"],
    ["final_permit", "recipient-retry-cooldown"],
    ["moderation", "MODERATION_RETRY"],
    ["moderation", "MODERATION_ALLOWANCE_STALE"],
  ] as const)(
    "retains and defers a first-send refusal at %s: %s",
    async (stage, reasonCode) => {
      setRecovery();
      mocks.outbound.sendTemplate.mockResolvedValueOnce({
        kind: "suppressed",
        reason: "conversation-invalid",
        deliveryOutcome: {
          stage,
          reasonCode,
          providerDispatchState: "NOT_DISPATCHED",
        },
      });
      mocks.preparedInspection.mockResolvedValueOnce({
        kind: "ready",
        messageId: confirmedMessage.id,
        blockId: "allowance-2",
        admission,
      });
      const { processor, billing } = createProcessor();
      await expect(processor.process(recovery.id)).resolves.toMatchObject({
        kind: "follow-up-deferred",
        stage: "prepared",
        reason: reasonCode,
      });
      expect(mocks.outbound.sendTemplate).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedControlRevision: 4,
          scheduledFollowUp: {
            attemptId: attempt.id,
            recoveryId: recovery.id,
            sourceKey: admission.sourceKey,
          },
        }),
      );
      expect(mocks.preparedInspection).toHaveBeenCalledWith({
        shopId: recovery.shopId,
        recoveryId: recovery.id,
        conversationId: recovery.conversation.id,
        attemptId: attempt.id,
        recipient: attempt.recipient,
        expectedControlRevision: 4,
        sourceKey: admission.sourceKey,
      });
      expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
      expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
      expect(billing.commitSuccessfulInitiation).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      stage: "final_permit",
      reasonCode: "TEMPLATE_REGISTRATION_UNAVAILABLE",
      providerDispatchState: "NOT_DISPATCHED",
    },
    {
      stage: "preparation",
      reasonCode: "scheduled-follow-up-funding-unavailable",
      providerDispatchState: "NOT_DISPATCHED",
    },
    {
      stage: "final_permit",
      reasonCode: "already-admitted-or-sent",
      providerDispatchState: "UNKNOWN",
    },
  ])(
    "does not release an unproven retained first-send outcome: $reasonCode",
    async (deliveryOutcome) => {
      setRecovery();
      const result = {
        kind: "suppressed",
        reason: "conversation-invalid",
        deliveryOutcome,
      };
      mocks.outbound.sendTemplate.mockResolvedValueOnce(result);
      const { processor, billing } = createProcessor();
      await expect(processor.process(recovery.id)).resolves.toEqual(result);
      expect(billing.releaseBeforeProvider).not.toHaveBeenCalled();
      expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
      expect(billing.commitSuccessfulInitiation).not.toHaveBeenCalled();
    },
  );

  it("keeps explicit moderation denial on the existing cleanup path", async () => {
    setRecovery();
    const result = {
      kind: "suppressed",
      reason: "conversation-invalid",
      deliveryOutcome: {
        stage: "moderation",
        reasonCode: "MODERATION_BLOCKED",
        providerDispatchState: "NOT_DISPATCHED",
      },
    };
    mocks.outbound.sendTemplate.mockResolvedValueOnce(result);
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).resolves.toEqual(result);
    expect(mocks.preparedInspection).not.toHaveBeenCalled();
    expect(billing.releaseBeforeProvider).toHaveBeenCalledWith(admission);
    expect(mocks.claim.releaseScheduledClaim).toHaveBeenCalledOnce();
  });

  it("propagates a proven pre-permit interruption without closing the opener", async () => {
    setRecovery();
    const error = new Error("moderation transport interrupted");
    mocks.outbound.sendTemplate.mockRejectedValueOnce(error);
    mocks.preparedInspection.mockResolvedValueOnce({
      kind: "ready",
      messageId: confirmedMessage.id,
      blockId: "allowance-2",
      admission,
    });
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).rejects.toBe(error);
    expect(billing.handleProviderFailure).not.toHaveBeenCalled();
    expect(mocks.attempt.markStatus).not.toHaveBeenCalled();
    expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
  });

  it("propagates both errors when the failure evidence cannot be inspected", async () => {
    setRecovery();
    const error = new Error("send interrupted");
    const inspectionError = new Error("database unavailable");
    mocks.outbound.sendTemplate.mockRejectedValueOnce(error);
    mocks.preparedInspection.mockRejectedValueOnce(inspectionError);
    const { processor, billing } = createProcessor();
    await expect(processor.process(recovery.id)).rejects.toMatchObject({
      message: "SCHEDULED_FOLLOW_UP_FAILURE_EVIDENCE_UNAVAILABLE",
      errors: [error, inspectionError],
      cause: error,
    });
    expect(billing.handleProviderFailure).not.toHaveBeenCalled();
    expect(mocks.attempt.markStatus).not.toHaveBeenCalled();
  });

  it("routes provider failures through billing and marks the attempt failed", async () => {
    setRecovery();
    const error = new Error("provider unavailable");
    mocks.outbound.sendTemplate.mockRejectedValue(error);
    const { processor, billing } = createProcessor();

    await expect(processor.process(recovery.id)).rejects.toBe(error);

    expect(billing.handleProviderFailure).toHaveBeenCalledWith({
      admission,
      error,
    });
    expect(mocks.attempt.markStatus).toHaveBeenCalledWith(
      attempt.id,
      "FAILED",
      { failureCode: "PROVIDER_FAILURE" },
    );
  });

  it("converges a duplicate only from a confirmed durable message", async () => {
    setRecovery();
    mocks.outbound.sendTemplate.mockResolvedValue({
      kind: "suppressed",
      reason: "duplicate",
    });
    const { processor, billing } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "sent",
      attemptId: attempt.id,
    });

    expect(mocks.outbound.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: `recovery-outreach:${attempt.id}`,
      }),
    );
    expect(billing.commitSuccessfulInitiation).toHaveBeenCalledWith({
      admission,
      recoveryId: recovery.id,
      occurredAt: confirmedMessage.sentAt,
    });
    expect(mocks.attempt.markWaitingAfterConfirmedSend).toHaveBeenCalledWith(
      attempt.id,
      {
        sentAt: confirmedMessage.sentAt,
        outboundMessageId: confirmedMessage.id,
        followUpDueAt: null,
      },
    );
  });

  it.each([
    [
      "pending",
      { ...confirmedMessage, status: "PENDING", sentAt: null },
      /still pending/,
    ],
    ["missing", null, /has no durable message/],
  ])(
    "does not converge duplicate %s durable admission",
    async (_label, durableMessage, expectedError) => {
      setRecovery();
      mocks.outbound.sendTemplate.mockResolvedValue({
        kind: "suppressed",
        reason: "duplicate",
      });
      mocks.outbound.findExistingAdmission.mockResolvedValue(durableMessage);
      const { processor, billing } = createProcessor();

      await expect(processor.process(recovery.id)).rejects.toThrow(
        expectedError,
      );

      expect(billing.handleProviderFailure).not.toHaveBeenCalled();
      expect(billing.commitSuccessfulInitiation).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing", undefined],
    ["null", null],
    ["unrelated", "131027"],
  ])(
    "keeps a FAILED duplicate with %s provider code on the generic path",
    async (_label, providerFailureCode) => {
      setRecovery();
      mocks.outbound.sendTemplate.mockResolvedValue({
        kind: "suppressed",
        reason: "duplicate",
      });
      mocks.outbound.findExistingAdmission.mockResolvedValue({
        ...confirmedMessage,
        status: "FAILED",
        sentAt: null,
        providerFailureCode,
      });
      const { processor, billing } = createProcessor();

      await expect(processor.process(recovery.id)).resolves.toEqual({
        kind: "suppressed",
        reason: "duplicate",
      });

      expect(billing.releaseBeforeProvider).toHaveBeenCalledWith(admission);
      expect(mocks.attempt.markStatus).toHaveBeenCalledWith(
        attempt.id,
        "FAILED",
        { failureCode: "duplicate" },
      );
      expect(mocks.claim.releaseScheduledClaim).not.toHaveBeenCalled();
      expect(billing.handleProviderFailure).not.toHaveBeenCalled();
      expect(mocks.outbound.sendTemplate).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves exact persisted 131026 on a compensated FAILED duplicate", async () => {
    setRecovery();
    mocks.outbound.sendTemplate.mockResolvedValue({
      kind: "suppressed",
      reason: "duplicate",
    });
    mocks.outbound.findExistingAdmission.mockResolvedValue({
      ...confirmedMessage,
      status: "FAILED",
      sentAt: null,
      providerFailureCode: "131026",
    });
    const { processor, billing } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "suppressed",
      reason: "recipient-undeliverable",
    });

    expect(billing.releaseBeforeProvider).toHaveBeenCalledWith(admission);
    expect(mocks.attempt.markStatus).not.toHaveBeenCalled();
    expect(billing.handleProviderFailure).not.toHaveBeenCalled();
    expect(mocks.outbound.sendTemplate).toHaveBeenCalledTimes(1);
  });

  it("finalizes a successful sequence-two send through the shared finalizer", async () => {
    setRecovery();
    const { processor, billing } = createProcessor();

    await expect(processor.process(recovery.id)).resolves.toEqual({
      kind: "sent",
      attemptId: attempt.id,
    });

    expect(mocks.attempt.markWaitingAfterConfirmedSend).toHaveBeenCalledWith(
      attempt.id,
      {
        sentAt: confirmedMessage.sentAt,
        outboundMessageId: confirmedMessage.id,
        followUpDueAt: null,
      },
    );
    expect(billing.commitSuccessfulInitiation).toHaveBeenCalledBefore(
      mocks.attempt.markWaitingAfterConfirmedSend,
    );
    expect(mocks.followUp.schedule).not.toHaveBeenCalled();
    expect(mocks.lock.withCheckoutLock).toHaveBeenCalledWith(
      "shop-1",
      "checkout-1",
      expect.any(Function),
    );
  });
});
