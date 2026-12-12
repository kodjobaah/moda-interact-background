import type { PrismaClient } from "@prisma/client";
import type { ShopRemovalJob } from "./contracts.js";

export const SHOP_REMOVAL_PAGE_SIZE = 100;
type DispatchDatabase = Pick<PrismaClient, "shopRemoval">;

export function shopRemovalWakeupAt(row: {
  removalDueAt: Date;
  removalLeaseExpiresAt: Date | null;
  nextRemovalAttemptAt: Date | null;
}): number {
  return Math.max(
    row.removalDueAt.getTime(),
    row.removalLeaseExpiresAt?.getTime() ?? 0,
    row.nextRemovalAttemptAt?.getTime() ?? 0,
  );
}

export async function dispatchShopRemovals(
  database: DispatchDatabase,
  enqueue: (job: ShopRemovalJob, wakeupAt: number) => Promise<void>,
): Promise<void> {
  let after: { removalDueAt: Date; id: string } | undefined;
  while (true) {
    const page = await database.shopRemoval.findMany({
      where: {
        status: { in: ["PENDING_REMOVAL", "REMOVING"] },
        redactReceivedAt: { not: null },
        removalDueAt: { not: null },
        ...(after && {
          OR: [
            { removalDueAt: { gt: after.removalDueAt } },
            { removalDueAt: after.removalDueAt, id: { gt: after.id } },
          ],
        }),
      },
      orderBy: [{ removalDueAt: "asc" }, { id: "asc" }],
      take: SHOP_REMOVAL_PAGE_SIZE,
      select: {
        id: true,
        installationGeneration: true,
        removalDueAt: true,
        removalLeaseExpiresAt: true,
        nextRemovalAttemptAt: true,
      },
    });
    for (const row of page) {
      if (!row.removalDueAt) continue;
      after = { id: row.id, removalDueAt: row.removalDueAt };
      await enqueue(
        {
          shopRemovalId: row.id,
          installationGeneration: row.installationGeneration,
        },
        shopRemovalWakeupAt({ ...row, removalDueAt: row.removalDueAt }),
      );
    }
    if (page.length < SHOP_REMOVAL_PAGE_SIZE) return;
  }
}

export async function getShopRemovalHealth(
  database: DispatchDatabase,
  now = new Date(),
) {
  const [pastDeadline, dueWithoutRedact, approachingDeadline, stalledClaims] =
    await Promise.all([
      database.shopRemoval.count({
        where: {
          status: { in: ["UNINSTALLED", "PENDING_REMOVAL", "REMOVING"] },
          removalDeadlineAt: { lte: now },
        },
      }),
      database.shopRemoval.count({
        where: {
          status: "UNINSTALLED",
          redactReceivedAt: null,
          removalDueAt: { lte: now },
        },
      }),
      database.shopRemoval.count({
        where: {
          status: { in: ["UNINSTALLED", "PENDING_REMOVAL", "REMOVING"] },
          removalDeadlineAt: {
            gt: now,
            lte: new Date(now.getTime() + 86_400_000),
          },
        },
      }),
      database.shopRemoval.count({
        where: {
          status: "REMOVING",
          removalLeaseExpiresAt: { lte: now },
        },
      }),
    ]);
  return { pastDeadline, dueWithoutRedact, approachingDeadline, stalledClaims };
}
