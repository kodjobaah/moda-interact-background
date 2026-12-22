import {
  Prisma,
  ShopifyReportState,
  UsageMetric,
  UsageReservationStatus,
} from "@prisma/client";
import type { PrismaClient, UsageReservation } from "@prisma/client";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";

import prisma from "../lib/db.js";
import { resolveRecoveryUsageProvider } from "./recovery-billing/usage-event-provider.js";
import {
  DEFAULT_RECOVERY_RESERVATION_TRANSACTION_RETRIES,
  RecoveryReservationConcurrencyConflict,
  assertRecoveryReservationShop,
  recoveryReservationReplayKind,
  recoveryReservationTransitionDecision,
  validateRecoveryReservationQuantity,
  withRecoveryReservationRetry,
} from "./recovery-reservation/reservation-lifecycle.js";
import {
  EffectiveBillingPolicyResolver,
  effectiveBillingPolicyResolver,
} from "./effective-billing-policy.service.js";
import type { BillingPolicyClient } from "./effective-billing-policy.service.js";
import type { ReservationCounter } from "./purchased-recovery-reservation.service.js";

export type FreeRecoveryReservationInput = {
  shopId: string;
  sourceKey: string;
  quantity?: number;
};

export type ReservationOutcome =
  | {
      kind: "reserved";
      reservation: UsageReservation;
      counter: ReservationCounter;
    }
  | { kind: "committed"; reservation: UsageReservation }
  | { kind: "released"; reservation: UsageReservation }
  | { kind: "ambiguous"; reservation: UsageReservation }
  | {
      kind: "already-reserved";
      reservation: UsageReservation;
      counter: ReservationCounter;
    }
  | {
      kind: "already-committed";
      reservation: UsageReservation;
      counter: ReservationCounter;
    }
  | {
      kind: "already-released";
      reservation: UsageReservation;
      counter: ReservationCounter;
    }
  | {
      kind: "already-ambiguous";
      reservation: UsageReservation;
      counter: ReservationCounter;
    }
  | { kind: "allowance-exhausted"; remaining: number }
  | { kind: "daily-lifetime-cap-reached" }
  | { kind: "paused" };

export class FreeRecoveryReservationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FreeRecoveryReservationError";
  }
}

type ReservationTransaction = Prisma.TransactionClient;

async function reserveLifetimeCreditDay(
  transaction: ReservationTransaction,
  quantity: number,
): Promise<Date | null> {
  const rows = await transaction.$queryRaw<{ day: Date }[]>`
    WITH limits AS (
      SELECT COALESCE((
        SELECT "dailyLifetimeFreeRecoveryLimit" FROM billing."PlatformBillingPolicy"
        WHERE id = 'default'
      ), 2147483647) AS capacity
    )
    INSERT INTO billing."PlatformLifetimeCreditDay" AS daily ("day", "reservedQuantity")
    SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, ${quantity}::integer
    FROM limits WHERE ${quantity}::integer <= capacity
    ON CONFLICT ("day") DO UPDATE
      SET "reservedQuantity" = daily."reservedQuantity" + EXCLUDED."reservedQuantity"
      WHERE daily."reservedQuantity"::bigint + daily."committedQuantity" +
        EXCLUDED."reservedQuantity" <= (SELECT capacity FROM limits)
    RETURNING "day"
  `;
  return rows[0]?.day ?? null;
}

type ReservationDatabase = Pick<
  PrismaClient,
  "$transaction" | "usageReservation" | "shopEntitlementCounter" | "usageEvent"
>;

type PolicyResolverFactory = (
  client: BillingPolicyClient,
) => Pick<EffectiveBillingPolicyResolver, "resolve">;

export class FreeRecoveryReservationService {
  constructor(
    private readonly database: ReservationDatabase = prisma,
    private readonly createPolicyResolver: PolicyResolverFactory = (client) =>
      new EffectiveBillingPolicyResolver(client),
    private readonly maxRetries = DEFAULT_RECOVERY_RESERVATION_TRANSACTION_RETRIES,
  ) {}

