import { describe, expect, it, vi } from "vitest";

vi.mock("../../../../src/lib/redis.js", () => ({
  connectionRedis: { eval: vi.fn() },
}));
vi.mock("../../../../src/lib/db.js", () => ({ default: {} }));

import {
  HumanCommandDispatcherService,
  type HumanDispatcherDependencies,
} from "../../../../src/services/recovery-conversation/human-command-dispatcher.service.js";
import { FollowUpClaimKeyIntegrityError } from "../../../../src/services/recovery-conversation/merchant-send-command.service.js";

const error = Object.assign(new Error("provider rejected"), {
  name: "WhatsAppServiceError",
  code: "provider-rejected",
  providerCode: "131026",
});

function fixture(kind: "HUMAN_TEXT" | "RECOVERY_FOLLOW_UP_TEMPLATE") {
  const command = {
    id: "cmd-1",
    shopId: "shop-1",
    conversationId: "conv-1",
    idempotencyKey: "send-1",
    followUpClaimKey: kind === "RECOVERY_FOLLOW_UP_TEMPLATE" ? "send-1" : null,
    kind,
    expectedControlRevision: 2,
    recipientSnapshot: "447700900001",
    textBody: "Hello",
    templateName: "follow_up",
    templateLanguageCode: "en",
    templateParameters: [],
    recoveryOutreachAttemptId: "attempt-1",
  };
  const admission = { kind: "free", sourceKey: "recovery-outreach:attempt-1" };
  const events: string[] = [];
  const reconciliation = {
    recordDefinitiveFailure: vi.fn(async (input: { reason: string }) => {
      events.push("persisted:" + input.reason);
      return { kind: "definitive-failure", messageId: "message-1" } as const;
    }),
    recordProviderUnknown: vi.fn(),
  };
  const billing = {
    admitAndRevalidate: vi.fn(async (_input: unknown) => ({
      kind: "admitted",
      admission,
    })),
    onDefinitiveProviderFailure: vi.fn(async () => {
      events.push("credit-released");
    }),
    onConfirmedProviderSend: vi.fn(),
    releaseBeforePermit: vi.fn(),
  };
  const recipientFailure = {
    afterPersistedRejection: vi.fn(async () => {
      events.push("reachability");
    }),
  };
  const deps = {
    database: {
      $queryRawUnsafe: vi.fn(async () => [
        {
          id: "conv-1",
          shopId: "shop-1",
          recoveryId: "recovery-1",
        },
      ]),
      $executeRawUnsafe: vi.fn(async () => 1),
    },
    evaluator: { evaluateHumanCommand: vi.fn(async () => ({ kind: "ready" })) },
    commands: {
      loadClaimedCommand: vi.fn(async () => ({ kind: "claimed", command })),
      deferCommand: vi.fn(async () => true),
    },
    execution: { evaluate: vi.fn(async () => ({ allowed: true })) },
    moderation: {
      effectiveText: vi.fn(async () => "Hello"),
      assessText: vi.fn(async () => ({ kind: "allow" })),
      requireCurrentAllowance: vi.fn(async () => true),
    },
    senderPreflight: vi.fn(async () => undefined),
    storedConsent: {
      preflight: vi.fn(async () => ({ kind: "allowed", snapshot: null })),
    },
    followUpTemplates: {
      resolve: vi.fn(async () => ({
        kind: "prepared",
        prepared: { purpose: "FOLLOW_UP_NO_OFFER" },
        send: {
          templateName: "follow_up",
          languageCode: "en",
          bodyParameters: ["trusted"],
          imageHeader: { link: "https://media.example.test/ready.jpg" },
          dynamicUrlButton: { index: 0, text: "checkout-token" },
          templateRegistration: {
            shopId: "shop-1",
            senderWabaId: "123456789",
            purpose: "FOLLOW_UP_NO_OFFER",
            variantId: "variant-1",
            registrationId: "reg-1",
            definitionId: "definition-1",
            providerTemplateId: "555",
            providerTemplateName: "follow_up",
            providerLanguageCode: "en",
            submittedContentHash: "a".repeat(64),
            bindingFingerprint: "a".repeat(64),
          },
        },
      })),
    },
    followUps: {
      claimSequenceTwo: vi.fn(async () => ({
        kind: "claimed",
        attemptId: "attempt-1",
      })),
    },
    followUpCancellations: {
      cancelClaimed: vi.fn(),
      repairCancelledClaims: vi.fn(),
    },
    fence: {
      admitFinalSend: vi.fn(async () => ({
        kind: "admitted",
        messageContent: "Hello",
      })),
    },
    preparation: {
      freeze: vi.fn(async () => ({
        kind: "frozen",
        body: "Hello",
        evidence: {
          schemaVersion: 1,
          outcome: "PASSTHROUGH",
          reason: "NOT_CONFIGURED",
          bodySha256: "unused",
        },
      })),
    },
    provider: {
      sendWhatsAppTemplate: vi.fn(async () => {
        throw error;
      }),
      sendWhatsAppText: vi.fn(async () => {
        throw error;
      }),
    },
    reconciliation,
    billing,
    recipientFailure,
    now: () => new Date("2026-10-22T15:00:00.000Z"),
  } as unknown as HumanDispatcherDependencies;
  return {
    dispatcher: new HumanCommandDispatcherService(deps),
    billing,
    reconciliation,
    recipientFailure,
    events,
    provider: deps.provider,
    deps,
  };
}

