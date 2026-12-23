import type { Prisma } from "@prisma/client";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { isFollowUpRetryBlock } from "../../../domain/recovery-follow-up-retry-allowance.js";
import { cancelReopenedContinuation } from "../../recovery-allowance/storage.js";
import {
  first,
  rows,
  type RecoveryContext,
  type SqlTransaction,
} from "../recovery-conversation.sql.js";
import type {
  DispatchInput,
  FenceClock,
  LockedHumanCommand,
  ReadyFollowUpPermit,
} from "./types.js";

export async function checkAllowanceFunding(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  command: LockedHumanCommand | null,
  followUpPermit: ReadyFollowUpPermit | undefined,
  clock: FenceClock,
) {
  const initial = input.initialOutreach;
  // Every newly admitted recovery action is pinned to its immutable funded
  // block. Historical initial messages are deliberately not rewritten.
  let followUpBlockId: string | null = null;
  if (!initial && !followUpPermit) {
    const block =
      command?.kind === "RECOVERY_FOLLOW_UP_TEMPLATE"
        ? await first<{
            id: string;
            state: string;
            fundingKind: string;
            sourceKey: string;
            creditReservationId: string;
            logicalSource: string;
            reservationStatus: string;
            compensated: string | null;
          }>(
            tx,
            `
            SELECT b."id",b."state"::text,b."fundingKind"::text,r."sourceKey",r."status"::text AS "reservationStatus",r."compensationUsageEventId" AS "compensated",b."creditReservationId", $3::text AS "logicalSource"
            FROM "billing"."ConversationAllowanceBlock" b JOIN "billing"."UsageReservation" r ON r."id"=b."creditReservationId"
            WHERE b."conversationId"=$1 AND b."shopId"=$2 AND b."state"='PENDING' AND b."fundingKind"='FOLLOW_UP'`,
            context.id,
            context.shopId,
            `recovery-outreach:${command.recoveryOutreachAttemptId}`,
          )
        : input.senderType === "HUMAN"
          ? null
          : await first<{
              id: string;
              state: string;
              fundingKind: string;
              sourceKey: string;
              creditReservationId: string;
              logicalSource: string;
              reservationStatus: string;
              compensated: string | null;
            }>(
              tx,
              `
            SELECT b."id",b."state"::text,b."fundingKind"::text,r."sourceKey",r."status"::text AS "reservationStatus",r."compensationUsageEventId" AS "compensated",b."creditReservationId",
              CASE WHEN b."fundingKind"='CONTINUATION' THEN 'recovery-continuation:'||b."id" WHEN b."fundingKind"='FOLLOW_UP' THEN 'recovery-outreach:'||(SELECT a."id" FROM "commerce"."RecoveryOutreachAttempt" a WHERE a."checkoutRecoveryId"=$4 AND a."sequence"=2) ELSE NULL END AS "logicalSource"
            FROM "whatsapp"."ConversationMessage" m JOIN "billing"."ConversationAllowanceBlock" b ON b."id"=m."allowanceBlockId"
            JOIN "billing"."UsageReservation" r ON r."id"=b."creditReservationId"
            WHERE m."id"=$1 AND b."conversationId"=$2 AND b."shopId"=$3`,
              input.messageId,
              context.id,
              context.shopId,
              context.recoveryId,
            );
    if (
      input.senderType !== "HUMAN" ||
      command?.kind === "RECOVERY_FOLLOW_UP_TEMPLATE"
    ) {
      if (
        !block ||
        block.compensated ||
        !["PENDING", "ACTIVE", "EXHAUSTED"].includes(block.state) ||
        (block.state !== "PENDING" && block.reservationStatus !== "COMMITTED")
      )
        return {
          kind: "suppressed",
          reason: "allowance-funding-unavailable",
        } as const;
      if (block.state === "PENDING") {
        if (isFollowUpRetryBlock(block.id))
          return {
            kind: "suppressed",
            reason: "follow-up-retry-owner-required",
          } as const;
        if (
          input.messageId &&
          (await cancelReopenedContinuation(
            tx as Prisma.TransactionClient,
            block.id,
            input.messageId,
          ))
        )
          return {
            kind: "suppressed",
            reason: "allowance-capacity-reopened",
          } as const;
        const other = await first<{ id: string }>(
          tx,
          `SELECT "id" FROM "whatsapp"."ConversationMessage"
              WHERE "allowanceBlockId"=$1 AND "id"<>$2 LIMIT 1`,
          block.id,
          input.messageId ?? "",
        );
        if (
          other ||
          !block.logicalSource ||
          !(await hasExactInitialCredit(tx, {
            shopId: context.shopId,
            idempotencyKey: block.logicalSource,
            sourceKey: block.sourceKey,
            allowPaid: true,
            clock,
          }))
        )
          return {
            kind: "suppressed",
            reason: "allowance-opening-unavailable",
          } as const;
      }
      followUpBlockId =
        command?.kind === "RECOVERY_FOLLOW_UP_TEMPLATE" ? block.id : null;
    }
  }
  return { kind: "ready", followUpBlockId } as const;
}

