import { describe, expect, it, vi } from "vitest";
import { resolveFinalPermitRefusal } from "../../../../src/services/outbound-whatsapp-admission/outbound-message-delivery/final-permit-outcome.js";

type Scope = Parameters<typeof resolveFinalPermitRefusal>[3];
type Expected = readonly [reason: string, cleanup: boolean];
const invalid: Expected = ["conversation-invalid", true];
const duplicate: Expected = ["duplicate", false];
const recoveryDuplicate: Expected = ["conversation-invalid", false];

// Explicit scope order: general, recovery, recovery-initial, Woo initial.
// This is the legacy behaviour, not the future D01 classification policy.
const cases: Array<readonly [string, ...Expected[]]> = [
  [
    "already-admitted-or-sent",
    duplicate,
    recoveryDuplicate,
    recoveryDuplicate,
    duplicate,
  ],
  ...[
    "recipient-retry-busy",
    "recipient-retry-cooldown",
    "recipient-retry-evidence-unavailable",
    "initial-funding-deferred",
  ].map(
    (reason) =>
      [reason, invalid, invalid, [reason, false], [reason, false]] as const,
  ),
  [
    "allowance-capacity-reopened",
    invalid,
    ["allowance-capacity-reopened", false],
    ["allowance-capacity-reopened", false],
    invalid,
  ],
  ...[
    "TEMPLATE_REGISTRATION_UNAVAILABLE",
    "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
    "TEMPLATE_PROVIDER_STATUS_STALE",
  ].map(
    (reason) =>
      [
        reason,
        invalid,
        [reason, true],
        [reason, true],
        [reason, true],
      ] as const,
  ),
  ["stale-inbound-version", invalid, invalid, invalid, invalid],
  ["sender-assignment-unavailable", invalid, invalid, invalid, invalid],
  ["recipient-suppressed", invalid, invalid, invalid, invalid],
  ["checkout-lifetime-policy-unavailable", invalid, invalid, invalid, invalid],
];
const scopes: Scope[] = [
  "general",
  "recovery",
  "recovery-initial",
  "woo-initial",
];

describe("final permit refusal compatibility", () => {
  for (const [reason, ...expected] of cases) {
    it.each(scopes.map((scope, index) => [scope, expected[index]!] as const))(
      `${reason} in %s`,
      async (scope, [outwardReason, cleanup]) => {
        const failPrepared = vi.fn().mockResolvedValue(undefined);
        await expect(
          resolveFinalPermitRefusal(
            { failPrepared },
            "message-1",
            reason,
            scope,
          ),
        ).resolves.toMatchObject({
          kind: "suppressed",
          reason: outwardReason,
          deliveryOutcome: { reasonCode: reason, stage: "final_permit" },
        });
        if (cleanup) {
          expect(failPrepared).toHaveBeenCalledExactlyOnceWith("message-1");
        } else {
          expect(failPrepared).not.toHaveBeenCalled();
        }
      },
    );
  }

  it.each(["general", "recovery"] as const)(
    "preserves the current lease's outbound when the %s permit rejects the previous lease",
    async (scope) => {
      const failPrepared = vi.fn();
      await expect(
        resolveFinalPermitRefusal(
          { failPrepared },
          "message-1",
          "turn-lease-lost",
          scope,
        ),
      ).resolves.toMatchObject({
        kind: "suppressed",
        reason: "turn-lease-lost",
        deliveryOutcome: {
          disposition: "DEFERRED",
          providerDispatchState: "NOT_DISPATCHED",
        },
      });
      expect(failPrepared).not.toHaveBeenCalled();
    },
  );

  it.each([
    "TEMPLATE_REGISTRATION_UNAVAILABLE",
    "TEMPLATE_PROVIDER_STATUS_UNRESOLVED",
    "TEMPLATE_PROVIDER_STATUS_STALE",
    "sender-assignment-unavailable",
    "recipient-suppressed",
    "checkout-lifetime-policy-unavailable",
  ])(
    "retains only a proven original initial template refusal (%s)",
    async (reason) => {
      for (const scope of ["recovery-initial", "woo-initial"] as const) {
        const failPrepared = vi.fn().mockResolvedValue(undefined);
        await expect(
          resolveFinalPermitRefusal(
            { failPrepared },
            "message-1",
            reason,
            scope,
            undefined,
            "attempt-1",
          ),
        ).resolves.toMatchObject({
          reason,
          deliveryOutcome: {
            stage: "final_permit",
            providerDispatchState: "NOT_DISPATCHED",
            reasonCode: reason,
          },
        });
        expect(failPrepared).not.toHaveBeenCalled();
        await resolveFinalPermitRefusal(
          { failPrepared },
          "message-1",
          reason,
          scope,
          undefined,
          "retry_intent",
        );
        expect(failPrepared).toHaveBeenCalledExactlyOnceWith("message-1");
      }
    },
  );

  it.each([
    "local-no-contact",
    "terminal-recovery",
    "stored-consent-denied",
    "stored-consent-revision-changed",
    "woo-consent-changed",
    "initial-credit-unavailable",
    "woo-recovery-credit-not-reserved",
    "MODERATION_BLOCKED",
  ])("keeps cleanup unchanged for %s", async (reason) => {
    const failPrepared = vi.fn().mockResolvedValue(undefined);
    await resolveFinalPermitRefusal(
      { failPrepared },
      "message-1",
      reason,
      "recovery-initial",
      undefined,
      "attempt-1",
    );
    expect(failPrepared).toHaveBeenCalledExactlyOnceWith("message-1");
  });

  it("does not retain a refusal with conflicting source evidence", async () => {
    const failPrepared = vi.fn().mockResolvedValue(undefined);
    await resolveFinalPermitRefusal(
      { failPrepared },
      "message-1",
      "sender-assignment-unavailable",
      "recovery-initial",
      "local-no-contact",
      "attempt-1",
    );
    expect(failPrepared).toHaveBeenCalledExactlyOnceWith("message-1");
  });

  it("propagates a cleanup failure rather than acknowledging the refusal", async () => {
    const error = new Error("cleanup failed");
    const failPrepared = vi.fn().mockRejectedValue(error);
    await expect(
      resolveFinalPermitRefusal(
        { failPrepared },
        "message-1",
        "stale-inbound-version",
        "recovery",
      ),
    ).rejects.toBe(error);
  });
});
