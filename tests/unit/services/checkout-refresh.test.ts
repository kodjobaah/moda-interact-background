import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  return {
    senderPoolMock: {
      allocate: vi.fn(async () => ({
        kind: "assigned" as const,
        sender: {
          conversationId: "conversation-1",
          routeId: "route-1",
          threadId: "thread-1",
          canonicalRecipient: "15551234567",
          providerPhoneNumberId: "phone-1",
          providerAccountId: "provider-1",
        },
      })),
    },
    redisMock: {
      set: vi.fn(async () => "OK"),
      get: vi.fn(async () => null),
      del: vi.fn(async () => 1),
    },
    prismaMock: {
      shop: {
        findUnique: vi.fn(),
        findUniqueOrThrow: vi.fn(),
      },
      checkoutRecovery: {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        updateMany: vi.fn(),
        upsert: vi.fn(),
        update: vi.fn(),
      },
      whatsAppRecipientReachability: {
        findUnique: vi.fn(async () => null),
      },
      recoveryOutreachAttempt: {
        upsert: vi.fn(
          async ({ create }: { create: Record<string, unknown> }) => ({
            id: "attempt-1",
            status: "PENDING",
            ...create,
          }),
        ),
      },
      // This history-ordering fixture has no resolved routing associations.
      recoveryBasketRoutingTurn: {
        findMany: vi.fn(async () => []),
      },
      conversationMessage: {
        findMany: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
      $transaction: vi.fn(),
    },
    lookupServiceMock: {
      resolveShopDomain: vi.fn(async () => "shop.myshopify.com"),
      lookup: vi.fn(),
    },
    customerServiceMock: {
      resolveCustomer: vi.fn(async () => null),
    },
    conversationServiceMock: {
      getOrCreateRecoveryConversation: vi.fn(async () => ({
        id: "conversation-1",
      })),
      getAgentSnapshot: vi.fn(async () => ({
        conversationId: "clarification-1",
        shop: "shop.myshopify.com",
        type: "PRODUCT_SUPPORT",
        summary: null,
        version: 3,
        languageTag: "en-GB",
        languageSource: "shopify",
        messages: [
          { role: "user", content: "Which basket?" },
          { role: "user", content: "The blue one" },
        ],
      })),
    },
    conversationMessageServiceMock: {
      buildRecoveryTemplateDescriptor: vi.fn(
        ({
          purpose,
          templateName,
          canonicalLanguageTag,
          providerLanguageCode,
        }) =>
          `[WhatsApp template sent; purpose=${purpose}; template=${templateName}; canonicalLanguage=${canonicalLanguageTag}; providerLanguage=${providerLanguageCode}]`,
      ),
    },
    whatsAppServiceMock: {
      sendWhatsAppText: vi.fn(async () => ({ providerMessageId: "wamid-1" })),
      sendWhatsAppTemplate: vi.fn(async () => ({
        providerMessageId: "wamid-1",
      })),
      getProviderAccountId: vi.fn(() => "provider-account-1"),
      inspectInitialOutreachAdmission: vi.fn(async () => ({ kind: "absent" })),
    },
    automatedTemplateMock: {
      prepare: vi.fn(async () => ({
        kind: "prepared",
        prepared: {
          purpose: "INITIAL_NO_OFFER",
          providerTemplateName: "checkout_recovery",
          canonicalLanguageTag: "en-GB",
          providerLanguageCode: "en_GB",
        },
        send: {
          templateName: "checkout_recovery",
          languageCode: "en_GB",
          templateRegistration: {
            shopId: "shop_1",
            purpose: "INITIAL_NO_OFFER",
          },
        },
      })),
    },
    pendingCandidateServiceMock: {
      hasOrderProcessed: vi.fn(async () => false),
      refreshCandidateActivity: vi.fn(),
      scheduleFromCheckoutUpdated: vi.fn(),
      withCheckoutLock: vi.fn(async (_shopId, _checkoutToken, callback) =>
        callback(),
      ),
    },
    recoveryBillingServiceMock: {
      revalidateExistingInitialOutreach: vi.fn(async () => ({
        kind: "absent",
      })),
      admit: vi.fn(async () => ({
        kind: "admitted",
        admission: {
          kind: "paid",
          sourceKey: "recovery:shop_1:recovery-1",
          policy: { shopId: "shop_1" },
        },
      })),
      commitSuccessfulInitiation: vi.fn(async () => undefined),
      handleProviderFailure: vi.fn(async () => undefined),
      releaseBeforeProvider: vi.fn(async () => undefined),
    },
  };
});