// Database-only source eligibility after owner/prepared-message locking.
// Initial outreach, genuine follow-up and continuation openings share this proof.
export async function hasExactInitialCredit(
  tx: SqlTransaction,
  input: {
    shopId: string;
    idempotencyKey: string;
    sourceKey: string;
    allowPaid: boolean;
    clock: () => Date;
  },
): Promise<boolean> {
  const logical = createRecoveryIdempotencyKey(
    input.shopId,
    input.idempotencyKey,
  );
  const candidates = await rows<{ id: string; sourceKey: string }>(
    tx,
    `
    SELECT "id","sourceKey" FROM "billing"."UsageReservation"
    WHERE "sourceKey"=$1 OR (
      "shopId"=$2 AND "sourceKey" LIKE 'paid-included:%' AND right("sourceKey", length($1::text)+1)=':'||$1
    )
    ORDER BY "id" LIMIT 2 FOR SHARE`,
    logical,
    input.shopId,
  );
  if (candidates.length !== 1 || candidates[0]?.sourceKey !== input.sourceKey)
    return false;
  const now = input.clock();
  if (!Number.isFinite(now.getTime())) return false;
  const valid = await first<{ id: string }>(
    tx,
    `
    SELECT r."id" FROM "billing"."UsageReservation" r
    LEFT JOIN "billing"."ShopEntitlementCounter" c ON c."id"=r."counterId"
    LEFT JOIN "billing"."RecoveryCreditPurchase" l ON l."id"=r."purchasedCreditPurchaseId"
    LEFT JOIN "billing"."BillingPeriodEntitlementCounter" pc ON pc."id"=r."billingPeriodEntitlementCounterId"
    LEFT JOIN "billing"."BillingPeriod" p ON p."id"=pc."billingPeriodId"
    LEFT JOIN "billing"."Subscription" sub ON sub."shopId"=r."shopId"
    LEFT JOIN "billing"."PromotionalCreditGrant" g ON g."id"=r."promotionalCreditGrantId"
    LEFT JOIN "billing"."PromotionCampaign" campaign ON campaign."id"=g."campaignId"
    LEFT JOIN "billing"."BillingPeriod" promo_period
      ON promo_period."id"=g."billingPeriodId" AND promo_period."shopId"=g."shopId"
    LEFT JOIN "billing"."MerchantPromotionSelection" sel ON sel."shopId"=r."shopId"
    WHERE r."id"=$1 AND r."shopId"=$2 AND r."status"='RESERVED' AND r."quantity"=1
      AND r."committedUsageEventId" IS NULL AND r."compensationUsageEventId" IS NULL
      AND r."compensationReason" IS NULL AND r."compensationDisposition" IS NULL AND r."compensatedAt" IS NULL
      AND r."marketingDeferredAt" IS NULL AND (r."expiresAt" IS NULL OR r."expiresAt">$3)
      AND (
        (r."sourceKey"=$4 AND (
          (r."billingPeriodEntitlementCounterId" IS NULL AND r."promotionalCreditGrantId" IS NULL
            AND c."shopId"=$2 AND (
              (c."counter"='LIFETIME_FREE_RECOVERY_CREDITS' AND r."purchasedCreditPurchaseId" IS NULL)
              OR (c."counter"='PURCHASED_RECOVERY_CREDITS' AND l."shopId"=$2 AND l."status"='ACTIVE')
            ))
          OR (r."counterId" IS NULL AND r."purchasedCreditPurchaseId" IS NULL
            AND r."billingPeriodEntitlementCounterId" IS NULL AND g."shopId"=$2
            AND sel."promotionalCreditGrantId"=g."id" AND campaign."status"='ACTIVE'
            AND campaign."startsAt"<=$3
            AND ((g."billingPeriodId" IS NULL AND campaign."expiresAt">$3)
              OR (promo_period."status"='OPEN' AND promo_period."periodEnd">$3
                AND sub."billingPeriodId"=promo_period."id"))
            AND ((campaign."scope"='SHOP' AND campaign."targetShopId"=$2)
              OR (campaign."scope"='PLAN' AND campaign."targetPlanId"=sub."planId")
              OR (campaign."scope"='GLOBAL' AND campaign."targetShopId" IS NULL AND campaign."targetPlanId" IS NULL)))
        ))
        OR ($5 AND r."counterId" IS NULL AND r."purchasedCreditPurchaseId" IS NULL
          AND r."promotionalCreditGrantId" IS NULL AND pc."shopId"=$2
          AND pc."counter"='INCLUDED_RECOVERY_CREDITS' AND p."shopId"=$2
          AND p."subscriptionId"=sub."id" AND sub."billingPeriodId"=p."id"
          AND p."status"='OPEN' AND p."periodStart"<=$3 AND p."periodEnd">$3
          AND r."sourceKey"='paid-included:'||p."id"||':'||$4)
      )`,
    candidates[0].id,
    input.shopId,
    now,
    logical,
    input.allowPaid,
  );
  return valid !== null;
}

