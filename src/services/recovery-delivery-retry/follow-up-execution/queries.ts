import { actionableRecoveryRetryDiscovery } from "../../../domain/recovery-outreach-retry-policy.js";
import type { Db } from "./types.js";

export type Cursor = { notBeforeAt: Date; id: string };

export const readOwner = (db: Db, recoveryId: string) =>
  db.checkoutRecovery.findUnique({
    where: { id: recoveryId },
    select: {
      id: true,
      shopId: true,
      checkoutToken: true,
      customerId: true,
      status: true,
      completedAt: true,
      expiredAt: true,
      shop: { select: { platform: true, status: true } },
      conversation: { select: { id: true, languageTag: true } },
    },
  });
export type Recovery = NonNullable<Awaited<ReturnType<typeof readOwner>>>;

/** Separate bounded scan, so old initial intents cannot starve follow-ups.
 * A previously funded attempt is deliberately eligible for rediscovery. */
export async function listDueScheduledFollowUpRetries(
  db: Pick<Db, "recoveryOutreachRetryIntent">,
  input: { now: Date; limit: number; after?: Cursor },
) {
  if (
    !Number.isFinite(input.now.getTime()) ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 250 ||
    (input.after &&
      (!input.after.id || !Number.isFinite(input.after.notBeforeAt.getTime())))
  )
    throw new RangeError("Invalid follow-up retry discovery page");
  return db.recoveryOutreachRetryIntent.findMany({
    where: {
      ...actionableRecoveryRetryDiscovery(),
      cancelledAt: null,
      notBeforeAt: { lte: input.now },
      failedAttempt: {
        trigger: "NO_RESPONSE_FOLLOW_UP",
        initiatedBy: "AUTOMATION",
        status: "FAILED",
      },
      ...(input.after
        ? {
            OR: [
              { notBeforeAt: { gt: input.after.notBeforeAt } },
              {
                notBeforeAt: input.after.notBeforeAt,
                id: { gt: input.after.id },
              },
            ],
          }
        : {}),
    },
    orderBy: [{ notBeforeAt: "asc" }, { id: "asc" }],
    select: { id: true, notBeforeAt: true },
    take: input.limit,
  });
}