const { prismaMock } = hoisted;
const { lookupServiceMock } = hoisted;

vi.mock(
  "../../../src/services/recovery-sender-pool/sender-pool.service.js",
  () => ({ recoverySenderPoolService: hoisted.senderPoolMock }),
);

vi.mock("../../../src/lib/db.js", () => ({
  default: hoisted.prismaMock,
}));

vi.mock("../../../src/lib/redis.js", () => ({
  connectionRedis: hoisted.redisMock,
}));

// Shopify lookup owned by ARCH-001-BACKGROUND-003.
vi.mock("../../../src/services/abandoned-checkout-lookup.service.js", () => ({
  abandonedCheckoutLookupService: hoisted.lookupServiceMock,
}));

vi.mock("../../../src/services/customer.service.js", () => ({
  customerService: hoisted.customerServiceMock,
}));
// This file's direct initial-outreach case tests language selection, not
// native Shopify permission. Supply a verified customer and allowed consent.
vi.mock(
  "../../../src/services/checkout-recovery/recovery-shopify-customer.service.js",
  () => ({
    recoveryShopifyCustomerService: {
      resolve: vi.fn(async () => ({ id: "customer-1" })),
    },
  }),
);
vi.mock(
  "../../../src/services/checkout-recovery/recovery-consent-admission.service.js",
  () => ({
    recoveryConsentAdmissionService: {
      evaluateFirst: vi.fn(async () => true),
      evaluateReentry: vi.fn(async () => true),
      notifyMissingRecipient: vi.fn(async () => undefined),
    },
  }),
);
vi.mock(
  "../../../src/services/initial-outreach-gate.service.js",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../../src/services/initial-outreach-gate.service.js")
    >()),
    admitInitialOutreach: vi.fn().mockResolvedValue("admitted"),
  }),
);
vi.mock("../../../src/services/recovery-policy.service.js", () => ({
  recoveryPolicyService: {
    resolve: vi.fn(async () => ({
      followUpEnabled: false,
      followUpDelayMinutes: null,
    })),
  },
}));
vi.mock("../../../src/services/conversation.service.js", () => ({
  conversationService: hoisted.conversationServiceMock,
}));
vi.mock("../../../src/services/conversation.message.service.js", () => ({
  conversationMessageService: hoisted.conversationMessageServiceMock,
}));
vi.mock("../../../src/services/whatsapp.service.js", () => ({
  whatsAppService: hoisted.whatsAppServiceMock,
}));
vi.mock(
  "../../../src/services/recovery-template-integration/automated-recovery-template.service.js",
  () => ({
    automatedRecoveryTemplateService: hoisted.automatedTemplateMock,
  }),
);
vi.mock("../../../src/services/pending-recovery-candidate.service.js", () => ({
  pendingRecoveryCandidateService: hoisted.pendingCandidateServiceMock,
}));
vi.mock("../../../src/services/recovery-billing.service.js", () => ({
  recoveryBillingService: hoisted.recoveryBillingServiceMock,
}));
vi.mock("../../../src/services/outbound-whatsapp-admission.service.js", () => ({
  outboundWhatsAppAdmissionService: {
    getProviderAccountId: vi.fn(() => "provider-account-1"),
    inspectInitialOutreachAdmission: vi.fn(async () => ({ kind: "absent" })),
  },
}));

// This file tests checkout and history ordering, not moderation admission.
// Treat its synthetic history as already approved; production history still
// requires content-specific moderation evidence and fails closed on errors.
vi.mock(
  "../../../src/services/conversation-moderation/moderation-history.js",
  () => ({
    allowedHistoryCandidates: vi.fn(async (items: unknown[]) => items),
  }),
);

import { CheckoutRecoveryService } from "../../../src/services/checkout-recovery.service.js";

const service = new CheckoutRecoveryService();

const event = {
  shopDomain: "shop.myshopify.com",
  checkoutToken: "checkout_1",
  activityAt: "2026-09-10T12:00:00.000Z",
};