/** Check the attempt suffix before the stored reservation and period are validated. */
export function matchesInitialCreditSourceKey(
  sourceKey: unknown,
  logicalSourceKey: string,
): boolean {
  return (
    sourceKey === logicalSourceKey ||
    (typeof sourceKey === "string" &&
      sourceKey.startsWith("paid-included:") &&
      sourceKey.endsWith(`:${logicalSourceKey}`))
  );
}

/** A scheduling hint only. The complete prepared-message/credit proof is
 * performed under owner locks before any reactivation. A stale invocation
 * cannot turn another worker's funding deferral into a terminal send. */
export async function hasDeferredOrExpiredInitialCredit(
  tx: SqlTransaction,
  input: {
    shopId: string;
    idempotencyKey: string;
    sourceKey: string;
    now: Date;
  },
): Promise<boolean> {
  const logical = createRecoveryIdempotencyKey(
    input.shopId,
    input.idempotencyKey,
  );
  if (!matchesInitialCreditSourceKey(input.sourceKey, logical)) return false;
  const row = await first<{ deferred: boolean }>(
    tx,
    `
    SELECT TRUE AS deferred FROM billing."UsageReservation" r
    WHERE r."shopId"=$1 AND r.quantity=1 AND r."releaseReason" IS NULL
      AND r."committedUsageEventId" IS NULL AND r."compensationUsageEventId" IS NULL
      AND r."compensationReason" IS NULL AND r."compensationDisposition" IS NULL AND r."compensatedAt" IS NULL
      AND (r."sourceKey"=$2 AND ((r.status='RELEASED' AND r."marketingDeferredAt" IS NOT NULL)
        OR (r.status='RESERVED' AND r."expiresAt"<=$3))
        OR (r."sourceKey"<>$2 AND r.status IN ('RESERVED','RELEASED')
          AND (r."sourceKey"=$4 OR (r."sourceKey" LIKE 'paid-included:%' AND right(r."sourceKey", length($4::text)+1)=':'||$4))
          AND EXISTS (SELECT 1 FROM billing."DeferredRecoveryFundingReplacement" e
            WHERE e."reservationId"=r.id AND e."shopId"=r."shopId" AND e."previousSourceKey"=$2)))`,
    input.shopId,
    input.sourceKey,
    input.now,
    logical,
  );
  return row?.deferred === true;
}