describe("ARCH-028-BACKGROUND-006 synchronous HUMAN recovery boundary", () => {
  it("fails before evaluation, claim cancellation or provider dispatch for a missing persisted key", async () => {
    const x = fixture("RECOVERY_FOLLOW_UP_TEMPLATE");
    const integrityError = new FollowUpClaimKeyIntegrityError("cmd-1");
    vi.mocked(x.deps.commands.loadClaimedCommand).mockRejectedValueOnce(
      integrityError,
    );
    await x.dispatcher.processClaim("cmd-1", "lease-1");
    expect(x.deps.evaluator.evaluateHumanCommand).not.toHaveBeenCalled();
    expect(x.deps.followUpCancellations.cancelClaimed).toHaveBeenCalledWith(
      "cmd-1",
      "lease-1",
      "follow_up_claim_key_integrity_failed",
      integrityError,
    );
    expect(x.deps.followUps.claimSequenceTwo).not.toHaveBeenCalled();
    expect(x.provider.sendWhatsAppTemplate).not.toHaveBeenCalled();
    await x.dispatcher.close();
  });

  it("corrects only after persisted 131026 on an admitted recovery follow-up", async () => {
    const x = fixture("RECOVERY_FOLLOW_UP_TEMPLATE");
    await x.dispatcher.processClaim("cmd-1", "lease-1");
    expect(x.events).toEqual([
      "persisted:131026",
      "credit-released",
      "reachability",
    ]);
    expect(x.recipientFailure.afterPersistedRejection).toHaveBeenCalledWith(
      "message-1",
    );
    expect(x.billing.onDefinitiveProviderFailure).toHaveBeenCalledOnce();
    await x.dispatcher.close();
  });

  it("does not apply recovery credit correction or reachability to HUMAN_TEXT", async () => {
    const x = fixture("HUMAN_TEXT");
    await x.dispatcher.processClaim("cmd-1", "lease-1");
    expect(x.events).toEqual(["persisted:provider_rejected"]);
    expect(x.recipientFailure.afterPersistedRejection).not.toHaveBeenCalled();
    expect(x.billing.onDefinitiveProviderFailure).not.toHaveBeenCalled();
    await x.dispatcher.close();
  });
});

