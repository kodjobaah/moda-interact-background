import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient, type ShopRemoval } from "@prisma/client";
import {
  SHOP_REMOVAL_LEASE_MS,
  type ShopRemovalClaim,
  type ShopRemovalFailureCode,
  type ShopRemovalJob,
} from "./contracts.js";

type RemovalDatabase = Pick<PrismaClient, "$transaction">;

// Inventory, tenant-scoped deletes, and their verification commit together.
// Allow more time than Prisma's default while keeping the lock below the lease.
const SHOP_REMOVAL_OWNED_TRANSACTION_TIMEOUT_MS = 30_000;

export class ShopRemovalOwnershipLost extends Error {
  constructor() {
    super("Shop removal claim is no longer owned by this attempt.");
  }
}

export function canClaimShopRemoval(
  row: ShopRemoval,
  generation: number,
  now: Date,
): boolean {
  return (
    row.installationGeneration === generation &&
    (row.status === "PENDING_REMOVAL" || row.status === "REMOVING") &&
    row.redactReceivedAt !== null &&
    row.removalDueAt !== null &&
    row.removalDueAt <= now &&
    (!row.nextRemovalAttemptAt || row.nextRemovalAttemptAt <= now) &&
    (!row.removalLeaseExpiresAt || row.removalLeaseExpiresAt <= now)
  );
}

export function shopRemovalRetryDelayMs(attempts: number): number {
  return Math.min(
    3_600_000,
    60_000 * 2 ** Math.min(Math.max(0, attempts - 1), 6),
  );
}

export class ShopRemovalClaims {
  constructor(private readonly database: RemovalDatabase) {}

  async claim(job: ShopRemovalJob): Promise<ShopRemovalClaim | null> {
    return this.database.$transaction(async (tx) => {
      const identity = await tx.shopRemoval.findUnique({
        where: { id: job.shopRemovalId },
        select: { shopifyShopId: true },
      });
      if (!identity) return null;
      const { row, now } = await this.lockAndRead(
        tx,
        job,
        identity.shopifyShopId,
      );
      if (!row || !canClaimShopRemoval(row, job.installationGeneration, now))
        return null;

      const removalAttemptId = randomUUID();
      await tx.shopRemoval.update({
        where: { id: row.id },
        data: {
          status: "REMOVING",
          removalAttemptId,
          removalLeaseExpiresAt: new Date(
            now.getTime() + SHOP_REMOVAL_LEASE_MS,
          ),
          nextRemovalAttemptAt: null,
        },
      });
      await tx.shopRemovalEvent.create({
        data: {
          shopRemovalId: row.id,
          installationGeneration: job.installationGeneration,
          type: "REMOVAL_STARTED",
          deduplicationKey: `removal-started:${removalAttemptId}`,
          occurredAt: now,
          removalAttemptId,
        },
      });
      return {
        ...job,
        shopifyShopId: identity.shopifyShopId,
        removalAttemptId,
      };
    });
  }

  async withOwnership<T>(
    claim: ShopRemovalClaim,
    work: (tx: Prisma.TransactionClient, now: Date) => Promise<T>,
  ): Promise<T> {
    return this.database.$transaction(
      async (tx) => {
        const { row, now } = await this.lockAndRead(
          tx,
          claim,
          claim.shopifyShopId,
        );
        if (
          !row ||
          row.status !== "REMOVING" ||
          row.installationGeneration !== claim.installationGeneration ||
          row.removalAttemptId !== claim.removalAttemptId ||
          !row.removalLeaseExpiresAt ||
          row.removalLeaseExpiresAt <= now
        )
          throw new ShopRemovalOwnershipLost();

        return work(tx, now);
      },
      { timeout: SHOP_REMOVAL_OWNED_TRANSACTION_TIMEOUT_MS },
    );
  }

  async renew(claim: ShopRemovalClaim): Promise<void> {
    await this.withOwnership(claim, async (tx, now) => {
      await tx.shopRemoval.update({
        where: { id: claim.shopRemovalId },
        data: {
          removalLeaseExpiresAt: new Date(
            now.getTime() + SHOP_REMOVAL_LEASE_MS,
          ),
        },
      });
    });
  }

  async fail(
    claim: ShopRemovalClaim,
    failureCode: ShopRemovalFailureCode = "PURGE_EXECUTOR_FAILED",
  ): Promise<void> {
    await this.withOwnership(claim, async (tx, now) => {
      const attempts = await tx.shopRemovalEvent.count({
        where: {
          shopRemovalId: claim.shopRemovalId,
          installationGeneration: claim.installationGeneration,
          type: "REMOVAL_STARTED",
        },
      });
      await tx.shopRemoval.update({
        where: { id: claim.shopRemovalId },
        data: {
          removalAttemptId: null,
          removalLeaseExpiresAt: null,
          nextRemovalAttemptAt: new Date(
            now.getTime() + shopRemovalRetryDelayMs(attempts),
          ),
        },
      });
      await tx.shopRemovalEvent.create({
        data: {
          shopRemovalId: claim.shopRemovalId,
          installationGeneration: claim.installationGeneration,
          type: "REMOVAL_FAILED",
          deduplicationKey: `removal-failed:${claim.removalAttemptId}`,
          occurredAt: now,
          removalAttemptId: claim.removalAttemptId,
          failureCode,
        },
      });
    });
  }

  private async lockAndRead(
    tx: Prisma.TransactionClient,
    job: ShopRemovalJob,
    shopifyShopId: string,
  ): Promise<{ row: ShopRemoval | null; now: Date }> {
    await tx.$queryRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(hashtextextended('shopify-shop-removal:' || ${shopifyShopId}, 0)) IS NULL
    `);
    const [row, [clock]] = await Promise.all([
      tx.shopRemoval.findUnique({ where: { id: job.shopRemovalId } }),
      tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS now`,
    ]);
    return { row, now: clock.now };
  }
}
