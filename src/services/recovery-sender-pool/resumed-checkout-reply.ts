import type { PrismaClient } from "@prisma/client";
import {
  isCheckoutRecoveryWithinLifetime,
  parseCheckoutRecoveryLifetimeDays,
} from "../recovery-lifetime/checkout-recovery-lifetime.js";

/** Allow replies to a sent reminder after checkout resumes without
 * reopening the recovery or a released sender assignment. */
export async function canReplyToResumedCheckout(
  db: Pick<PrismaClient, "$queryRawUnsafe">,
  recoveryId: string,
  now: Date,
): Promise<boolean> {
  const [original] = await db.$queryRawUnsafe<
    Array<{
      lastExternalActivityAt: Date;
      checkoutRecoveryLifetimeDays: number;
    }>
  >(
    `SELECT r."lastExternalActivityAt", config."checkoutRecoveryLifetimeDays"
      FROM commerce."CheckoutRecovery" r
      JOIN commerce."Shop" shop ON shop.id = r."shopId"
      JOIN public."BackgroundRuntimeConfig" config ON config.id = 'default'
      WHERE r.id = $1
        AND shop.platform IN ('SHOPIFY', 'WOOCOMMERCE')
        AND r.status = 'CANCELLED'
        AND r."messageSentAt" IS NOT NULL
        AND r."completedAt" IS NULL
        AND r."expiredAt" IS NULL
        AND (
          SELECT h.reason = 'CHECKOUT_RESUMED'
            AND h.source = lower(shop.platform::text) || '.checkout'
          FROM commerce."CheckoutRecoveryStatusHistory" h
          WHERE h."checkoutRecoveryId" = r.id AND h."toStatus" = 'CANCELLED'
          ORDER BY h."occurredAt" DESC, h.id DESC LIMIT 1
        )
        AND COALESCE((
          SELECT successor.status = 'DETECTED'
          FROM commerce."CheckoutRecovery" successor
          WHERE successor."shopId" = r."shopId"
            AND successor."checkoutToken" = r."checkoutToken"
            AND successor.generation > r.generation
            -- A checkout reopen can cancel a cycle before it sends anything.
            -- The guard below still checks every successor for send or terminal evidence.
            AND NOT (
              successor.status = 'CANCELLED'
              AND COALESCE((
                SELECT h.reason = 'CHECKOUT_RESUMED'
                  AND h.source = lower(shop.platform::text) || '.checkout'
                FROM commerce."CheckoutRecoveryStatusHistory" h
                WHERE h."checkoutRecoveryId" = successor.id AND h."toStatus" = 'CANCELLED'
                ORDER BY h."occurredAt" DESC, h.id DESC LIMIT 1
              ), FALSE)
            )
          ORDER BY successor.generation DESC LIMIT 1
        ), TRUE)
        AND NOT EXISTS (
          SELECT 1 FROM commerce."CheckoutRecovery" newer
          WHERE newer."shopId" = r."shopId"
            AND newer."checkoutToken" = r."checkoutToken"
            AND newer.generation > r.generation
            AND (newer."messageSentAt" IS NOT NULL
              OR newer."completedAt" IS NOT NULL
              OR newer."expiredAt" IS NOT NULL)
        )`,
    recoveryId,
  );
  return (
    !!original &&
    isCheckoutRecoveryWithinLifetime({
      lastExternalActivityAt: original.lastExternalActivityAt,
      now,
      checkoutRecoveryLifetimeDays: parseCheckoutRecoveryLifetimeDays(
        original.checkoutRecoveryLifetimeDays,
      ),
    })
  );
}
