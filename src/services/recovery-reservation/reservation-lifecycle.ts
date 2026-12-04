import { UsageReservationStatus } from "@prisma/client";
import type { UsageReservation } from "@prisma/client";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { initialOutreachDiagnostic } from "../recovery-delivery-retry/error-diagnostic.js";
import {
  isReplayableRecoveryTransactionError,
  recoveryTransactionBackoffMs,
  transactionFailureDetails,
  waitForRecoveryTransactionReplay,
} from "../recovery-delivery-retry/transaction-resilience.js";

export {
  RecoveryReservationConcurrencyConflict,
  isRecoveryReservationUniqueConflict,
  isRecoveryReservationRetryableConflict,
} from "./transaction-conflicts.js";

export const DEFAULT_RECOVERY_RESERVATION_TRANSACTION_RETRIES = 3;

export type RecoveryReservationReplayKind =
  | "already-reserved"
  | "already-committed"
  | "already-released"
  | "already-ambiguous";

type ReservationErrorFactory = (message: string) => Error;

export function validateRecoveryReservationQuantity(
  quantity: number | undefined,
  createError: ReservationErrorFactory,
): number {
  const value = quantity ?? 1;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw createError("Reservation quantity must be a positive safe integer");
  }
  return value;
}

export function assertRecoveryReservationShop(
  reservation: Pick<UsageReservation, "shopId">,
  shopId: string,
  createError: ReservationErrorFactory,
): void {
  if (reservation.shopId !== shopId) {
    throw createError("Reservation belongs to another shop");
  }
}

export function recoveryReservationReplayKind(
  status: UsageReservationStatus,
): RecoveryReservationReplayKind {
  switch (status) {
    case UsageReservationStatus.RESERVED:
      return "already-reserved";
    case UsageReservationStatus.COMMITTED:
      return "already-committed";
    case UsageReservationStatus.RELEASED:
      return "already-released";
    case UsageReservationStatus.AMBIGUOUS:
      return "already-ambiguous";
  }
}

export type RecoveryReservationTransition =
  "reactivate" | "commit" | "release" | "ambiguous";

export type RecoveryReservationTransitionDecision =
  | { kind: "apply" }
  | { kind: "replay"; replayKind: RecoveryReservationReplayKind };

type RecoveryReservationTransitionInput =
  | {
      reservation: Pick<UsageReservation, "status" | "quantity">;
      transition: "reactivate" | "commit" | "release";
      requestedQuantity: number;
      createError: ReservationErrorFactory;
    }
  | {
      reservation: Pick<UsageReservation, "status" | "quantity">;
      transition: "ambiguous";
      createError: ReservationErrorFactory;
    };

export function recoveryReservationTransitionDecision(
  input: RecoveryReservationTransitionInput,
): RecoveryReservationTransitionDecision {
  const { reservation, transition, createError } = input;

  if (
    transition === "release" &&
    reservation.status === UsageReservationStatus.COMMITTED
  ) {
    throw createError("Committed reservations cannot be released");
  }

  const requiredStatus =
    transition === "reactivate"
      ? UsageReservationStatus.RELEASED
      : UsageReservationStatus.RESERVED;

  if (reservation.status !== requiredStatus) {
    return {
      kind: "replay",
      replayKind: recoveryReservationReplayKind(reservation.status),
    };
  }

  if (
    transition !== "ambiguous" &&
    reservation.quantity !== input.requestedQuantity
  ) {
    throw createError(
      "Reservation quantity does not match the requested transition",
    );
  }

  return { kind: "apply" };
}

/** Only for an entire database-only transaction with durable replay checks.
 * A retry must create a fresh transaction, never reuse an expired client or
 * replay a provider dispatch. Keep the original error if replay is exhausted.
 */
export async function withRecoveryReservationRetry<T>(input: {
  operation: () => Promise<T>;
  maxRetries: number;
  createRetryLimitError: ReservationErrorFactory;
  operationName?: string;
  retryLogger?: Pick<StructuredLogger, "warn" | "error">;
}): Promise<T> {
  for (let attempt = 1; attempt <= input.maxRetries; attempt += 1) {
    const startedAt = performance.now();
    try {
      return await input.operation();
    } catch (error) {
      if (!isReplayableRecoveryTransactionError(error)) throw error;
      const logger =
        input.retryLogger ??
        createLogger({
          serviceName: "moda-recovery-worker",
          environment: resolveDeploymentEnvironmentName(),
        });
      const fields = {
        operation: input.operationName ?? "recovery-reservation",
        transactionAttempt: attempt,
        maxAttempts: input.maxRetries,
        transactionElapsedMs: Math.round(performance.now() - startedAt),
        ...transactionFailureDetails(error),
        sourceError: initialOutreachDiagnostic(error),
      };
      if (attempt === input.maxRetries) {
        logger.error("recovery.reservation.transaction_retry_exhausted", fields);
        throw error;
      }
      const retryBackoffMs = recoveryTransactionBackoffMs(attempt, error);
      logger.warn("recovery.reservation.transaction_retry", {
        ...fields,
        retryBackoffMs,
      });
      // No transaction is held while waiting. The next callback re-reads
      // ownership, policy and the exact idempotency/source key.
      await waitForRecoveryTransactionReplay(retryBackoffMs);
    }
  }
  throw input.createRetryLimitError("Reservation retry limit exceeded");
}
