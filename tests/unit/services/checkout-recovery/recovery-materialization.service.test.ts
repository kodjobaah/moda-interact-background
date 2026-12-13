import { InitialPreparationDeferred } from "../../../../src/domain/initial-preparation-deferral.js";
import { InitialMarketingDeferred } from "../../../../src/domain/recovery-recipient-retry-window.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingRecoveryCandidate } from "../../../../src/domain/pending-recovery-candidate.js";
import type { NormalizedAbandonedCheckout } from "../../../../src/domain/abandoned-checkout.js";
import type { ShopifyCheckoutConsentMaterialization } from "../../../../src/services/shopify-checkout-consent-materialization.service.js";
import { RecoveryMaterializationService } from "../../../../src/services/checkout-recovery/recovery-materialization.service.js";
import { ShopExecutionEligibilityService } from "../../../../src/services/shop-execution-eligibility.service.js";
const storedPhone = vi.hoisted(() => vi.fn());
vi.mock(
  "../../../../src/services/shopify-whatsapp-consent/phone-resolution.js",
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import("../../../../src/services/shopify-whatsapp-consent/phone-resolution.js")
      >();
    return { ...original, selectStoredShopifyCheckoutPhone: storedPhone };
  },
);

const candidate: PendingRecoveryCandidate = {
  shopId: "shop-1",
  shopDomain: "merchant.myshopify.com",
  checkoutToken: "checkout-1",
  cartToken: "cart-1",
  abandonedCheckoutUrl: "https://shopify.example/recovery",
  checkoutCreatedAt: "2026-09-01T10:00:00.000Z",
};

const checkout: NormalizedAbandonedCheckout = {
  shopifyAbandonedCheckoutId: "diagnostic-id",
  abandonedCheckoutUrl: "https://shopify.example/recovery",
  createdAt: "2026-09-01T10:00:00.000Z",
  completedAt: null,
  shopifyPlus: false,
  consentReceiptAttribute: { kind: "MISSING" },
  billingPhone: "+12025550125",
  shippingPhone: null,
  currencyCode: "GBP",
  totalPrice: "42.00",
  internationalContext: {
    languageTag: null,
    languageSource: null,
    countryCode: null,
    currencyCode: "GBP",
    timeZone: null,
  },
  customer: null,
  lineItems: [],
  authoritativeCheckoutAttributes: { kind: "available", values: [] },
};

