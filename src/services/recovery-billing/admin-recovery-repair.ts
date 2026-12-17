import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../../lib/db.js";
import type { WooInitialDispatchQueue } from "../woocommerce-recovery/woo-initial-dispatch.queue.js";
import { RecoveryCompensationLineageError } from "../recovery-delivery-compensation/types.js";
import { repairAmbiguousPreparedInitialFunding } from "./deferred-initial-funding.js";

type Repair = {
  recoveryId: string;
  shopId: string;
  attemptId: string;
  outboundMessageId: string;
  reservationId: string;
  platformAdminId: string;
  state: "REQUESTED" | "AWAITING_APPROVAL" | "REPAIRED" | "QUEUED";
  queuedAt: Date | null;
};
type Outcome =
  | "AWAITING_APPROVAL"
  | "REPAIRED"
  | "QUEUED"
  | "DELIVERED"
  | "NOT_SENT"
  | "HELD";

const notices: Partial<Record<Outcome, string>> = {
  AWAITING_APPROVAL:
    "This checkout recovery is ready for your review. Choose Send recovery under Awaiting approval to approve the first message.",
  QUEUED:
    "Moda Interact reconciled the recovery credit and queued the original checkout message for another attempt.",
  DELIVERED:
    "WhatsApp confirmed delivery of the retried checkout recovery message.",
  NOT_SENT: "The retried checkout recovery did not result in delivery.",
  HELD: "The checkout recovery repair needs further review.",
};

async function recordOutcome(
  tx: Prisma.TransactionClient,
  repair: Repair,
  state: Outcome,
) {
  const now = new Date();
  const changed = await tx.$executeRaw`
    UPDATE billing."AdminRecoveryRepair" SET state = ${state},
      "repairedAt" = CASE WHEN ${state} = 'REPAIRED' THEN ${now} ELSE "repairedAt" END,
      "queuedAt" = CASE WHEN ${state} = 'QUEUED' THEN ${now} ELSE "queuedAt" END,
      "finishedAt" = CASE WHEN ${state} IN ('DELIVERED','NOT_SENT','HELD') THEN ${now} ELSE "finishedAt" END
    WHERE "recoveryId" = ${repair.recoveryId} AND state = ${repair.state}
  `;
  if (!changed) return;

  const reservation = await tx.usageReservation.findUnique({
    where: { id: repair.reservationId },
    select: { status: true, sourceKey: true },
  });
  await tx.$executeRaw`
    INSERT INTO billing."BillingAuditEvent"
      (id, action, "shopId", "platformAdminId", "relatedEntityType", "relatedEntityId", "beforeValue", "afterValue")
    VALUES (${randomUUID()}, 'RECOVERY_REPAIR_OUTCOME', ${repair.shopId}, ${repair.platformAdminId},
      'CheckoutRecovery', ${repair.recoveryId},
      ${JSON.stringify({ state: repair.state })}::jsonb,
      ${JSON.stringify({ state, reservationId: repair.reservationId, reservation, attemptId: repair.attemptId, outboundMessageId: repair.outboundMessageId })}::jsonb)
  `;

  const body = notices[state];
  if (!body) return;
  const thread = await tx.merchantSupportThread.upsert({
    where: { shopId: repair.shopId },
    create: { shopId: repair.shopId },
    update: {},
    select: { id: true },
  });
  await tx.merchantSupportMessage.createMany({
    skipDuplicates: true,
    data: [
      {
        threadId: thread.id,
        kind: "SYSTEM",
        state: "AVAILABLE",
        originalBody: body,
        sourceLanguageTag: "en-GB",
        systemCode: "RECOVERY_ADMIN_REPAIR_" + state,
        systemVersion: "1",
        sourceKey: `recovery-admin-repair:${repair.recoveryId}:${state}`,
        checkoutRecoveryId: repair.recoveryId,
        availableAt: now,
      },
    ],
  });
  await tx.merchantSupportThread.updateMany({
    where: {
      id: thread.id,
      OR: [{ lastMessageAt: null }, { lastMessageAt: { lt: now } }],
    },
    data: { lastMessageAt: now },
  });
}