describe("ARCH-045 merchant recovery Marketing admission", () => {
  it("denies withdrawn consent before claiming sequence two, billing or Meta", async () => {
    const x = fixture("RECOVERY_FOLLOW_UP_TEMPLATE");
    vi.mocked(x.deps.storedConsent!.preflight).mockResolvedValue({
      kind: "denied",
      reason: "stored-consent-denied",
    });
    await x.dispatcher.processClaim("cmd-1", "lease-1");
    expect(x.deps.followUps.claimSequenceTwo).not.toHaveBeenCalled();
    expect(x.billing.admitAndRevalidate).not.toHaveBeenCalled();
    expect(x.provider.sendWhatsAppTemplate).not.toHaveBeenCalled();
    expect(x.deps.followUpCancellations.cancelClaimed).toHaveBeenCalled();
    await x.dispatcher.close();
  });
  it.each(["template_not_allowed", "follow_up_unavailable"])(
    "denies %s from the approved template resolver before billing",
    async (reason) => {
      const x = fixture("RECOVERY_FOLLOW_UP_TEMPLATE");
      vi.mocked(x.deps.followUpTemplates!.resolve).mockResolvedValue({
        kind: "unavailable",
        reason,
      } as never);
      await x.dispatcher.processClaim("cmd-1", "lease-1");
      expect(x.deps.followUps.claimSequenceTwo).not.toHaveBeenCalled();
      expect(x.billing.admitAndRevalidate).not.toHaveBeenCalled();
      expect(x.provider.sendWhatsAppTemplate).not.toHaveBeenCalled();
      await x.dispatcher.close();
    },
  );
  it("rejects an unlinked template before claiming sequence two or charging", async () => {
    const x = fixture("RECOVERY_FOLLOW_UP_TEMPLATE");
    vi.mocked(x.deps.followUpTemplates!.resolve).mockResolvedValue({
      kind: "prepared",
      prepared: { purpose: "FOLLOW_UP_NO_OFFER" },
      send: {
        templateName: "follow_up",
        languageCode: "en",
        dynamicUrlButton: { index: 0, text: "checkout-token" },
      },
    } as never);
    await x.dispatcher.processClaim("cmd-1", "lease-1");
    expect(x.deps.followUps.claimSequenceTwo).not.toHaveBeenCalled();
    expect(x.billing.admitAndRevalidate).not.toHaveBeenCalled();
    expect(x.deps.fence.admitFinalSend).not.toHaveBeenCalled();
    expect(x.deps.followUpCancellations.cancelClaimed).toHaveBeenCalledWith(
      "cmd-1",
      "lease-1",
      "template_not_allowed",
    );
    expect(x.provider.sendWhatsAppTemplate).not.toHaveBeenCalled();
    await x.dispatcher.close();
  });

  it.each([
    "TEMPLATE_REGISTRATION_UNAVAILABLE",
    "local-no-contact",
    "customer-window-open",
    "terminal-recovery",
  ])(
    "cancels an unadmitted follow-up after late BG006 fence refusal: %s",
    async (reason) => {
      const x = fixture("RECOVERY_FOLLOW_UP_TEMPLATE");
      vi.mocked(x.deps.fence.admitFinalSend).mockResolvedValue({
        kind: "suppressed",
        reason,
      });
      await x.dispatcher.processClaim("cmd-1", "lease-1");
      expect(x.billing.admitAndRevalidate).toHaveBeenCalledOnce();
      // Claim release/credit compensation is the application-owned cancellation
      // transaction; calling the generic billing release here would race it.
      expect(x.deps.followUpCancellations.cancelClaimed).toHaveBeenCalledWith(
        "cmd-1",
        "lease-1",
        reason.toLowerCase().replaceAll(/[^a-z0-9_-]/g, "_"),
      );
      expect(x.billing.releaseBeforePermit).not.toHaveBeenCalled();
      expect(x.provider.sendWhatsAppTemplate).not.toHaveBeenCalled();
      expect(x.reconciliation.recordDefinitiveFailure).not.toHaveBeenCalled();
      await x.dispatcher.close();
    },
  );

  it.each([
    "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
    "TEMPLATE_PROVIDER_STATUS_STALE",
  ])(
    "holds the same funded follow-up on a temporary final-permit refusal: %s",
    async (reason) => {
      const x = fixture("RECOVERY_FOLLOW_UP_TEMPLATE");
      vi.mocked(x.deps.fence.admitFinalSend).mockResolvedValueOnce({
        kind: "suppressed",
        reason,
      });
      try {
        await x.dispatcher.processClaim("cmd-1", "lease-1");
        expect(x.deps.commands.deferCommand).toHaveBeenCalledWith(
          "cmd-1",
          "lease-1",
          reason.toLowerCase(),
          new Date("2026-10-22T15:00:30.000Z"),
        );
        expect(
          x.deps.followUpCancellations.cancelClaimed,
        ).not.toHaveBeenCalled();
        expect(x.billing.releaseBeforePermit).not.toHaveBeenCalled();
        expect(x.provider.sendWhatsAppTemplate).not.toHaveBeenCalled();

        await x.dispatcher.processClaim("cmd-1", "lease-2");
        expect(x.billing.admitAndRevalidate.mock.calls).toEqual([
          [expect.objectContaining({ sequenceTwoAttemptId: "attempt-1" })],
          [expect.objectContaining({ sequenceTwoAttemptId: "attempt-1" })],
        ]);
        expect(x.provider.sendWhatsAppTemplate).toHaveBeenCalledOnce();
      } finally {
        await x.dispatcher.close();
      }
    },
  );

  it("defers frozen brand media before obtaining a permit when it is stale", async () => {
    const x = fixture("HUMAN_TEXT");
    vi.mocked(x.deps.preparation.freeze).mockResolvedValueOnce({
      kind: "frozen",
      body: "Hello",
      evidence: { mediaPreparation: { plan: { kind: "BRAND_IMAGE" } } },
    } as never);
    x.deps.provider.sendWhatsAppImage = vi.fn();
    x.deps.mediaCurrent = vi.fn(async () => false);
    try {
      await x.dispatcher.processClaim("cmd-1", "lease-1");
      expect(x.deps.commands.deferCommand).toHaveBeenCalledWith(
        "cmd-1",
        "lease-1",
        "brand_media_stale",
        expect.any(Date),
      );
      expect(x.deps.fence.admitFinalSend).not.toHaveBeenCalled();
      expect(x.provider.sendWhatsAppText).not.toHaveBeenCalled();
      expect(x.provider.sendWhatsAppImage).not.toHaveBeenCalled();
    } finally {
      await x.dispatcher.close();
    }
  });

  it("forwards the prepared header, body, image and CTA without merchant parameter injection", async () => {
    const x = fixture("RECOVERY_FOLLOW_UP_TEMPLATE");
    await x.dispatcher.processClaim("cmd-1", "lease-1");
    expect(x.provider.sendWhatsAppTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        templateName: "follow_up",
        languageCode: "en",
        bodyParameters: ["trusted"],
        imageHeader: { link: "https://media.example.test/ready.jpg" },
        dynamicUrlButton: { index: 0, text: "checkout-token" },
      }),
    );
    expect(x.deps.fence.admitFinalSend).toHaveBeenCalledWith(
      expect.objectContaining({
        proactive: expect.objectContaining({
          templateRegistration: expect.objectContaining({
            variantId: "variant-1",
          }),
        }),
      }),
    );
    await x.dispatcher.close();
  });
  it("keeps HUMAN_TEXT a service-window reply; final STOP fence remains mandatory", async () => {
    const x = fixture("HUMAN_TEXT");
    vi.mocked(x.deps.storedConsent!.preflight).mockResolvedValue({
      kind: "denied",
      reason: "stored-consent-denied",
    });
    await x.dispatcher.processClaim("cmd-1", "lease-1");
    expect(x.deps.storedConsent!.preflight).not.toHaveBeenCalled();
    expect(x.deps.followUpTemplates!.resolve).not.toHaveBeenCalled();
    expect(x.deps.fence.admitFinalSend).toHaveBeenCalledOnce();
    await x.dispatcher.close();
  });
});
