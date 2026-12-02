import { describe, expect, it, vi } from "vitest";
import { waitForRaceBarrier } from "../../integration/fixtures/race-barrier.js";

const pending = () => new Promise<void>(() => {});

describe("integration race barrier", () => {
  it("allows the operation to remain held after reaching its barrier", async () => {
    await expect(
      waitForRaceBarrier(Promise.resolve(), "expected lock", pending()),
    ).resolves.toBeUndefined();
  });

  it("propagates the original rejection before a barrier is reached", async () => {
    const failure = new Error("sender configuration unavailable");
    await expect(
      waitForRaceBarrier(pending(), "expected lock", Promise.reject(failure)),
    ).rejects.toBe(failure);
  });

  it("rejects if an operation completes without reaching its barrier", async () => {
    await expect(
      waitForRaceBarrier(pending(), "expected lock", Promise.resolve()),
    ).rejects.toThrow("Operation completed before race barrier: expected lock");
  });

  it("observes a held counterparty failure while waiting for the second lock", async () => {
    const failure = new Error("counterparty transaction expired");
    await expect(
      waitForRaceBarrier(
        pending(),
        "second lock",
        pending(),
        Promise.reject(failure),
      ),
    ).rejects.toBe(failure);
  });

  it("bounds a stalled barrier so callers can release held transactions", async () => {
    vi.useFakeTimers();
    try {
      const assertion = expect(
        waitForRaceBarrier(pending(), "stalled lock", pending()),
      ).rejects.toThrow("Timed out waiting for race barrier: stalled lock");
      await vi.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
