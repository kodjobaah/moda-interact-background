import { originalPurchasedLotUsable } from "../../domain/deferred-funding-replacement.js";
import { replaceDeferredFunding } from "./replace-deferred-funding.js";
import { requireInitialRetryFundingReady } from "../recovery-delivery-retry/funding.js";
import { readRecipientRetryWindow } from "../recovery-delivery-retry/recipient-window.js";
import type { Prisma } from "@prisma/client";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import {
  isInitialOutreachIdentity,
  initialOutreachRecoveryStateAllowed,
} from "../../domain/recovery-outreach-identity.js";
import {
  isUnusedInitialFunding,
  isUnsubmittedInitialMessage,
} from "../../domain/deferred-initial-funding.js";
import { lockRecoveryContext } from "../recovery-conversation/recovery-conversation.sql.js";
import { findExactRecoveryReservationSource } from "../recovery-delivery-compensation/lineage.js";
import { releaseReservedSource } from "../recovery-delivery-compensation/reserved.js";
import {
  requireLineage,
  type RecoverySource,
} from "../recovery-delivery-compensation/types.js";
import { freeRecoveryReservationService } from "../free-recovery-reservation.service.js";
import { purchasedRecoveryReservationService } from "../purchased-recovery-reservation.service.js";
import { paidIncludedRecoveryReservationService } from "../paid-included-recovery-reservation.service.js";
import { promotionalRecoveryReservationService } from "../promotional-recovery-reservation.service.js";
import { EffectiveBillingPolicyResolver } from "../effective-billing-policy.service.js";
import { PostContractRecoveryPolicyResolver } from "../post-contract-recovery-policy.service.js";
import { admitRecoveryCapacityWithPolicy } from "./capacity-policy.js";
import {
  readInitialAttempt,
  readInitialMessage,
  validateInitialMessageIdentity,
} from "./initial-outreach-credit-evidence.js";
import { readReservedRecoveryFunding } from "./reserved-recovery-funding.js";
import type {
  ExistingInitialOutreachCreditInput,
  RecoveryBillingAdmissionResult,
  RecoveryPolicy,
} from "./recovery-billing.types.js";

export type PreparedFundingScope = Omit<
  ExistingInitialOutreachCreditInput,
  "outboundMessageId"
> & { outboundMessageId: string };
import { admitInitialOutreach } from "../initial-outreach-gate.service.js";

type Tx = Prisma.TransactionClient;
const blocked = (
  reason: Extract<
    RecoveryBillingAdmissionResult,
    { kind: "blocked" }
  >["reason"] = "reservation-in-flight",
): RecoveryBillingAdmissionResult => ({ kind: "blocked", reason });

/** A common proof for release and reacquisition. The Shop and Conversation
 * locks serialize against both provider fences. Lock the recovery, attempt,
 * and exact prepared message before inspecting any mutable funding state. */