async function repairReservation(repair: Repair) {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const current = await tx.$queryRaw<{ recoveryId: string }[]>`
        SELECT "recoveryId" FROM billing."AdminRecoveryRepair"
        WHERE "recoveryId" = ${repair.recoveryId} AND state = ${repair.state}
        FOR UPDATE SKIP LOCKED
      `;
        if (!current.length) return false;
        const [admin, shop] = await Promise.all([
          tx.platformAdmin.findUnique({
            where: { id: repair.platformAdminId },
            select: { active: true, role: true },
          }),
          tx.shop.findUnique({
            where: { id: repair.shopId },
            select: { status: true, platform: true },
          }),
        ]);
        if (
          !admin?.active ||
          admin.role !== "SUPER_ADMIN" ||
          shop?.platform !== "WOOCOMMERCE" ||
          shop.status !== "ACTIVE"
        ) {
          await recordOutcome(tx, repair, "HELD");
          return false;
        }
        const result = await repairAmbiguousPreparedInitialFunding(
          tx,
          {
            shopId: repair.shopId,
            recoveryId: repair.recoveryId,
            outreachAttemptId: repair.attemptId,
            outboundMessageId: repair.outboundMessageId,
          },
          repair.reservationId,
          new Date(),
        );
        if (result === "awaiting-approval") {
          if (repair.state === "REQUESTED")
            await recordOutcome(tx, repair, "AWAITING_APPROVAL");
          return false;
        }
        await recordOutcome(tx, repair, "REPAIRED");
        return true;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  } catch (error) {
    if (!(error instanceof RecoveryCompensationLineageError)) throw error;
    await prisma.$transaction((tx) => recordOutcome(tx, repair, "HELD"));
    return false;
  }
}

async function checkDelivery(
  repair: Repair,
  queue: Pick<WooInitialDispatchQueue, "state">,
): Promise<Outcome | null> {
  const message = await prisma.conversationMessage.findUnique({
    where: { id: repair.outboundMessageId },
    select: {
      status: true,
      deliveredAt: true,
      readAt: true,
      providerDispatchAdmittedAt: true,
      providerMessageId: true,
      conversation: {
        select: { checkoutRecovery: { select: { status: true } } },
      },
    },
  });
  if (message?.deliveredAt || message?.readAt) return "DELIVERED";
  if (message?.status === "FAILED") return "NOT_SENT";
  if (message?.providerDispatchAdmittedAt || message?.providerMessageId)
    return null;
  if (
    ["COMPLETED", "CANCELLED", "EXPIRED"].includes(
      message?.conversation.checkoutRecovery?.status ?? "",
    )
  )
    return "NOT_SENT";
  const state = await queue.state(repair.recoveryId, repair.attemptId);
  if (state === "failed") return "HELD";
  if (
    !state &&
    repair.queuedAt &&
    repair.queuedAt.getTime() < Date.now() - 300_000
  )
    return "HELD";
  return null;
}

export async function processAdminRecoveryRepairs(
  queue: Pick<WooInitialDispatchQueue, "initial" | "state">,
  onError: (error: unknown, recoveryId: string) => void,
) {
  const repairs = await prisma.$queryRaw<Repair[]>`
    SELECT a."recoveryId", a."shopId", a."attemptId", a."outboundMessageId",
           a."reservationId", a."platformAdminId", a.state, a."queuedAt"
    FROM billing."AdminRecoveryRepair" a
    JOIN commerce."CheckoutRecovery" r ON r.id = a."recoveryId"
    WHERE a.state IN ('REQUESTED', 'REPAIRED', 'QUEUED')
       OR (a.state = 'AWAITING_APPROVAL'
           AND (r."manualApprovalGrantedAt" IS NOT NULL OR r.status <> 'DETECTED'
             OR r."completedAt" IS NOT NULL OR r."expiredAt" IS NOT NULL))
    ORDER BY a."checkedAt" NULLS FIRST, a."requestedAt", a."recoveryId"
    LIMIT 25
  `;
  for (const repair of repairs) {
    try {
      await prisma.$executeRaw`
        UPDATE billing."AdminRecoveryRepair" SET "checkedAt" = CURRENT_TIMESTAMP
        WHERE "recoveryId" = ${repair.recoveryId} AND state = ${repair.state}
      `;
      if (repair.state !== "QUEUED") {
        if (repair.state !== "REPAIRED" && !(await repairReservation(repair)))
          continue;
        await queue.initial(repair.recoveryId, repair.attemptId);
        await prisma.$transaction((tx) =>
          recordOutcome(tx, { ...repair, state: "REPAIRED" }, "QUEUED"),
        );
      } else {
        const outcome = await checkDelivery(repair, queue);
        if (outcome)
          await prisma.$transaction((tx) => recordOutcome(tx, repair, outcome));
      }
    } catch (error) {
      onError(error, repair.recoveryId);
    }
  }
}