  async reserve(
    input: FreeRecoveryReservationInput,
  ): Promise<ReservationOutcome> {
    const quantity = validateRecoveryReservationQuantity(
      input.quantity,
      (message) => new FreeRecoveryReservationError(message),
    );
    return this.withRetry(() =>
      this.database.$transaction(
        (transaction) =>
          this.reserveInTransaction(transaction, input, quantity, false),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  }

  async reservePostContract(
    input: FreeRecoveryReservationInput,
  ): Promise<ReservationOutcome> {
    const quantity = validateRecoveryReservationQuantity(
      input.quantity,
      (message) => new FreeRecoveryReservationError(message),
    );
    return this.withRetry(() =>
      this.database.$transaction(
        (transaction) =>
          this.reserveInTransaction(transaction, input, quantity, true),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  }

  /** Reuse the source owner inside a serialized retry funding transaction. */
  async reserveInExistingTransaction(
    transaction: Prisma.TransactionClient,
    input: FreeRecoveryReservationInput,
    postContract = false,
  ): Promise<ReservationOutcome> {
    const quantity = validateRecoveryReservationQuantity(
      input.quantity,
      (message) => new FreeRecoveryReservationError(message),
    );
    return this.reserveInTransaction(
      transaction,
      input,
      quantity,
      postContract,
    );
  }

  async commit(
    input: FreeRecoveryReservationInput,
  ): Promise<ReservationOutcome> {
    const quantity = validateRecoveryReservationQuantity(
      input.quantity,
      (message) => new FreeRecoveryReservationError(message),
    );
    return this.withRetry(() =>
      this.database.$transaction(
        (transaction) => this.commitInTransaction(transaction, input, quantity),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  }

  async commitInExistingTransaction(
    transaction: Prisma.TransactionClient,
    input: FreeRecoveryReservationInput,
  ): Promise<ReservationOutcome> {
    const quantity = validateRecoveryReservationQuantity(
      input.quantity,
      (message) => new FreeRecoveryReservationError(message),
    );
    return this.commitInTransaction(transaction, input, quantity);
  }

  async release(
    input: FreeRecoveryReservationInput,
  ): Promise<ReservationOutcome> {
    const quantity = validateRecoveryReservationQuantity(
      input.quantity,
      (message) => new FreeRecoveryReservationError(message),
    );
    return this.withRetry(() =>
      this.database.$transaction(
        (transaction) =>
          this.releaseInTransaction(transaction, input, quantity),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  }

  /** ARCH-028: release using the existing source owner's ledger within the locked
   * provider-failure compensation transaction (no nested transaction). */
  async releaseInExistingTransaction(
    transaction: Prisma.TransactionClient,
    input: FreeRecoveryReservationInput,
  ): Promise<ReservationOutcome> {
    const quantity = validateRecoveryReservationQuantity(
      input.quantity,
      (message) => new FreeRecoveryReservationError(message),
    );
    return this.releaseInTransaction(transaction, input, quantity);
  }

  async markAmbiguous(
    input: FreeRecoveryReservationInput,
  ): Promise<ReservationOutcome> {
    validateRecoveryReservationQuantity(
      input.quantity,
      (message) => new FreeRecoveryReservationError(message),
    );
    return this.withRetry(() =>
      this.database.$transaction(
        (transaction) => this.markAmbiguousInTransaction(transaction, input),
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  }

  private async reserveInTransaction(
    transaction: ReservationTransaction,
    input: FreeRecoveryReservationInput,
    quantity: number,
    postContract: boolean,
  ): Promise<ReservationOutcome> {
    const existing = await transaction.usageReservation.findUnique({
      where: { sourceKey: input.sourceKey },
    });
    if (existing) {
      assertRecoveryReservationShop(
        existing,
        input.shopId,
        (message) => new FreeRecoveryReservationError(message),
      );
      const counter = await this.readReservationCounter(transaction, existing);
      if (counter === "LIFETIME_FREE_RECOVERY_CREDITS") {
        const transition = recoveryReservationTransitionDecision({
          reservation: existing,
          transition: "reactivate",
          requestedQuantity: quantity,
          createError: (message) => new FreeRecoveryReservationError(message),
        });
        if (transition.kind === "replay")
          return replayOutcome(existing, counter);
        const lifetimeCounter =
          await transaction.shopEntitlementCounter.findUnique({
            where: { id: existing.counterId ?? "" },
          });
        if (!lifetimeCounter) {
          throw new FreeRecoveryReservationError(
            "Reservation counter does not exist",
          );
        }
        assertLifetimeCounter(
          lifetimeCounter.grantedQuantity,
          lifetimeCounter.committedQuantity,
          lifetimeCounter.reservedQuantity,
          input.shopId,
        );
        const remaining =
          lifetimeCounter.grantedQuantity -
          lifetimeCounter.committedQuantity -
          lifetimeCounter.reservedQuantity;
        if (remaining < quantity) return replayOutcome(existing, counter);
        const lifetimeCreditDay = await reserveLifetimeCreditDay(transaction, quantity);
        if (!lifetimeCreditDay) return { kind: "daily-lifetime-cap-reached" };
        const updatedCounter =
          await transaction.shopEntitlementCounter.updateMany({
            where: { id: lifetimeCounter.id, version: lifetimeCounter.version },
            data: {
              reservedQuantity: { increment: quantity },
              version: { increment: 1 },
            },
          });
        if (updatedCounter.count !== 1)
          throw new RecoveryReservationConcurrencyConflict();
        const reactivated = await transaction.usageReservation.update({
          where: { id: existing.id },
          data: { status: UsageReservationStatus.RESERVED, lifetimeCreditDay },
        });
        return { kind: "reserved", reservation: reactivated, counter };
      }
      return replayOutcome(existing, counter);
    }

    if (!postContract) {
      const policy = await this.createPolicyResolver(transaction).resolve(
        input.shopId,
      );
      if (policy.newRecoveriesPaused) return { kind: "paused" };
    }

    const counter = await transaction.shopEntitlementCounter.findUnique({
      where: {
        shopId_counter: {
          shopId: input.shopId,
          counter: "LIFETIME_FREE_RECOVERY_CREDITS",
        },
      },
    });
    if (!counter)
      throw new FreeRecoveryReservationError(
        "Lifetime Free recovery counter does not exist",
      );
    assertLifetimeCounter(
      counter.grantedQuantity,
      counter.committedQuantity,
      counter.reservedQuantity,
      input.shopId,
    );

    const remaining =
      counter.grantedQuantity -
      counter.committedQuantity -
      counter.reservedQuantity;
    if (remaining < quantity) {
      return { kind: "allowance-exhausted", remaining };
    }
    const lifetimeCreditDay = await reserveLifetimeCreditDay(transaction, quantity);
    if (!lifetimeCreditDay) return { kind: "daily-lifetime-cap-reached" };

    const updated = await transaction.shopEntitlementCounter.updateMany({
      where: { id: counter.id, version: counter.version },
      data: {
        reservedQuantity: { increment: quantity },
        version: { increment: 1 },
      },
    });
    if (updated.count !== 1) throw new RecoveryReservationConcurrencyConflict();

    const reservation = await transaction.usageReservation.create({
      data: {
        shopId: input.shopId,
        counterId: counter.id,
        sourceKey: input.sourceKey,
        quantity,
        lifetimeCreditDay,
      },
    });
    return {
      kind: "reserved",
      reservation,
      counter: "LIFETIME_FREE_RECOVERY_CREDITS",
    };
  }

  private async commitInTransaction(
    transaction: ReservationTransaction,
    input: FreeRecoveryReservationInput,
    quantity: number,
  ): Promise<ReservationOutcome> {
    const reservation = await this.requireReservation(transaction, input);
    const transition = recoveryReservationTransitionDecision({
      reservation,
      transition: "commit",
      requestedQuantity: quantity,
      createError: (message) => new FreeRecoveryReservationError(message),
    });
    if (transition.kind === "replay") {
      return replayOutcome(reservation, "LIFETIME_FREE_RECOVERY_CREDITS");
    }
    const counterId = reservation.counterId;
    if (!counterId)
      throw new FreeRecoveryReservationError(
        "Reservation counter does not exist",
      );

    const updatedCounter = await transaction.shopEntitlementCounter.updateMany({
      where: {
        id: counterId,
        version: await this.readCounterVersion(transaction, counterId),
        reservedQuantity: { gte: quantity },
      },
      data: {
        reservedQuantity: { decrement: quantity },
        committedQuantity: { increment: quantity },
        version: { increment: 1 },
      },
    });
    if (updatedCounter.count !== 1)
      throw new RecoveryReservationConcurrencyConflict();

    const provider = await resolveRecoveryUsageProvider(
      transaction,
      input.shopId,
    );
    const usageEvent = await transaction.usageEvent.create({
      data: {
        shopId: input.shopId,
        metric: UsageMetric.RECOVERY_CONVERSATION,
        quantity,
        idempotencyKey: createRecoveryIdempotencyKey(
          input.shopId,
          input.sourceKey,
        ),
        sourceType: "FREE_RECOVERY_RESERVATION",
        sourceId: reservation.id,
        provider,
        shopifyReportState: ShopifyReportState.NOT_APPLICABLE,
      },
    });
    const committed = await transaction.usageReservation.update({
      where: { id: reservation.id },
      data: {
        status: UsageReservationStatus.COMMITTED,
        committedUsageEventId: usageEvent.id,
      },
    });
    return { kind: "committed", reservation: committed };
  }

  private async releaseInTransaction(
    transaction: ReservationTransaction,
    input: FreeRecoveryReservationInput,
    quantity: number,
  ): Promise<ReservationOutcome> {
    const reservation = await this.requireReservation(transaction, input);
    const transition = recoveryReservationTransitionDecision({
      reservation,
      transition: "release",
      requestedQuantity: quantity,
      createError: (message) => new FreeRecoveryReservationError(message),
    });
    if (transition.kind === "replay") {
      return replayOutcome(reservation, "LIFETIME_FREE_RECOVERY_CREDITS");
    }
    const counterId = reservation.counterId;
    if (!counterId)
      throw new FreeRecoveryReservationError(
        "Reservation counter does not exist",
      );

    const updatedCounter = await transaction.shopEntitlementCounter.updateMany({
      where: {
        id: counterId,
        version: await this.readCounterVersion(transaction, counterId),
        reservedQuantity: { gte: quantity },
      },
      data: {
        reservedQuantity: { decrement: quantity },
        version: { increment: 1 },
      },
    });
    if (updatedCounter.count !== 1)
      throw new RecoveryReservationConcurrencyConflict();

    const released = await transaction.usageReservation.update({
      where: { id: reservation.id },
      data: { status: UsageReservationStatus.RELEASED },
    });
    return { kind: "released", reservation: released };
  }

  private async markAmbiguousInTransaction(
    transaction: ReservationTransaction,
    input: FreeRecoveryReservationInput,
  ): Promise<ReservationOutcome> {
    const reservation = await this.requireReservation(transaction, input);
    const transition = recoveryReservationTransitionDecision({
      reservation,
      transition: "ambiguous",
      createError: (message) => new FreeRecoveryReservationError(message),
    });
    if (transition.kind === "replay") {
      return replayOutcome(reservation, "LIFETIME_FREE_RECOVERY_CREDITS");
    }
    const ambiguous = await transaction.usageReservation.update({
      where: { id: reservation.id },
      data: { status: UsageReservationStatus.AMBIGUOUS },
    });
    return { kind: "ambiguous", reservation: ambiguous };
  }

  private async requireReservation(
    transaction: ReservationTransaction,
    input: FreeRecoveryReservationInput,
  ): Promise<UsageReservation> {
    const reservation = await transaction.usageReservation.findUnique({
      where: { sourceKey: input.sourceKey },
    });
    if (!reservation)
      throw new FreeRecoveryReservationError("Reservation does not exist");
    assertRecoveryReservationShop(
      reservation,
      input.shopId,
      (message) => new FreeRecoveryReservationError(message),
    );
    if (
      !reservation.counterId ||
      reservation.purchasedCreditPurchaseId ||
      reservation.billingPeriodEntitlementCounterId ||
      reservation.promotionalCreditGrantId
    ) {
      throw new FreeRecoveryReservationError(
        "Reservation funding owner has changed",
      );
    }
    return reservation;
  }

  private async readCounterVersion(
    transaction: ReservationTransaction,
    counterId: string,
  ): Promise<number> {
    const counter = await transaction.shopEntitlementCounter.findUnique({
      where: { id: counterId },
      select: { version: true },
    });
    if (!counter)
      throw new FreeRecoveryReservationError(
        "Reservation counter does not exist",
      );
    return counter.version;
  }

  private async readReservationCounter(
    transaction: ReservationTransaction,
    reservation: UsageReservation,
  ): Promise<ReservationCounter> {
    if (!reservation.counterId) {
      throw new FreeRecoveryReservationError(
        "Reservation counter does not exist",
      );
    }
    const counter = await transaction.shopEntitlementCounter.findUnique({
      where: { id: reservation.counterId },
      select: { counter: true },
    });
    if (
      counter?.counter !== "PURCHASED_RECOVERY_CREDITS" &&
      counter?.counter !== "LIFETIME_FREE_RECOVERY_CREDITS"
    ) {
      throw new FreeRecoveryReservationError(
        "Reservation counter is not a recovery capacity counter",
      );
    }
    return counter.counter;
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    return withRecoveryReservationRetry({
      operation,
      maxRetries: this.maxRetries,
      operationName: "free-recovery-reservation",
      createRetryLimitError: (message) =>
        new FreeRecoveryReservationError(message),
    });
  }
}

function assertLifetimeCounter(
  grantedQuantity: number,
  committedQuantity: number,
  reservedQuantity: number,
  shopId: string,
): void {
  if (
    !Number.isSafeInteger(grantedQuantity) ||
    !Number.isSafeInteger(committedQuantity) ||
    !Number.isSafeInteger(reservedQuantity) ||
    grantedQuantity < 0 ||
    committedQuantity < 0 ||
    reservedQuantity < 0 ||
    committedQuantity + reservedQuantity > grantedQuantity
  ) {
    throw new FreeRecoveryReservationError(
      `Invalid lifetime Free recovery counter for shop ${shopId}`,
    );
  }
}

function replayOutcome(
  reservation: UsageReservation,
  counter: ReservationCounter,
): ReservationOutcome {
  return {
    kind: recoveryReservationReplayKind(reservation.status),
    reservation,
    counter,
  };
}

export const freeRecoveryReservationService =
  new FreeRecoveryReservationService(prisma, (client) =>
    client === prisma
      ? effectiveBillingPolicyResolver
      : new EffectiveBillingPolicyResolver(client),
  );