export async function lockPreparedInitialFunding(
  tx: Tx,
  scope: PreparedFundingScope,
  adminAmbiguousReservationId?: string,
) {
  const pointer = await tx.conversation.findUnique({
    where: { checkoutRecoveryId: scope.recoveryId },
    select: { id: true },
  });
  requireLineage(pointer, "deferred funding conversation missing");
  const owner = await lockRecoveryContext(tx, pointer.id, {
    shopId: scope.shopId,
    recoveryId: scope.recoveryId,
    contention: "nowait",
  });
  requireLineage(owner, "deferred funding owner mismatch");
  await tx.$queryRaw`SELECT id FROM commerce."CheckoutRecovery" WHERE id=${scope.recoveryId} FOR UPDATE NOWAIT`;
  await tx.$queryRaw`SELECT id FROM commerce."RecoveryOutreachAttempt" WHERE id=${scope.outreachAttemptId} FOR UPDATE NOWAIT`;
  await tx.$queryRaw`SELECT id FROM whatsapp."ConversationMessage" WHERE id=${scope.outboundMessageId} FOR UPDATE NOWAIT`;
  const attempt = await readInitialAttempt(tx, scope);
  const current = await tx.recoveryOutreachAttempt.findUniqueOrThrow({
    where: { id: attempt.id },
    select: {
      recipient: true,
      initiatedBy: true,
      closedAt: true,
      followUpDueAt: true,
      customerRespondedAt: true,
      deliveryRetryIntent: { select: { id: true } },
    },
  });
  requireLineage(
    isInitialOutreachIdentity(attempt) &&
      ["PENDING", "CAPACITY_BLOCKED"].includes(attempt.status) &&
      !attempt.outboundMessageId &&
      !attempt.sentAt &&
      !attempt.failureCode &&
      current.initiatedBy !== "HUMAN" &&
      !current.closedAt &&
      !current.followUpDueAt &&
      !current.customerRespondedAt &&
      !current.deliveryRetryIntent,
    "deferred funding attempt is not a clean initial claim",
  );
  const message = await tx.conversationMessage.findUnique({
    where: { id: scope.outboundMessageId },
    include: { _count: { select: { deliveryParts: true } } },
  });
  requireLineage(
    message &&
      message.conversationId === owner.id &&
      isUnsubmittedInitialMessage({
        ...message,
        deliveryPartCount: message._count.deliveryParts,
      }),
    "deferred funding provider outcome uncertain",
  );
  const evidence = await readInitialMessage(tx, message.id);
  requireLineage(evidence, "deferred funding message evidence missing");
  await validateInitialMessageIdentity(tx, scope, attempt, evidence, true);
  const source = await findExactRecoveryReservationSource(
    tx,
    scope.shopId,
    attempt.id,
  );
  requireLineage(
    source &&
      (adminAmbiguousReservationId
        ? source.reservation.id === adminAmbiguousReservationId &&
          source.reservation.status === "AMBIGUOUS" &&
          !source.reservation.marketingDeferredAt &&
          isUnusedInitialFunding({ ...source.reservation, status: "RESERVED" })
        : isUnusedInitialFunding(source.reservation)),
    "deferred funding source not unused",
  );
  requireLineage(
    !(await tx.conversationAllowanceBlock.count({
      where: { creditReservationId: source.reservation.id },
    })) &&
      !(await tx.recoveryOutreachRetryIntent.count({
        where: { fundingReservationId: source.reservation.id },
      })),
    "deferred funding source already attributed",
  );
  return { owner, attempt, recipient: current.recipient, source };
}

/** Use only for a confirmed recipient cooldown, inside the already locked
 * final-permit transaction, or an expired, proven-unused reservation. */
export async function releasePreparedInitialFunding(
  tx: Tx,
  scope: PreparedFundingScope,
  expectedSourceKey: string,
  now: Date,
): Promise<string> {
  const { source } = await lockPreparedInitialFunding(tx, scope);
  requireLineage(
    source.reservation.sourceKey === expectedSourceKey,
    "deferred funding source key changed",
  );
  return releaseUnusedDeferredFunding(tx, source, now);
}

/** Caller has locked the exact claim and proven non-dispatch. */
export async function releaseUnusedDeferredFunding(
  tx: Tx,
  source: RecoverySource,
  now: Date,
): Promise<string> {
  requireLineage(
    isUnusedInitialFunding(source.reservation),
    "deferred source contains financial evidence",
  );
  const r = source.reservation;
  if (r.status === "RELEASED") {
    requireLineage(
      r.marketingDeferredAt,
      "released funding lacks deferral evidence",
    );
    return r.id;
  }
  requireLineage(
    !r.marketingDeferredAt,
    "reserved funding carries deferred marker",
  );
  await releaseReservedSource(tx, source);
  const changed = await tx.usageReservation.updateMany({
    where: { id: r.id, status: "RELEASED", marketingDeferredAt: null },
    data: { marketingDeferredAt: now },
  });
  requireLineage(
    changed.count === 1,
    "deferred funding release marker changed",
  );
  return r.id;
}

/** Admin-only callers must verify their persisted command before invoking this.
 * AMBIGUOUS still holds capacity. Restore its state under the provider fence
 * before using the ordinary pre-provider funding and accounting path. */