function createHarness(
  options: {
    firstEligibility?: { allowed: boolean; shopId: string; reason?: string };
    secondEligibility?: { allowed: boolean; shopId: string; reason?: string };
    orderProcessed?: boolean;
    latestRecovery?: { status: string; generation: number } | null;
    lookupOutcome?: unknown;
    continueProgress?: boolean;
    failedResumption?: "successor" | "unchanged";
    marketingWindow?: import("../../../../src/domain/recovery-recipient-retry-window.js").RecipientRetryWindow;
    consentOutcome?: ShopifyCheckoutConsentMaterialization;
    progress?: {
      kind: "needs-preparation" | "reconciled" | "blocked" | "held";
      recoveryId: string;
      outreachAttemptId?: string | null;
      outboundMessageId?: string | null;
      reason?: string;
    };
  } = {},
) {
  const order: string[] = [];
  let eligibilityCall = 0;
  const executionEligibility = {
    evaluate: vi.fn(async () => {
      order.push("eligibility");
      eligibilityCall += 1;
      return eligibilityCall === 1
        ? (options.firstEligibility ?? {
            allowed: true,
            shopId: candidate.shopId,
          })
        : (options.secondEligibility ?? {
            allowed: true,
            shopId: candidate.shopId,
          });
    }),
  };
  const abandonedCheckoutLookup = {
    resolveShopDomain: vi.fn(async () => {
      order.push("resolve-domain");
      return candidate.shopDomain;
    }),
    lookup: vi.fn(async () => {
      order.push("provider-lookup");
      return options.lookupOutcome ?? { kind: "found", checkout };
    }),
  };
  const pendingRecoveryCandidate = {
    withCheckoutLock: vi.fn(
      async (
        _shopId: string,
        _checkoutToken: string,
        callback: () => Promise<unknown>,
      ) => {
        order.push("checkout-lock");
        return callback();
      },
    ),
    hasOrderProcessed: vi.fn(async () => {
      order.push("order-tombstone");
      return options.orderProcessed ?? false;
    }),
  };
  const findLatestRecovery = vi.fn(async () => {
    order.push("latest-generation");
    return options.latestRecovery
      ? { id: "recovery-existing", ...options.latestRecovery }
      : null;
  });
  const continueInitialOutreach = vi.fn(
    async ({ recoveryId }: { shopId: string; recoveryId: string }) => {
      order.push("continue-progress");
      return (
        options.progress ?? {
          kind: "needs-preparation" as const,
          recoveryId,
          outreachAttemptId: null,
          outboundMessageId: null,
        }
      );
    },
  );
  const snapshotBuilder = {
    build: vi.fn(async () => {
      order.push("snapshot");
      return {
        shop: candidate.shopDomain,
        checkoutToken: candidate.checkoutToken,
      } as never;
    }),
  };
  const consentReceipt = {
    materialize: vi.fn(async () => {
      order.push("consent");
      return (
        options.consentOutcome ?? { status: "NO_EXPLICIT_CHOICE" as const }
      );
    }),
  };
  const recipientResolver = {
    resolve: vi.fn(async () => {
      order.push("recipient");
      return "15551234567" as string | null;
    }),
  };
  const merchantNotices = {
    notify: vi.fn(async () => "created" as const),
  };
  const initiate = vi.fn(async () => {
    order.push("initiate");
  });
  const reconsider = vi.fn(async () => options.failedResumption ?? "unchanged");
  const marketingWindow = vi.fn(
    async () => options.marketingWindow ?? { kind: "ready" as const },
  );
  const service = new RecoveryMaterializationService({
    ...(options.failedResumption ? { failedResumption: { reconsider } } : {}),
    ...(options.marketingWindow ? { marketingWindow } : {}),
    executionEligibility,
    abandonedCheckoutLookup,
    pendingRecoveryCandidate,
    findLatestRecovery,
    snapshotBuilder,
    recipientResolver,
    consentReceipt,
    merchantNotices,
    ...(options.continueProgress ? { continueInitialOutreach } : {}),
    initiate,
  });
  return {
    service,
    order,
    executionEligibility,
    abandonedCheckoutLookup,
    pendingRecoveryCandidate,
    findLatestRecovery,
    continueInitialOutreach,
    reconsider,
    marketingWindow,
    snapshotBuilder,
    recipientResolver,
    consentReceipt,
    merchantNotices,
    initiate,
  };
}