const activeRecovery = {
  id: "recovery-1",
  status: "ENGAGED",
  cartToken: "cart_1",
  checkoutUrl: "https://shop.myshopify.com/recover?key=abc",
  detectedAt: new Date("2026-08-28T12:00:00Z"),
};

const currentCheckout = {
  shopifyAbandonedCheckoutId: "gid://shopify/AbandonedCheckout/1",
  abandonedCheckoutUrl: "https://shop.myshopify.com/recover?key=abc",
  createdAt: "2026-08-28T12:00:00Z",
  completedAt: null,
  shopifyPlus: false,
  consentReceiptAttribute: { kind: "MISSING" as const },
  billingPhone: null,
  shippingPhone: null,
  currencyCode: "USD",
  totalPrice: "59.99",
  customer: {
    shopifyCustomerId: "gid://shopify/Customer/1",
    email: "buyer@example.com",
    phone: "+15551234567",
    firstName: "Ada",
    lastName: "Lovelace",
  },
  lineItems: [
    {
      productId: "gid://shopify/Product/1",
      variantId: "gid://shopify/ProductVariant/1",
      title: "Teal Dress",
      variantTitle: "M",
      sku: "SKU-1",
      quantity: 3,
      price: "20.00",
    },
  ],
};

describe("CheckoutRecoveryService.handleCheckoutUpdatedContract (ARCH-001-BACKGROUND-006)", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    prismaMock.shop.findUnique.mockResolvedValue({
      id: "shop_1",
      status: "ACTIVE",
      subscription: { status: "ACTIVE" },
    });
    prismaMock.checkoutRecovery.findUnique.mockResolvedValue(activeRecovery);
    prismaMock.checkoutRecovery.findFirst.mockImplementation(async (args) =>
      prismaMock.checkoutRecovery.findUnique(args),
    );
    prismaMock.checkoutRecovery.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.$transaction.mockImplementation(async (callback) =>
      callback(prismaMock),
    );
    lookupServiceMock.lookup.mockResolvedValue({
      kind: "found",
      checkout: currentCheckout,
    });
    hoisted.pendingCandidateServiceMock.refreshCandidateActivity.mockResolvedValue(
      {
        outcome: "not-found",
      },
    );
    hoisted.pendingCandidateServiceMock.scheduleFromCheckoutUpdated.mockResolvedValue(
      {
        outcome: "enqueued",
        jobId: "candidate-1",
      },
    );
  });

  it("schedules the update without calling Shopify when no recovery exists", async () => {
    prismaMock.checkoutRecovery.findUnique.mockResolvedValue(null);

    const result = await service.handleCheckoutUpdatedContract(event);

    expect(result).toEqual({
      kind: "pending",
      outcome: "enqueued",
      jobId: "candidate-1",
    });
    expect(
      hoisted.pendingCandidateServiceMock.scheduleFromCheckoutUpdated,
    ).toHaveBeenCalledOnce();
    expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
    expect(prismaMock.checkoutRecovery.updateMany).not.toHaveBeenCalled();
  });

  it("refreshes an existing active recovery from current Shopify data", async () => {
    const result = await service.handleCheckoutUpdatedContract(event);

    expect(result).toEqual({
      kind: "refreshed",
      recoveryId: "recovery-1",
      status: "ENGAGED",
    });

    // Lookup called once with durable recovery-derived inputs.
    expect(lookupServiceMock.lookup).toHaveBeenCalledTimes(1);
    const input = lookupServiceMock.lookup.mock.calls[0][0];
    expect(input.checkoutToken).toBe("checkout_1");
    expect(input.cartToken).toBe("cart_1");
    expect(input.abandonedCheckoutUrl).toBe(activeRecovery.checkoutUrl);
    expect(input.checkoutCreatedAt).toBe("2026-08-28T12:00:00.000Z");

    // Only basket/content fields are refreshed; lifecycle is preserved.
    expect(prismaMock.checkoutRecovery.updateMany).toHaveBeenCalledWith({
      where: {
        id: "recovery-1",
        status: { in: ["DETECTED", "MESSAGE_SENT", "ENGAGED"] },
      },
      data: {
        currency: "USD",
        totalPrice: "59.99",
        checkoutUrl: currentCheckout.abandonedCheckoutUrl,
        lineItems: [
          {
            productId: "gid://shopify/Product/1",
            variantId: "gid://shopify/ProductVariant/1",
            title: "Teal Dress",
            variantTitle: "M",
            sku: "SKU-1",
            quantity: 3,
            price: "20.00",
          },
        ],
      },
    });
  });

  it("stops an inactive checkout update before candidate refresh or Shopify work", async () => {
    prismaMock.shop.findUnique.mockResolvedValue({
      id: "shop_1",
      status: "UNINSTALLED",
    });

    const result = await service.handleCheckoutUpdatedContract(event);

    expect(result).toEqual({ kind: "ignored", reason: "shop-unavailable" });
    expect(
      hoisted.pendingCandidateServiceMock.refreshCandidateActivity,
    ).not.toHaveBeenCalled();
    expect(prismaMock.checkoutRecovery.findUnique).not.toHaveBeenCalled();
    expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
    expect(prismaMock.checkoutRecovery.updateMany).not.toHaveBeenCalled();
  });

  it("stops a frozen checkout update before candidate, recovery, or Shopify work", async () => {
    prismaMock.shop.findUnique.mockResolvedValue({
      id: "shop_1",
      status: "ACTIVE",
      subscription: { status: "FROZEN" },
    });

    const result = await service.handleCheckoutUpdatedContract(event);

    expect(result).toEqual({ kind: "ignored", reason: "subscription-frozen" });
    expect(
      hoisted.pendingCandidateServiceMock.refreshCandidateActivity,
    ).not.toHaveBeenCalled();
    expect(prismaMock.checkoutRecovery.findUnique).not.toHaveBeenCalled();
    expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
    expect(prismaMock.checkoutRecovery.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["NO_CONTRACT", "contract-required"],
    ["UNMAPPED", "shop-unavailable"],
    ["SYNC_ERROR", "shop-unavailable"],
  ])(
    "stops a %s checkout update before candidate or Shopify work",
    async (status, reason) => {
      prismaMock.shop.findUnique.mockResolvedValue({
        id: "shop_1",
        status: "ACTIVE",
        subscription: { status },
      });

      const result = await service.handleCheckoutUpdatedContract(event);

      expect(result).toEqual({ kind: "ignored", reason });
      expect(
        hoisted.pendingCandidateServiceMock.refreshCandidateActivity,
      ).not.toHaveBeenCalled();
      expect(prismaMock.checkoutRecovery.findUnique).not.toHaveBeenCalled();
      expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
      expect(prismaMock.checkoutRecovery.updateMany).not.toHaveBeenCalled();
    },
  );

  it("reschedules a matching pending candidate before checking durable recovery", async () => {
    hoisted.pendingCandidateServiceMock.refreshCandidateActivity.mockResolvedValue(
      {
        outcome: "rescheduled",
        jobId: "candidate-1",
      },
    );

    const result = await service.handleCheckoutUpdatedContract({
      ...event,
      activityAt: "2026-08-28T00:02:00.000Z",
    });

    expect(result).toEqual({
      kind: "pending",
      outcome: "rescheduled",
      jobId: "candidate-1",
    });
    expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
    expect(
      hoisted.pendingCandidateServiceMock.refreshCandidateActivity,
    ).toHaveBeenCalledWith({
      shopId: "shop_1",
      checkoutToken: "checkout_1",
      cartToken: null,
      activityAt: "2026-08-28T00:02:00.000Z",
      isEmpty: null,
    });
  });

  it("handles cart activity without a Shopify lookup or candidate creation", async () => {
    hoisted.pendingCandidateServiceMock.refreshCandidateActivity.mockResolvedValue(
      {
        outcome: "cancelled",
        jobId: "candidate-1",
      },
    );

    const result = await service.handleCartActivityContract({
      shopId: "shop_1",
      shopDomain: "shop.myshopify.com",
      cartToken: "cart_1",
      isEmpty: true,
      activityAt: "2026-08-28T00:04:00.000Z",
    });

    expect(result).toEqual({
      kind: "pending",
      outcome: "cancelled",
      jobId: "candidate-1",
    });
    expect(
      hoisted.pendingCandidateServiceMock.refreshCandidateActivity,
    ).toHaveBeenCalledWith({
      shopId: "shop_1",
      checkoutToken: null,
      cartToken: "cart_1",
      activityAt: "2026-08-28T00:04:00.000Z",
      isEmpty: true,
    });
    expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
    expect(prismaMock.checkoutRecovery.upsert).not.toHaveBeenCalled();
  });

  it("stops inactive cart activity before refreshing a pending candidate", async () => {
    prismaMock.shop.findUnique.mockResolvedValue({
      id: "shop_1",
      status: "UNINSTALLED",
    });

    const result = await service.handleCartActivityContract({
      shopId: "shop_1",
      shopDomain: "shop.myshopify.com",
      cartToken: "cart_1",
      isEmpty: false,
      activityAt: "2026-08-28T00:04:00.000Z",
    });

    expect(result).toEqual({ kind: "ignored", reason: "shop-unavailable" });
    expect(
      hoisted.pendingCandidateServiceMock.refreshCandidateActivity,
    ).not.toHaveBeenCalled();
  });

  it("stops frozen cart activity after one lifecycle lookup", async () => {
    prismaMock.shop.findUnique.mockResolvedValue({
      id: "shop_1",
      status: "ACTIVE",
      subscription: { status: "FROZEN" },
    });

    const result = await service.handleCartActivityContract({
      shopId: "shop_1",
      shopDomain: "shop.myshopify.com",
      cartToken: "cart_1",
      isEmpty: false,
      activityAt: "2026-08-28T00:04:00.000Z",
    });

    expect(result).toEqual({ kind: "ignored", reason: "subscription-frozen" });
    expect(prismaMock.shop.findUnique).toHaveBeenCalledTimes(1);
    expect(
      hoisted.pendingCandidateServiceMock.refreshCandidateActivity,
    ).not.toHaveBeenCalled();
    expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
  });

  it.each([
    ["NO_CONTRACT", "contract-required"],
    ["UNMAPPED", "shop-unavailable"],
    ["SYNC_ERROR", "shop-unavailable"],
  ])(
    "stops a %s cart activity before refreshing a candidate",
    async (status, reason) => {
      prismaMock.shop.findUnique.mockResolvedValue({
        id: "shop_1",
        status: "ACTIVE",
        subscription: { status },
      });

      const result = await service.handleCartActivityContract({
        shopId: "shop_1",
        shopDomain: "shop.myshopify.com",
        cartToken: "cart_1",
        isEmpty: false,
        activityAt: "2026-08-28T00:04:00.000Z",
      });

      expect(result).toEqual({ kind: "ignored", reason });
      expect(
        hoisted.pendingCandidateServiceMock.refreshCandidateActivity,
      ).not.toHaveBeenCalled();
      expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
      expect(prismaMock.checkoutRecovery.updateMany).not.toHaveBeenCalled();
    },
  );

  it("does not use webhook basket data (only the Shopify lookup result)", async () => {
    // The v2 checkout-updated contract carries only shopDomain + checkoutToken,
    // so there is no basket in the event to abuse. The refresh still uses only
    // current Shopify data for content fields.
    const result = await service.handleCheckoutUpdatedContract(event);

    expect(result.kind).toBe("refreshed");
    const args = prismaMock.checkoutRecovery.updateMany.mock.calls.find(
      ([call]) => call.data.currency !== undefined,
    )[0];
    expect(args.data.currency).toBe("USD");
    expect(args.data.totalPrice).toBe("59.99");
    expect(args.data.lineItems[0].title).toBe("Teal Dress");
    // Lifecycle fields must not be touched by a refresh.
    expect(args.data.status).toBeUndefined();
    expect(args.data.detectedAt).toBeUndefined();
    expect(args.data.messageSentAt).toBeUndefined();
    expect(args.data.engagedAt).toBeUndefined();
    expect(args.data.completedAt).toBeUndefined();
  });

  it("does not restart recovery timing or create a new recovery on refresh", async () => {
    await service.handleCheckoutUpdatedContract(event);

    // No upsert/create of a recovery, and no message workflow triggered.
    expect(prismaMock.checkoutRecovery.upsert).not.toHaveBeenCalled();
    expect(hoisted.whatsAppServiceMock.sendWhatsAppText).not.toHaveBeenCalled();
    const args = prismaMock.checkoutRecovery.updateMany.mock.calls[0][0];
    expect(args.data.status).toBeUndefined();
    expect(args.data.detectedAt).toBeUndefined();
  });

  it("does not reopen a terminal recovery (no Shopify lookup, no write)", async () => {
    prismaMock.checkoutRecovery.findUnique.mockResolvedValue({
      ...activeRecovery,
      status: "COMPLETED",
    });

    const result = await service.handleCheckoutUpdatedContract(event);

    expect(result).toEqual({
      kind: "ignored",
      reason: "terminal-completed",
    });
    expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
    expect(prismaMock.checkoutRecovery.updateMany).not.toHaveBeenCalled();
  });

  it("schedules a pending restart for an expired recovery without refreshing it", async () => {
    prismaMock.checkoutRecovery.findUnique.mockResolvedValue({
      ...activeRecovery,
      status: "EXPIRED",
    });
    hoisted.pendingCandidateServiceMock.scheduleFromCheckoutUpdated.mockResolvedValue(
      {
        outcome: "scheduled",
        jobId: "candidate-restart-1",
      },
    );

    const result = await service.handleCheckoutUpdatedContract({
      ...event,
      activityAt: "2026-09-10T12:00:00.000Z",
    });

    expect(result).toEqual({
      kind: "pending",
      outcome: "scheduled",
      jobId: "candidate-restart-1",
    });
    expect(
      hoisted.pendingCandidateServiceMock.scheduleFromCheckoutUpdated,
    ).toHaveBeenCalledWith({
      shopDomain: event.shopDomain,
      checkoutToken: event.checkoutToken,
      cartToken: activeRecovery.cartToken,
      checkoutCreatedAt: activeRecovery.detectedAt.toISOString(),
      abandonedCheckoutUrl: activeRecovery.checkoutUrl,
      activityAt: "2026-09-10T12:00:00.000Z",
    });
    expect(lookupServiceMock.lookup).not.toHaveBeenCalled();
    expect(prismaMock.checkoutRecovery.updateMany).not.toHaveBeenCalled();
  });

  it("is idempotent: a duplicate/stale update with an already-transitioned recovery is ignored", async () => {
    // A concurrent order completion transitioned the recovery to terminal, so
    // the status-guarded updateMany matches nothing.
    prismaMock.checkoutRecovery.updateMany.mockResolvedValue({ count: 0 });

    const result = await service.handleCheckoutUpdatedContract(event);

    expect(result).toEqual({ kind: "ignored", reason: "already-transitioned" });
  });

  it("leaves a transient provider failure retryable (throws, not discarded)", async () => {
    lookupServiceMock.lookup.mockResolvedValue({
      kind: "provider-error",
      message: "boom",
    });

    await expect(service.handleCheckoutUpdatedContract(event)).rejects.toThrow(
      /provider error/,
    );
    expect(prismaMock.checkoutRecovery.updateMany).toHaveBeenCalledWith({
      where: {
        id: activeRecovery.id,
        status: { in: ["DETECTED", "MESSAGE_SENT", "ENGAGED"] },
        lastExternalActivityAt: { lt: new Date(event.activityAt) },
      },
      data: { lastExternalActivityAt: new Date(event.activityAt) },
    });
  });

  it("discards when the current checkout cannot be identified deterministically", async () => {
    lookupServiceMock.lookup.mockResolvedValue({
      kind: "ambiguous",
      matched: 2,
    });

    const result = await service.handleCheckoutUpdatedContract(event);

    expect(result).toEqual({ kind: "discarded", reason: "lookup-ambiguous" });
    expect(prismaMock.checkoutRecovery.updateMany).toHaveBeenCalledWith({
      where: {
        id: activeRecovery.id,
        status: { in: ["DETECTED", "MESSAGE_SENT", "ENGAGED"] },
        lastExternalActivityAt: { lt: new Date(event.activityAt) },
      },
      data: { lastExternalActivityAt: new Date(event.activityAt) },
    });
  });
});

