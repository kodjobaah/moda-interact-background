import { afterEach, expect, it, vi } from "vitest";
import { startDynamicLeasedScheduler } from "../../../../src/runtime/dynamic-leased-scheduler.js";
import type { BackgroundRuntimeConfigService } from "../../../../src/runtime/background-runtime-config.js";
import type { BackgroundRuntimeLeaseService } from "../../../../src/runtime/background-runtime-lease.js";
import { enqueueShopRemoval } from "../../../../src/services/shop-removal/queue.js";

afterEach(() => vi.useRealTimers());

it("dispatches at startup and every minute independently of the daily reconciliation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
  const config = {
    current: () => ({}),
    getFresh: async () => ({}),
    subscribe: () => () => {},
  } as unknown as BackgroundRuntimeConfigService;
  const lastRun = new Map<string, number>();
  let reconciliationSeconds = 1_440 * 60;
  const lease = {
    async runWithLease(
      name: string,
      run: () => Promise<void>,
      cadenceSeconds = 0,
    ) {
      const now = Date.now();
      if (now - (lastRun.get(name) ?? -Infinity) < 1_000 * cadenceSeconds) {
        return { kind: "skipped" };
      }
      lastRun.set(name, now);
      await run();
      return { kind: "completed" };
    },
  } as unknown as BackgroundRuntimeLeaseService;
  const dispatch = vi.fn();
  const reconcile = vi.fn();
  const options = {
    config,
    lease,
    intervalMs: 60_000,
    fixedCadence: true,
    runImmediately: true,
  };
  const stopDispatch = await startDynamicLeasedScheduler({
    ...options,
    leaseName: "SHOP_REMOVAL_DISPATCH",
    run: dispatch,
  });
  const stopReconcile = await startDynamicLeasedScheduler({
    ...options,
    leaseName: "SHOP_REMOVAL_RECONCILIATION",
    getLeaseCadenceSeconds: () => reconciliationSeconds,
    run: reconcile,
  });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(reconcile).toHaveBeenCalledTimes(1);
  reconciliationSeconds = 60;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(reconcile).toHaveBeenCalledTimes(2);
  await Promise.all([stopDispatch(), stopReconcile()]);
  expect(vi.getTimerCount()).toBe(0);
});

it("only advances existing delayed jobs and uses an idempotent queue ID", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
  const now = Date.now();
  const zscore = vi.fn().mockResolvedValue(String((now + 60_000) * 4096));
  const changeDelay = vi.fn();
  const add = vi.fn();
  const queue = {
    toKey: vi.fn().mockReturnValue("bull:shop-removal:delayed"),
    getJob: vi.fn().mockResolvedValue({ changeDelay }),
    add,
  } as unknown as Parameters<typeof enqueueShopRemoval>[0];
  const job = { shopRemovalId: "test", installationGeneration: 1 };
  await enqueueShopRemoval(queue, { zscore }, job, now + 120_000);
  expect(changeDelay).not.toHaveBeenCalled();
  await enqueueShopRemoval(queue, { zscore }, job, now + 10_000);
  expect(changeDelay).toHaveBeenCalledWith(10_000);
  expect(add).not.toHaveBeenCalled();
  zscore.mockResolvedValue(null);
  await enqueueShopRemoval(queue, { zscore }, job, now - 10_000);
  expect(add).toHaveBeenCalledWith("purge-shop-generation", job, {
    jobId: "shop-removal-test-g1",
    delay: 0,
    removeOnComplete: true,
    removeOnFail: true,
  });
});