describe("RecoveryMaterializationService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storedPhone.mockResolvedValue({
      customerId: "customer-1",
      customerPhoneId: "phone-1",
      recipient: "15551234567",
      source: "customer",
    });
  });

  it.each([
    { abandonedCheckoutUrl: null },
    { checkoutCreatedAt: null },
    { abandonedCheckoutUrl: null, checkoutCreatedAt: null },
    { abandonedCheckoutUrl: " " },
  ])(
    "defers missing lookup context without calling Shopify or initiating recovery (%j)",
    async (missing) => {
      const harness = createHarness();
      await expect(
        harness.service.materialize({ ...candidate, ...missing }),
      ).resolves.toEqual({
        outcome: "deferred-lookup-unavailable",
        checkoutToken: candidate.checkoutToken,
      });
      expect(harness.abandonedCheckoutLookup.lookup).not.toHaveBeenCalled();
      expect(harness.initiate).not.toHaveBeenCalled();
      expect(harness.consentReceipt.materialize).not.toHaveBeenCalled();
    },
  );

  it("uses authoritative lookup and consent after missing lookup context is supplied", async () => {
    const harness = createHarness();
    await expect(
      harness.service.materialize({ ...candidate, abandonedCheckoutUrl: null }),
    ).resolves.toMatchObject({ outcome: "deferred-lookup-unavailable" });
    await expect(harness.service.materialize(candidate)).resolves.toMatchObject(
      { outcome: "recovery-created" },
    );
    expect(harness.abandonedCheckoutLookup.lookup).toHaveBeenCalledOnce();
    expect(harness.consentReceipt.materialize).toHaveBeenCalledOnce();
    expect(harness.initiate).toHaveBeenCalledOnce();
  });

  it("checks existing generation before eligibility, order tombstone, lookup, snapshot and initiation", async () => {
    const harness = createHarness();

    const result = await harness.service.materialize(candidate);

    expect(result).toEqual({
      outcome: "recovery-created",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.order).toEqual([
      "checkout-lock",
      "latest-generation",
      "eligibility",
      "order-tombstone",
      "resolve-domain",
      "provider-lookup",
      "snapshot",
      "consent",
      "initiate",
    ]);
    expect(
      harness.abandonedCheckoutLookup.lookup,
    ).toHaveBeenCalledExactlyOnceWith({
      shopId: candidate.shopId,
      shopDomain: candidate.shopDomain,
      checkoutToken: candidate.checkoutToken,
      cartToken: candidate.cartToken,
      abandonedCheckoutUrl: candidate.abandonedCheckoutUrl,
      checkoutCreatedAt: candidate.checkoutCreatedAt,
    });
    expect(storedPhone).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ shopId: candidate.shopId }),
    );
    expect(harness.snapshotBuilder.build).toHaveBeenCalledExactlyOnceWith(
      candidate,
      candidate.shopDomain,
      checkout,
    );
    expect(harness.initiate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ checkoutToken: candidate.checkoutToken }),
      1,
      "15551234567",
      "customer-1",
    );
  });

  it("discards before domain resolution when eligibility fails under the checkout lock", async () => {
    const harness = createHarness({
      firstEligibility: {
        allowed: false,
        shopId: candidate.shopId,
        reason: "SUBSCRIPTION_FROZEN",
      },
    });

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "discarded-shop-unavailable",
      checkoutToken: candidate.checkoutToken,
      reason: "SUBSCRIPTION_FROZEN",
    });
    expect(harness.order).toEqual([
      "checkout-lock",
      "latest-generation",
      "eligibility",
    ]);
    expect(
      harness.abandonedCheckoutLookup.resolveShopDomain,
    ).not.toHaveBeenCalled();
  });

  it("materializes a Woo FROZEN candidate through recovery-scoped eligibility", async () => {
    const eligibility = new ShopExecutionEligibilityService({
      subscription: {
        findUnique: vi.fn(async () => ({
          status: "FROZEN",
          lastProviderLifecycleState: null,
          shop: {
            status: "ACTIVE",
            onboardingCompleted: true,
            platform: "WOOCOMMERCE",
          },
        })),
      },
    } as never);
    const harness = createHarness();
    const service = new RecoveryMaterializationService({
      executionEligibility: eligibility,
      abandonedCheckoutLookup: harness.abandonedCheckoutLookup,
      pendingRecoveryCandidate: harness.pendingRecoveryCandidate,
      findLatestRecovery: harness.findLatestRecovery,
      snapshotBuilder: harness.snapshotBuilder,
      recipientResolver: harness.recipientResolver,
      initiate: harness.initiate,
    });

    await expect(service.materialize(candidate)).resolves.toEqual({
      outcome: "recovery-created",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.initiate).toHaveBeenCalledOnce();
  });

  it("checks eligibility under the checkout lock before reading the order tombstone", async () => {
    const harness = createHarness({
      firstEligibility: {
        allowed: false,
        shopId: candidate.shopId,
        reason: "CONTRACT_REQUIRED",
      },
    });

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "discarded-shop-unavailable",
      checkoutToken: candidate.checkoutToken,
      reason: "CONTRACT_REQUIRED",
    });
    expect(harness.order).toEqual([
      "checkout-lock",
      "latest-generation",
      "eligibility",
    ]);
    expect(
      harness.pendingRecoveryCandidate.hasOrderProcessed,
    ).not.toHaveBeenCalled();
    expect(harness.abandonedCheckoutLookup.lookup).not.toHaveBeenCalled();
  });

  it("discards a new candidate on an order tombstone before Shopify lookup", async () => {
    const harness = createHarness({ orderProcessed: true });

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "discarded-order-completed",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.order).toEqual([
      "checkout-lock",
      "latest-generation",
      "eligibility",
      "order-tombstone",
    ]);
    expect(harness.findLatestRecovery).toHaveBeenCalledOnce();
    expect(harness.abandonedCheckoutLookup.lookup).not.toHaveBeenCalled();
  });

  it.each(["DETECTED", "MESSAGE_SENT", "ENGAGED"])(
    "does not re-initiate active generation %s",
    async (status) => {
      const harness = createHarness({
        latestRecovery: { status, generation: 4 },
      });

      await expect(harness.service.materialize(candidate)).resolves.toEqual({
        outcome: "no-op-existing",
        checkoutToken: candidate.checkoutToken,
        status,
      });
      expect(harness.abandonedCheckoutLookup.lookup).toHaveBeenCalledOnce();
      expect(harness.initiate).not.toHaveBeenCalled();
    },
  );

  it("classifies existing DETECTED progress before new-send gates and continues its generation when preparation is needed", async () => {
    const harness = createHarness({
      latestRecovery: { status: "DETECTED", generation: 4 },
      continueProgress: true,
    });

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "recovery-reentered",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.order).toEqual([
      "checkout-lock",
      "latest-generation",
      "eligibility",
      "order-tombstone",
      "resolve-domain",
      "provider-lookup",
      "snapshot",
      "consent",
      "continue-progress",
      "initiate",
    ]);
    expect(harness.continueInitialOutreach).toHaveBeenCalledExactlyOnceWith({
      shopId: candidate.shopId,
      recoveryId: "recovery-existing",
    });
    expect(harness.initiate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ checkoutToken: candidate.checkoutToken }),
      4,
      "15551234567",
      "customer-1",
    );
  });

  it.each(["COMPLETED", "CANCELLED"])(
    "does not reopen terminal generation %s",
    async (status) => {
      const harness = createHarness({
        latestRecovery: { status, generation: 4 },
      });

      await expect(harness.service.materialize(candidate)).resolves.toEqual({
        outcome: "discarded-terminal",
        checkoutToken: candidate.checkoutToken,
        status,
      });
      expect(harness.abandonedCheckoutLookup.lookup).not.toHaveBeenCalled();
      expect(harness.initiate).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ kind: "not-found" }, "discarded-not-found"],
    [{ kind: "ambiguous", matched: 2 }, "discarded-ambiguous"],
    [
      { kind: "bounded-limit-exceeded", candidateCount: 21 },
      "discarded-bound-exceeded",
    ],
  ] as const)(
    "maps lookup result %s to %s without initiation",
    async (lookupOutcome, expectedOutcome) => {
      const harness = createHarness({ lookupOutcome });

      await expect(harness.service.materialize(candidate)).resolves.toEqual({
        outcome: expectedOutcome,
        checkoutToken: candidate.checkoutToken,
      });
      expect(harness.snapshotBuilder.build).not.toHaveBeenCalled();
      expect(harness.initiate).not.toHaveBeenCalled();
    },
  );

  it.each([null, "invalid"])(
    "discards a Shopify checkout with no usable phone (%s) even when Moda has a stored number",
    async (billingPhone) => {
      const harness = createHarness({
        lookupOutcome: { kind: "found", checkout: { ...checkout, billingPhone } },
      });

      await expect(harness.service.materialize(candidate)).resolves.toEqual({
        outcome: "discarded-no-shopify-phone",
        checkoutToken: candidate.checkoutToken,
      });
      expect(harness.merchantNotices.notify).toHaveBeenCalledExactlyOnceWith({
        shopId: candidate.shopId,
        platform: "SHOPIFY",
        checkoutToken: candidate.checkoutToken,
        reason: "SHOPIFY_CHECKOUT_PHONE_MISSING",
        blockedOperation: "CREATE_FIRST_RECOVERY",
      });
      expect(harness.snapshotBuilder.build).not.toHaveBeenCalled();
      expect(harness.consentReceipt.materialize).not.toHaveBeenCalled();
      expect(storedPhone).not.toHaveBeenCalled();
      expect(harness.initiate).not.toHaveBeenCalled();
    },
  );

  it("defers a missing recipient without initiating recovery", async () => {
    const harness = createHarness();
    storedPhone.mockResolvedValueOnce(null);

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "deferred-no-recipient",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.initiate).not.toHaveBeenCalled();
  });

  it("keeps provider errors retryable by throwing without snapshot or initiation", async () => {
    const harness = createHarness({
      lookupOutcome: { kind: "provider-error", message: "Shopify unavailable" },
    });

    await expect(harness.service.materialize(candidate)).rejects.toThrow(
      "Abandoned checkout provider error while materializing candidate: Shopify unavailable",
    );
    expect(harness.snapshotBuilder.build).not.toHaveBeenCalled();
    expect(harness.merchantNotices.notify).not.toHaveBeenCalled();
    expect(harness.initiate).not.toHaveBeenCalled();
  });

  it("discards a completed current Shopify checkout", async () => {
    const harness = createHarness({
      lookupOutcome: {
        kind: "found",
        checkout: { ...checkout, completedAt: "2026-09-02T10:00:00Z" },
      },
    });

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "discarded-not-recoverable",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.snapshotBuilder.build).not.toHaveBeenCalled();
    expect(harness.consentReceipt.materialize).not.toHaveBeenCalled();
    expect(harness.initiate).not.toHaveBeenCalled();
  });

  it("persists a recoverable revoke before admission and creates no recovery record", async () => {
    const harness = createHarness({
      consentOutcome: { status: "MATERIALISED_REVOKED" },
    });

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "discarded-consent-revoked",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.consentReceipt.materialize).toHaveBeenCalledOnce();
    expect(harness.initiate).not.toHaveBeenCalled();
    expect(harness.order.at(-1)).toBe("consent");
  });

  it("denies proactive work for an invalid receipt without mutating consent or recovery", async () => {
    const harness = createHarness({
      latestRecovery: { status: "DETECTED", generation: 4 },
      continueProgress: true,
      consentOutcome: { status: "INVALID_OR_AMBIGUOUS_RECEIPT" },
    });

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "discarded-consent-invalid",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.continueInitialOutreach).not.toHaveBeenCalled();
    expect(harness.initiate).not.toHaveBeenCalled();
  });

  it("rethrows operational consent configuration failures for worker retry without outreach", async () => {
    const cause = new Error(
      "Shared keyring parser rejected deployment configuration",
    );
    const harness = createHarness({
      consentOutcome: {
        status: "MATERIALISATION_FAILURE",
        reason: "KEYRING_INVALID",
        cause,
      },
    });

    await expect(harness.service.materialize(candidate)).rejects.toMatchObject({
      message:
        "Shopify checkout consent materialisation failed: KEYRING_INVALID",
      cause,
    });
    expect(harness.initiate).not.toHaveBeenCalled();
  });

  it("passes an already materialised grant into normal checkout admission", async () => {
    const harness = createHarness({
      consentOutcome: {
        status: "MATERIALISED_GRANTED",
        recipient: "15551234567",
        customerId: "customer-1",
      },
    });

    await expect(harness.service.materialize(candidate)).resolves.toEqual({
      outcome: "recovery-created",
      checkoutToken: candidate.checkoutToken,
    });
    expect(harness.initiate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        customer: expect.objectContaining({ phone: "+15551234567" }),
      }),
      1,
      "15551234567",
      "customer-1",
    );
  });

  it("advances an expired generation and passes that generation to canonical initiation", async () => {
    const harness = createHarness({
      latestRecovery: { status: "EXPIRED", generation: 4 },
    });

    const result = await harness.service.materialize(candidate);

    expect(result.outcome).toBe("recovery-created");
    expect(harness.initiate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ checkoutToken: candidate.checkoutToken }),
      5,
      "15551234567",
      "customer-1",
    );
  });
});