export async function repairAmbiguousPreparedInitialFunding(
  tx: Tx,
  scope: PreparedFundingScope,
  reservationId: string,
  now: Date,
): Promise<"repaired" | "awaiting-approval"> {
  const { attempt, source } = await lockPreparedInitialFunding(
    tx,
    scope,
    reservationId,
  );
  requireLineage(
    attempt.sequence === 1,
    "repair requires the original outreach",
  );
  const gate = await admitInitialOutreach(scope, tx);
  if (gate === "awaiting-approval") return gate;
  requireLineage(gate === "admitted", "repair initial outreach is no longer eligible");
  const restored = await tx.usageReservation.updateMany({
    where: {
      id: source.reservation.id,
      shopId: scope.shopId,
      status: "AMBIGUOUS",
    },
    data: { status: "RESERVED" },
  });
  requireLineage(restored.count === 1, "repair reservation changed");
  const result = await reactivatePreparedInitialFunding(tx, scope, now);
  requireLineage(
    result.kind === "admitted",
    "repair funding no longer eligible",
  );
  return "repaired";
}

/** Reactivate the exact historical source only. No new canonical reservation
 * may be created if its original billing period/campaign is no longer current.
 * The caller has revalidated current recovery and retry eligibility. */
export async function reactivatePreparedInitialFunding(
  tx: Tx,
  scope: PreparedFundingScope,
  now: Date,
): Promise<RecoveryBillingAdmissionResult> {
  const { owner, attempt, recipient, source } =
    await lockPreparedInitialFunding(tx, scope);
  if (
    owner.mode !== "AI" ||
    owner.inboundVersion !== 0 ||
    owner.lastInboundAt ||
    !initialOutreachRecoveryStateAllowed(attempt.id, owner.recoveryStatus)
  )
    return blocked();
  const recovery = await tx.checkoutRecovery.findUniqueOrThrow({
    where: { id: scope.recoveryId },
    select: {
      completedAt: true,
      expiredAt: true,
      generation: true,
      checkoutToken: true,
    },
  });
  if (
    recovery.completedAt ||
    recovery.expiredAt ||
    (await tx.checkoutRecovery.findFirst({
      where: {
        shopId: scope.shopId,
        checkoutToken: recovery.checkoutToken,
        generation: { gt: recovery.generation },
      },
      select: { id: true },
    }))
  )
    return blocked();
  if (attempt.sequence >= 3)
    await requireInitialRetryFundingReady(tx, {
      ...scope,
      attemptId: attempt.id,
      conversationId: owner.id,
      now,
    });
  const window = await readRecipientRetryWindow(tx, {
    intentId: attempt.sequence >= 3 ? attempt.id.slice("retry_".length) : null,
    recipient,
    now,
  });
  if (window.kind === "held") return blocked();
  return reactivateExactDeferredFunding(
    tx,
    scope,
    source,
    now,
    attempt.sequence >= 3,
  );
}

/** Shared accounting owner for a previously proven, locked pre-provider claim.
 * The caller must separately prove eligibility, exact message/allowance and
 * provider non-dispatch. Rebind only after the original source is unavailable;
 * the original reservation ID stays canonical. */