describe("CheckoutRecoveryService clarification context", () => {
  it("combines a current recovery with standalone settled fragments", async () => {
    prismaMock.checkoutRecovery.findUnique.mockResolvedValue({
      id: "recovery-current",
      shop: { domain: "shop.myshopify.com" },
      status: "ENGAGED",
      checkoutToken: "checkout-current",
      completedAt: null,
      totalPrice: "42.00",
      customer: {
        id: "customer-1",
        phone: "+15551234567",
        firstName: "Ada",
      },
    } as any);

    const context = await service.getAgentContextForStandaloneConversation({
      checkoutRecoveryId: "recovery-current",
      conversationId: "clarification-1",
      pendingTurnStartedAt: new Date("2026-09-08T12:00:00Z"),
    });

    expect(context.recovery.id).toBe("recovery-current");
    expect(context.shop).toBe("shop.myshopify.com");
    expect(context.customer).toEqual({
      id: "customer-1",
      phone: "+15551234567",
      firstName: "Ada",
    });
    expect(context.conversation).toMatchObject({
      conversationId: "clarification-1",
      type: "PRODUCT_SUPPORT",
      messages: [
        { role: "user", content: "Which basket?" },
        { role: "user", content: "The blue one" },
      ],
    });
  });
});

describe("CheckoutRecoveryService.getAgentContext turn ordering", () => {
  it("uses only the latest equal-timestamp fragment as objective and retains the first as context", async () => {
    prismaMock.checkoutRecovery.findUnique.mockResolvedValue({
      id: "recovery-1",
      shop: { domain: "shop.myshopify.com" },
      status: "ENGAGED",
      checkoutToken: "checkout-1",
      completedAt: null,
      totalPrice: "42.00",
      customer: { id: "customer-1", phone: "+15551234567", firstName: "Ada" },
      conversation: {
        id: "conversation-1",
        type: "RECOVERY",
        summary: null,
        inboundVersion: 2,
        languageTag: null,
        languageSource: null,
        messages: [
          { id: "message-2", direction: "INBOUND", content: "second" },
          { id: "message-1", direction: "INBOUND", content: "first" },
        ],
      },
    } as any);

    prismaMock.conversationMessage.findMany
      .mockResolvedValueOnce([
        {
          createdAt: new Date("2026-09-08T11:59:58.000Z"),
          processableAt: new Date("2026-09-08T12:00:00.000Z"),
          id: "message-1",
          direction: "INBOUND",
          senderType: "CUSTOMER",
          content: "first",
        },
        {
          createdAt: new Date("2026-09-08T11:59:58.000Z"),
          processableAt: new Date("2026-09-08T12:00:00.000Z"),
          id: "message-2",
          direction: "INBOUND",
          senderType: "CUSTOMER",
          content: "second",
        },
      ])
      .mockResolvedValueOnce([]);
    const context = await service.getAgentContext({
      checkoutRecoveryId: "recovery-1",
      conversationId: "conversation-1",
      pendingTurnStartedAt: new Date("2026-09-08T12:00:00.000Z"),
    });

    expect(context.conversation.messages).toEqual([
      { role: "user", content: "second" },
    ]);
    expect(prismaMock.recoveryBasketRoutingTurn.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { selectedConversationId: "conversation-1", state: "RESOLVED" },
      }),
    );
    expect(context.conversation.history).toContainEqual({
      role: "user",
      content: "first",
    });
    expect(
      prismaMock.conversationMessage.findMany.mock.calls.at(-2)?.[0],
    ).toMatchObject({
      orderBy: [
        { processableAt: "asc" },
        { createdAt: "asc" },
        { id: "asc" },
      ],
    });
  });
});

