import { describe, expect, it, vi } from "vitest";
import {
  createRecoveryOutreachFollowUpJobId,
  scheduledFollowUpDeferral,
} from "../../src/domain/recovery-outreach-follow-up.js";
import { RecoveryOutreachAttemptService } from "../../src/services/recovery-outreach-attempt.service.js";
import { safeParseEffectiveRecoveryPolicy } from "@modainteract/moda-interact-shared/recovery-policy";

describe("recovery outreach follow-up", () => {
  it("fails closed when durable attempt persistence is unavailable", async () => {
    const service = new RecoveryOutreachAttemptService({} as any);
    const policy = {
      recoveryDelayMinutes: 30,
      recoveryOfferMode: "NONE" as const,
      authorisedDiscountIds: [],
      fixedDiscountId: null,
      followUpEnabled: true,
      followUpDelayMinutes: 60,
      source: "MERCHANT" as const,
      offerSnapshot: null,
    };

    await expect(
      service.getOrCreate({
        recoveryId: "recovery-1",
        sequence: 1,
        policy,
        recipient: "15551234567",
      }),
    ).rejects.toThrow("Recovery outreach attempt persistence is unavailable");
    await expect(
      service.getOrCreateFollowUp({
        recoveryId: "recovery-1",
        recipient: "15551234567",
        initialAttempt: {
          configuredOfferMode: "NONE",
          fixedDiscountId: null,
          offerSnapshot: null,
        },
      }),
    ).rejects.toThrow("Recovery outreach attempt persistence is unavailable");
  });

  it("uses the exact deterministic sequence-two job identity", () => {
    expect(
      createRecoveryOutreachFollowUpJobId({
        checkoutRecoveryId: "recovery-1",
        sequence: 2,
      }),
    ).toBe("recovery-outreach-follow-up:recovery-1:2");
  });

  it("gives delayed retry jobs stable deadline-specific identities", () => {
    const input = { checkoutRecoveryId: "recovery-1", sequence: 2 as const };
    const deadline = new Date("2026-10-12T00:00:00Z");

    expect(createRecoveryOutreachFollowUpJobId(input, deadline)).toBe(
      `recovery-outreach-follow-up:recovery-1:2--${deadline.getTime()}`,
    );
    expect(createRecoveryOutreachFollowUpJobId(input, deadline)).toBe(
      createRecoveryOutreachFollowUpJobId(input, deadline),
    );
    expect(
      createRecoveryOutreachFollowUpJobId(
        input,
        new Date(deadline.getTime() + 1),
      ),
    ).not.toBe(createRecoveryOutreachFollowUpJobId(input, deadline));
  });

  it("rejects an invalid fixed policy and accepts a disabled follow-up snapshot", () => {
    expect(
      safeParseEffectiveRecoveryPolicy({
        recoveryDelayMinutes: 30,
        recoveryOfferMode: "FIXED",
        fixedShopifyDiscountId: null,
        followUpEnabled: false,
        followUpDelayMinutes: null,
        source: "MERCHANT",
      }).success,
    ).toBe(false);
    expect(
      safeParseEffectiveRecoveryPolicy({
        recoveryDelayMinutes: 30,
        recoveryOfferMode: "NONE",
        fixedShopifyDiscountId: null,
        followUpEnabled: false,
        followUpDelayMinutes: null,
        source: "MERCHANT",
      }).success,
    ).toBe(true);
  });

  it("reuses the durable attempt identity and marks engagement", async () => {
    const attempt = {
      id: "attempt-1",
      status: "WAITING_FOR_RESPONSE",
      sequence: 1,
      sentAt: new Date("2026-09-16T10:00:00Z"),
      customerRespondedAt: null,
    };
    const database = {
      recoveryOutreachAttempt: {
        upsert: vi.fn(async () => attempt),
        findFirst: vi.fn(async () => attempt),
        updateMany: vi.fn(async () => ({ count: 1 })),
        update: vi.fn(async () => attempt),
      },
      conversation: {
        findUnique: vi.fn(async () => ({ checkoutRecoveryId: "recovery-1" })),
      },
    } as any;
    const service = new RecoveryOutreachAttemptService(database);
    const policy = {
      recoveryDelayMinutes: 30,
      recoveryOfferMode: "NONE" as const,
      authorisedDiscountIds: [],
      fixedDiscountId: null,
      followUpEnabled: true,
      followUpDelayMinutes: 60,
      source: "MERCHANT" as const,
      offerSnapshot: null,
    };
    await expect(
      service.getOrCreateFollowUp({
        recoveryId: "recovery-1",
        recipient: "15551234567",
        initialAttempt: {
          recipient: "15551234567",
          configuredOfferMode: "FIXED",
          fixedDiscountId: "discount-1",
          offerSnapshot: { id: "discount-1", title: "Saved offer" },
        },
      }),
    ).resolves.toEqual(attempt);
    expect(database.recoveryOutreachAttempt.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          recipient: "15551234567",
          configuredOfferMode: "FIXED",
          fixedDiscountId: "discount-1",
          offerSnapshot: { id: "discount-1", title: "Saved offer" },
        }),
      }),
    );
    await service.getOrCreate({
      recoveryId: "recovery-1",
      sequence: 1,
      policy,
      recipient: "15551234567",
    });
    await service.getOrCreate({
      recoveryId: "recovery-1",
      sequence: 1,
      policy,
      recipient: "15551234567",
    });
    expect(database.recoveryOutreachAttempt.upsert).toHaveBeenCalledTimes(3);
    await service.markEngagedForConversation(
      "conversation-1",
      new Date("2026-09-16T10:01:00Z"),
    );
    expect(database.recoveryOutreachAttempt.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "attempt-1",
          status: { in: ["WAITING_FOR_RESPONSE", "NO_RESPONSE", "ENGAGED"] },
          OR: [
            { customerRespondedAt: null },
            { customerRespondedAt: { gt: new Date("2026-09-16T10:01:00Z") } },
          ],
        }),
      }),
    );
  });

  it("observes no response idempotently without reopening other statuses", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const service = new RecoveryOutreachAttemptService({
      recoveryOutreachAttempt: { updateMany },
    } as any);
    await service.markNoResponseIfWaiting("attempt-1");
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "attempt-1",
        status: { in: ["WAITING_FOR_RESPONSE", "NO_RESPONSE"] },
        customerRespondedAt: null,
        sentAt: { not: null },
      },
      data: { status: "NO_RESPONSE" },
    });
  });

  it.each([
    ["preparation", "NO_APPROVED_ASSIGNMENT"],
    ["preparation", "PROVIDER_UNAVAILABLE"],
    ["capacity", "capacity-exhausted"],
    ["capacity", "billing-period-closing"],
    ["capacity", "billing-period-reconciliation"],
    ["funding", "follow-up-funding-leased"],
    ["funding", "billing-period-reconciliation"],
    ["funding", "reservation-in-flight"],
  ] as const)("defers %s %s for five minutes", (stage, reason) => {
    expect(scheduledFollowUpDeferral(stage, reason, 300_000, 1_000)).toEqual({
      kind: "follow-up-deferred",
      stage,
      reason,
      dueAtMs: 301_000,
    });
  });

  it.each([
    ["preparation", "IDENTITY_MISMATCH"],
    ["preparation", "OUTSIDE_CHECKOUT"],
    ["preparation", "CHECKOUT_UNTRUSTED"],
    ["preparation", "PREVIOUS_OFFER_UNKNOWN"],
    ["capacity", "reservation-in-flight"],
    ["capacity", "feature-unavailable"],
    ["funding", "provider-outcome-unknown"],
    ["funding", "identity-conflict"],
  ] as const)("does not automatically defer %s %s", (stage, reason) => {
    expect(scheduledFollowUpDeferral(stage, reason, 300_000, 1_000)).toBeNull();
  });

  it("does not overwrite a durable attempt recipient on replay", async () => {
    const database = {
      recoveryOutreachAttempt: {
        upsert: vi.fn(async () => ({
          id: "attempt-2",
          recipient: "15551234567",
        })),
      },
    } as any;
    const service = new RecoveryOutreachAttemptService(database);

    await service.getOrCreateFollowUp({
      recoveryId: "recovery-1",
      recipient: "447700900123",
      initialAttempt: {
        configuredOfferMode: "NONE",
        fixedDiscountId: null,
        offerSnapshot: null,
      },
    });

    expect(database.recoveryOutreachAttempt.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ recipient: "447700900123" }),
        update: {},
      }),
    );
  });
});
