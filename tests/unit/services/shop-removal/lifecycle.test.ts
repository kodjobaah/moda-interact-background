import type { PrismaClient, ShopRemoval } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import {
  ShopRemovalClaims,
  ShopRemovalOwnershipLost,
  shopRemovalRetryDelayMs,
} from "../../../../src/services/shop-removal/claims.js";
import {
  SHOP_REMOVAL_LEASE_MS,
  shopRemovalJobId,
} from "../../../../src/services/shop-removal/contracts.js";
import {
  dispatchShopRemovals,
  getShopRemovalHealth,
} from "../../../../src/services/shop-removal/dispatch.js";
import { processShopRemoval } from "../../../../src/workers/shop-removal.worker.js";

const NOW = new Date("2026-12-12T12:00:00Z");
const DAY = 86_400_000;
const JOB = { shopRemovalId: "removal-1", installationGeneration: 2 };

function setup() {
  let now = NOW;
  const row = {
    id: JOB.shopRemovalId,
    shopifyShopId: "123",
    installationGeneration: JOB.installationGeneration,
    status: "PENDING_REMOVAL",
    redactReceivedAt: NOW,
    removalDueAt: NOW,
    removalAttemptId: null,
    nextRemovalAttemptAt: null,
    removalLeaseExpiresAt: null,
  } satisfies Partial<ShopRemoval>;
  const data: Partial<ShopRemoval> = { ...row };
  const events: Record<string, unknown>[] = [];
  const tx = {
    $queryRaw: vi.fn(async (query: TemplateStringsArray | { sql: string }) =>
      ("sql" in query ? query.sql : query[0]).includes("clock_timestamp")
        ? [{ now }]
        : [],
    ),
    shopRemoval: {
      findUnique: vi.fn(async () => ({ ...data })),
      update: vi.fn(async (input: { data: Partial<ShopRemoval> }) =>
        Object.assign(data, input.data),
      ),
    },
    shopRemovalEvent: {
      create: vi.fn(async (input: { data: Record<string, unknown> }) =>
        events.push(input.data),
      ),
      count: vi.fn(
        async () =>
          events.filter((event) => event.type === "REMOVAL_STARTED").length,
      ),
    },
  };
  const transaction = vi.fn(
    (work: (db: typeof tx) => unknown, _options?: { timeout: number }) =>
      work(tx),
  );
  const repository = new ShopRemovalClaims({
    $transaction: transaction,
  } as unknown as Pick<PrismaClient, "$transaction">);
  return {
    data,
    events,
    repository,
    transaction,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

describe("shop removal claims", () => {
  it("gives owned purge work more than Prisma's default timeout and less than the lease", async () => {
    const { repository, transaction } = setup();
    const claim = (await repository.claim(JOB))!;
    const work = vi.fn(async () => "done");

    await expect(repository.withOwnership(claim, work)).resolves.toBe("done");
    const timeout = transaction.mock.lastCall?.[1]?.timeout ?? 0;
    expect(timeout).toBeGreaterThan(5_000);
    expect(timeout).toBeLessThan(SHOP_REMOVAL_LEASE_MS);
  });

  it("requires the recorded redact, due time, and current installation generation", async () => {
    const { data, repository } = setup();
    data.redactReceivedAt = null;
    expect(await repository.claim(JOB)).toBeNull();
    data.redactReceivedAt = NOW;
    data.removalDueAt = new Date(NOW.getTime() + 1);
    expect(await repository.claim(JOB)).toBeNull();
    data.removalDueAt = NOW;
    data.installationGeneration = 3;
    data.status = "INSTALLED";
    expect(await repository.claim(JOB)).toBeNull();
  });

  it("recovers from a crash after claim and fences the expired owner", async () => {
    const { repository, events, advance } = setup();
    const first = (await repository.claim(JOB))!;
    expect(await repository.claim(JOB)).toBeNull();
    advance(120_000);
    const second = (await repository.claim(JOB))!;
    expect(second.removalAttemptId).not.toBe(first.removalAttemptId);
    await expect(repository.renew(first)).rejects.toBeInstanceOf(
      ShopRemovalOwnershipLost,
    );
    await expect(repository.renew(second)).resolves.toBeUndefined();
    expect(events.map((event) => event.type)).toEqual([
      "REMOVAL_STARTED",
      "REMOVAL_STARTED",
    ]);
  });

  it("records a failed attempt and retries without reopening the reinstall fence", async () => {
    const { data, repository, events, advance } = setup();
    await processShopRemoval(JOB, repository, async () => {
      throw new Error("Potentially private provider detail");
    });
    expect(data.status).toBe("REMOVING");
    expect(data.nextRemovalAttemptAt).toEqual(new Date(NOW.getTime() + 60_000));
    expect(events[1]).toMatchObject({
      type: "REMOVAL_FAILED",
      failureCode: "PURGE_EXECUTOR_FAILED",
    });
    expect(JSON.stringify(events)).not.toContain("provider detail");
    expect(await repository.claim(JOB)).toBeNull();
    advance(60_000);
    expect(await repository.claim(JOB)).not.toBeNull();
    expect(shopRemovalRetryDelayMs(2)).toBe(120_000);
    expect(shopRemovalRetryDelayMs(100)).toBe(3_600_000);
  });
});

describe("shop removal dispatch", () => {
  it("reconstructs a missed delayed job with the maximum removal delay and deduplicates ticks", async () => {
    const row = {
      id: JOB.shopRemovalId,
      installationGeneration: JOB.installationGeneration,
      removalDueAt: new Date(NOW.getTime() + 29 * DAY),
      removalLeaseExpiresAt: null,
      nextRemovalAttemptAt: null,
    };
    const database = {
      shopRemoval: {
        findMany: vi.fn().mockResolvedValue([row]),
        count: vi.fn().mockResolvedValue(0),
      },
    } as unknown as Pick<PrismaClient, "shopRemoval">;
    const redis = new Map<string, number>();
    const enqueue = vi.fn(async (job: typeof JOB, wakeupAt: number) => {
      const id = shopRemovalJobId(job);
      redis.set(id, Math.min(redis.get(id) ?? Infinity, wakeupAt));
    });
    await expect(
      dispatchShopRemovals(database, async () => {
        throw new Error("Redis unavailable");
      }),
    ).rejects.toThrow("Redis unavailable");
    await expect(getShopRemovalHealth(database, NOW)).resolves.toMatchObject({
      pastDeadline: 0,
    });
    // Restart on the next dispatch tick, long before the daily reconciliation.
    await dispatchShopRemovals(database, enqueue);
    await dispatchShopRemovals(database, enqueue);
    expect([...redis]).toEqual([
      ["shop-removal-removal-1-g2", row.removalDueAt.getTime()],
    ]);
    expect(row.removalDueAt.getTime() - NOW.getTime()).toBe(29 * DAY);
  });
});