it("initial outreach delegates template preparation without forwarding checkout language", async () => {
  const recovery = {
    id: "recovery-initial",
    shopId: "shop_1",
    status: "DETECTED",
    customerId: "customer-1",
  };
  prismaMock.shop.findUniqueOrThrow.mockResolvedValue({ id: "shop_1" });
  prismaMock.checkoutRecovery.findFirst.mockResolvedValue(null);
  vi.spyOn(service, "upsertRecovery").mockResolvedValueOnce(recovery as never);
  hoisted.automatedTemplateMock.prepare.mockClear();
  hoisted.automatedTemplateMock.prepare.mockResolvedValueOnce({
    kind: "unavailable",
    reason: "no-approved-template",
  } as never);
  await service.handleCheckoutCreated({
    shop: "shop.myshopify.com",
    checkoutToken: "initial",
    customer: {
      shopifyCustomerId: "gid://shopify/Customer/1",
      phone: "+33123456789",
    },
    internationalContext: {
      languageTag: "fr-FR",
      languageSource: "shopify",
      countryCode: "FR",
      currencyCode: "GBP",
      timeZone: "Europe/London",
    },
  } as never);
  expect(hoisted.automatedTemplateMock.prepare).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      shopId: "shop_1",
      recoveryId: "recovery-initial",
      stage: "INITIAL",
      conversationLanguageTag: null,
    }),
  );
});