describe("updated basket after confirmed delivery failure", () => {
  it("does not continue the old attempt and starts the next generation after revalidation", async () => {
    const h = createHarness({
      latestRecovery: { status: "MESSAGE_SENT", generation: 1 },
      continueProgress: true,
      failedResumption: "successor",
      marketingWindow: { kind: "ready" },
    });
    const result = await h.service.materialize({
      ...candidate,
      lastActivityAt: "2026-11-28T11:35:00Z",
    });
    expect(result.outcome).toBe("recovery-created");
    expect(h.continueInitialOutreach).not.toHaveBeenCalled();
    expect(h.initiate).toHaveBeenCalledWith(
      expect.anything(),
      2,
      "15551234567",
      "customer-1",
    );
  });
  it("retains a successor candidate on the marketing hold without initial admission", async () => {
    const h = createHarness({
      latestRecovery: { status: "CANCELLED", generation: 1 },
      continueProgress: true,
      failedResumption: "successor",
      marketingWindow: {
        kind: "held",
        reason: "recipient-retry-cooldown",
        notBeforeAt: new Date(Date.now() + 60_000),
      },
    });
    expect(
      await h.service.materialize({
        ...candidate,
        lastActivityAt: "2026-11-28T11:35:00Z",
      }),
    ).toMatchObject({
      outcome: "deferred-marketing-cooldown",
      dueAtMs: expect.any(Number),
      reason: "recipient-retry-cooldown",
    });
    expect(h.continueInitialOutreach).not.toHaveBeenCalled();
    expect(h.initiate).not.toHaveBeenCalled();
  });
  it("never treats an unrelated cancelled checkout as an authorised successor", async () => {
    const h = createHarness({
      latestRecovery: { status: "CANCELLED", generation: 1 },
      failedResumption: "unchanged",
    });
    expect(
      await h.service.materialize({
        ...candidate,
        lastActivityAt: "2026-11-28T11:35:00Z",
      }),
    ).toMatchObject({ outcome: "discarded-terminal" });
    expect(h.initiate).not.toHaveBeenCalled();
  });
});