export async function reactivateExactDeferredFunding(
  tx: Tx,
  scope: ExistingInitialOutreachCreditInput,
  source: RecoverySource,
  now: Date,
  retry: boolean,
): Promise<RecoveryBillingAdmissionResult> {
  const reservation = source.reservation;
  requireLineage(
    reservation.shopId === scope.shopId && isUnusedInitialFunding(reservation),
    "deferred source contains financial evidence",
  );
  if (
    reservation.status === "RESERVED" &&
    (!reservation.expiresAt || reservation.expiresAt > now)
  ) {
    const result = await readReservedRecoveryFunding(
      tx,
      scope,
      retry,
      now,
      () => {},
    );
    return result.kind === "admitted"
      ? { kind: "admitted", admission: result.admission }
      : blocked();
  }
  const deferredAt = reservation.marketingDeferredAt ?? now;
  await releaseUnusedDeferredFunding(tx, source, now);
  const logicalKey = createRecoveryIdempotencyKey(
    scope.shopId,
    `recovery-outreach:${scope.outreachAttemptId}`,
  );
  const resume = async (
    policy: RecoveryPolicy,
  ): Promise<RecoveryBillingAdmissionResult> => {
    const replace = () =>
      replaceDeferredFunding(
        tx,
        scope,
        reservation.id,
        logicalKey,
        policy,
        now,
        retry,
      );
    // Prefer the original exact owner. Never let the purchased owner silently
    // swap lots: any such change must use the audited replacement path.
    if (
      source.kind === "paid" &&
      (!("planKind" in policy) ||
        policy.planKind !== "PAID_METERED" ||
        policy.subscriptionStatus === "FROZEN" ||
        policy.billingPeriod?.phase !== "ACTIVE" ||
        policy.billingPeriod.status !== "OPEN" ||
        policy.platform === "WOOCOMMERCE" ||
        reservation.sourceKey !==
          `paid-included:${policy.billingPeriod.id}:${logicalKey}`)
    )
      return replace();
    const planId = "planId" in policy ? policy.planId : null;
    if (source.kind === "promotional" && !planId) return replace();
    if (source.kind === "purchased") {
      const lot = await tx.recoveryCreditPurchase.findUnique({
        where: { id: reservation.purchasedCreditPurchaseId! },
        select: { status: true, currentAmount: true, reservedAmount: true },
      });
      if (!originalPurchasedLotUsable(lot, reservation.quantity))
        return replace();
    }
    const cleared = await tx.usageReservation.updateMany({
      where: {
        id: reservation.id,
        status: "RELEASED",
        marketingDeferredAt: { not: null },
      },
      data: { marketingDeferredAt: null, expiresAt: null },
    });
    requireLineage(
      cleared.count === 1,
      "deferred funding changed before reactivation",
    );
    const input = { shopId: scope.shopId, sourceKey: reservation.sourceKey };
    const outcome =
      source.kind === "free"
        ? await freeRecoveryReservationService.reserveInExistingTransaction(
            tx,
            input,
            !("planKind" in policy),
          )
        : source.kind === "purchased"
          ? await purchasedRecoveryReservationService.reserveInExistingTransaction(
              tx,
              input,
            )
          : source.kind === "paid"
            ? await paidIncludedRecoveryReservationService.reserveInExistingTransaction(
                tx,
                { ...input, sourceKey: logicalKey },
              )
            : await promotionalRecoveryReservationService.reserveInExistingTransaction(
                tx,
                { ...input, planId: planId! },
              );
    if (outcome.kind !== "reserved" && outcome.kind !== "already-reserved") {
      // Restore the marker in this same transaction. The old reservation is
      // still released; no newly reserved capacity may be left untracked.
      await tx.usageReservation.update({
        where: { id: reservation.id },
        data: {
          marketingDeferredAt: deferredAt,
          expiresAt: reservation.expiresAt,
        },
      });
      return replace();
    }
    requireLineage(
      outcome.reservation.id === reservation.id &&
        outcome.reservation.sourceKey === reservation.sourceKey &&
        outcome.reservation.counterId === reservation.counterId &&
        outcome.reservation.billingPeriodEntitlementCounterId ===
          reservation.billingPeriodEntitlementCounterId &&
        outcome.reservation.purchasedCreditPurchaseId ===
          reservation.purchasedCreditPurchaseId &&
        outcome.reservation.promotionalCreditGrantId ===
          reservation.promotionalCreditGrantId,
      "deferred funding reactivated another source",
    );
    const checked = await readReservedRecoveryFunding(
      tx,
      scope,
      retry,
      now,
      () => {},
    );
    requireLineage(
      checked.kind === "admitted" && checked.reservationId === reservation.id,
      "deferred funding reactivation not proven",
    );
    return { kind: "admitted", admission: checked.admission };
  };
  const outcome = await admitRecoveryCapacityWithPolicy(scope, logicalKey, {
    policyResolver: new EffectiveBillingPolicyResolver(tx),
    postContractPolicyResolver: new PostContractRecoveryPolicyResolver(tx),
    capacityAdmission: {
      admit: (input) => resume(input.policy),
      admitPostContract: (input) => resume(input.policy),
    },
    retry,
  });
  return outcome.result;
}
