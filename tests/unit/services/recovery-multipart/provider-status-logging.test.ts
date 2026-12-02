import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  observe: vi.fn(),
}));
vi.mock("@modainteract/moda-interact-shared/logging", () => ({
  createLogger: () => ({ info: mocks.info, warn: mocks.warn }),
}));
vi.mock("../../../../src/runtime/deployment-environment.js", () => ({
  resolveDeploymentEnvironmentName: () => "test",
}));
vi.mock("../../../../src/services/recovery-multipart/engine.js", () => ({
  RecoveryMultipartDeliveryEngine: class {
    observe = mocks.observe;
  },
}));
vi.mock("../../../../src/services/recovery-multipart/frozen.js", () => ({
  MULTIPART_REPAIR_MS: 1000,
}));

import { processMultipartStatus } from "../../../../src/services/recovery-multipart/runtime.js";

const event = {
  schemaVersion: 3,
  providerAccountId: "account-1",
  providerPhoneNumberId: "sender-1",
  providerMessageId: "wamid-manual",
  occurredAt: "2026-11-30T10:54:08.000Z",
  status: "FAILED",
  failure: { providerCode: "131049" },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("provider status receipt logging", () => {
  it.each([true, false])(
    "logs failure before multipart lookup (handled=%s)",
    async (handled) => {
      mocks.observe.mockImplementationOnce(async () => {
        expect(mocks.warn).toHaveBeenCalledWith(
          "whatsapp.provider_status.received",
          {
            providerAccountId: event.providerAccountId,
            providerSenderAssetId: event.providerPhoneNumberId,
            providerMessageId: event.providerMessageId,
            occurredAt: event.occurredAt,
            status: "FAILED",
            providerFailureCode: "131049",
          },
        );
        return handled;
      });
      await expect(processMultipartStatus(event)).resolves.toBe(handled);
      expect(mocks.observe).toHaveBeenCalledWith(event);
    },
  );

  it("logs successful and legacy statuses without inventing a failure code", async () => {
    mocks.observe.mockResolvedValueOnce(false);
    await processMultipartStatus({
      schemaVersion: 2,
      providerAccountId: event.providerAccountId,
      providerPhoneNumberId: event.providerPhoneNumberId,
      providerMessageId: event.providerMessageId,
      occurredAt: event.occurredAt,
      status: "DELIVERED",
    });
    expect(mocks.info).toHaveBeenCalledWith(
      "whatsapp.provider_status.received",
      expect.objectContaining({
        status: "DELIVERED",
        providerFailureCode: null,
      }),
    );
  });

  it("does not look up malformed queue payloads", async () => {
    await expect(processMultipartStatus({ status: "FAILED" })).resolves.toBe(
      false,
    );
    expect(mocks.observe).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
    expect(mocks.info).not.toHaveBeenCalled();
  });
});