describe("late recipient marketing admission refusal", () => {
  it("keeps the candidate for a delayed re-entry when final admission is held", async () => {
    const h = createHarness({ marketingWindow: { kind: "ready" } });
    const error = new InitialMarketingDeferred(
      { kind: "held", reason: "recipient-retry-busy" },
      new Date(),
    );
    h.initiate.mockRejectedValueOnce(error);
    await expect(h.service.materialize(candidate)).resolves.toEqual({
      outcome: "deferred-marketing-cooldown",
      checkoutToken: candidate.checkoutToken,
      dueAtMs: error.dueAtMs,
      reason: error.reason,
    });
    expect(h.initiate).toHaveBeenCalledOnce();
  });
});

describe("initial preparation deferral", () => {
  it("returns a delayed re-entry with the original preparation reason", async () => {
    const h = createHarness({ marketingWindow: { kind: "ready" } });
    const error = new InitialPreparationDeferred(
      "NO_APPROVED_ASSIGNMENT",
      300_000,
    );
    h.initiate.mockRejectedValueOnce(error);
    await expect(h.service.materialize(candidate)).resolves.toEqual({
      outcome: "deferred-initial-preparation",
      checkoutToken: candidate.checkoutToken,
      dueAtMs: error.dueAtMs,
      reason: error.reason,
    });
    expect(h.initiate).toHaveBeenCalledOnce();
  });
});
