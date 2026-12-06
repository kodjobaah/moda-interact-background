import { reactivateUnpreparedInitialFunding } from "./unprepared-initial-funding.js";
import {
  reactivatePreparedInitialFunding,
  type PreparedFundingScope,
} from "./deferred-initial-funding.js";
import type { RecoveryBillingAdmissionResult } from "./recovery-billing.types.js";
import { Prisma, UsageReservationStatus } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { freeRecoveryReservationService } from "../free-recovery-reservation.service.js";
import {
  paidIncludedRecoveryReservationService,
  PaidIncludedRecoveryReservationError,
} from "../paid-included-recovery-reservation.service.js";
import { promotionalRecoveryReservationService } from "../promotional-recovery-reservation.service.js";
import { purchasedRecoveryReservationService } from "../purchased-recovery-reservation.service.js";
import { findExactRecoveryReservationSource } from "../recovery-delivery-compensation/lineage.js";
import { readCommittedRecoveryUsage } from "../recovery-delivery-compensation/committed-usage.js";
import {
  RecoveryCompensationLineageError,
  requireLineage,
} from "../recovery-delivery-compensation/types.js";
import { DEFAULT_RECOVERY_RESERVATION_TRANSACTION_RETRIES } from "../recovery-reservation/reservation-lifecycle.js";
import type {
  ExistingInitialOutreachCredit,
  ExistingInitialOutreachCreditInput,
  InitialOutreachCreditIdentity,
  ConfirmedInitialOutreachCreditInput,
  ConfirmedInitialOutreachSettlement,
} from "./recovery-billing.types.js";
import {
  lockRecoveryContext,
  terminalRecovery,
} from "../recovery-conversation/recovery-conversation.sql.js";
import type { CapacityPolicyOutcome } from "./capacity-policy.js";
import { requireInitialRetryFundingReady } from "../recovery-delivery-retry/funding.js";
import { initialOutreachDiagnostic } from "../recovery-delivery-retry/error-diagnostic.js";
import { serializeRetryFunding } from "../recovery-delivery-retry/funding-admission-gate.js";
import {
  RecoveryTransactionTiming,
  SLOW_RECOVERY_TRANSACTION_MS,
  isReplayableRecoveryTransactionError,
  recoveryTransactionBackoffMs,
  transactionFailureDetails,
  waitForRecoveryTransactionReplay,
} from "../recovery-delivery-retry/transaction-resilience.js";
import {
  ExistingHoldSignal,
  paidPeriodId,
  readReservedRecoveryFunding,
} from "./reserved-recovery-funding.js";
import {
  assertNoInitialMessageEvidence,
  readInitialAttempt,
  readInitialAttemptIdentity,
  readInitialMessage,
  validateInitialMessageIdentity,
  type InitialAttemptEvidence,
} from "./initial-outreach-credit-evidence.js";

const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});
type Database = Pick<PrismaClient, "$transaction">;
type Tx = Prisma.TransactionClient;
type HoldReason = Extract<
  ConfirmedInitialOutreachSettlement,
  { kind: "held" }
>["reason"];
class HoldSignal extends Error {
  constructor(
    readonly reason: HoldReason,
    readonly source?: { reservationId: string; sourceKey: string },
    readonly original?: unknown,
  ) {
    super(reason);
  }
}

export class InitialOutreachCreditService {
  constructor(
    private readonly database: Database,
    private readonly serviceLogger: StructuredLogger = logger,
    private readonly maxAttempts = DEFAULT_RECOVERY_RESERVATION_TRANSACTION_RETRIES,
  ) {}

  /** A retry's exact attempt owns all funding sources, including paid-period
   * keys. Hold the existing recovery owner lock across lookup and reservation;
   * a concurrent replay must reuse the same reservation, not select a new plan.
   * This entrypoint does not create the attempt or grant a provider permit.
   * The reserve callback is exclusively the existing transaction-bound billing
   * owners: it may not change recovery/message state or perform external I/O.
   */
  async admitInitialRetry(
    input: { shopId: string; recoveryId: string; outreachAttemptId: string },
    reserve: (tx: Tx) => Promise<CapacityPolicyOutcome>,
  ): Promise<CapacityPolicyOutcome> {
    return serializeRetryFunding(input.shopId, (queueWaitMs) =>
      this.admitInitialRetrySerialized(input, reserve, queueWaitMs),
    );
  }

  private async admitInitialRetrySerialized(
    input: { shopId: string; recoveryId: string; outreachAttemptId: string },
    reserve: (tx: Tx) => Promise<CapacityPolicyOutcome>,
    queueWaitMs: number,
  ): Promise<CapacityPolicyOutcome> {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      let stage = "identity";
      const timing = new RecoveryTransactionTiming();
      const setStage = (value: string) => {
        stage = value;
        timing.enter(value);
      };
      let reservationId: string | undefined;
      let reused = false;
      try {
        const outcome = await this.database.$transaction(
          (tx) =>
            timing.measure(async (): Promise<CapacityPolicyOutcome> => {
              requireLineage(
                input.outreachAttemptId.startsWith("retry_"),
                "not a retry funding identity",
              );
              const candidate = { ...input, outboundMessageId: null };
              const eligible = await validatePrePermit(
                tx,
                candidate,
                this.now(),
                setStage,
              );
              if (eligible.kind === "held")
                throw new ExistingHoldSignal(eligible.reason);
              const existing = await readReservedRecoveryFunding(
                tx,
                candidate,
                eligible.attempt.sequence >= 3,
                this.now(),
                setStage,
              );
              if (existing.kind === "held")
                throw new ExistingHoldSignal(existing.reason);
              if (existing.kind === "admitted") {
                reservationId = existing.reservationId;
                reused = true;
                return {
                  result: { kind: "admitted", admission: existing.admission },
                };
              }
              setStage("reserve_retry");
              const outcome = await reserve(tx);
              if (outcome.result.kind !== "admitted") return outcome;
              // The callback uses only transaction-bound billing owners. The
              // same Serializable snapshot and owner locks still apply; no new
              // recovery/message reads or repeated historical chain scans are
              // needed. Re-read the actual reservation and current source policy.
              const checked = await readReservedRecoveryFunding(
                tx,
                candidate,
                eligible.attempt.sequence >= 3,
                this.now(),
                setStage,
              );
              requireLineage(
                checked.kind === "admitted" &&
                  checked.admission.sourceKey ===
                    outcome.result.admission.sourceKey,
                "retry funding source changed during reservation",
              );
              reservationId = checked.reservationId;
              return {
                result: { kind: "admitted", admission: checked.admission },
              };
            }),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        const fields = {
          shopId: input.shopId,
          checkoutRecoveryId: input.recoveryId,
          outreachAttemptId: input.outreachAttemptId,
          retryIntentId: input.outreachAttemptId.slice("retry_".length),
          stage,
          transactionAttempt: attempt,
          queueWaitMs,
          ...timing.snapshot(),
        };
        if (outcome.result.kind === "admitted") {
          const evidence = {
            ...fields,
            fundingReservationId: reservationId,
            fundingSource: outcome.result.admission.kind,
          };
          if (reused)
            this.serviceLogger.debug(
              "recovery.delivery_retry.funding_replayed",
              evidence,
            );
          else
            this.serviceLogger.info(
              "recovery.delivery_retry.funding_reserved",
              evidence,
            );
        } else {
          this.serviceLogger.debug("recovery.retry_credit.held", {
            ...fields,
            reason: outcome.result.reason,
          });
        }
        return outcome;
      } catch (error) {
        if (
          error instanceof RecoveryCompensationLineageError ||
          error instanceof ExistingHoldSignal
        ) {
          this.serviceLogger.debug("recovery.retry_credit.held", {
            ...input,
            checkoutRecoveryId: input.recoveryId,
            retryIntentId: input.outreachAttemptId.slice("retry_".length),
            stage,
            queueWaitMs,
            ...timing.snapshot(),
            reason: initialOutreachDiagnostic(error).message,
            sourceError: initialOutreachDiagnostic(error),
            ...databaseErrorContext(error),
          });
          return {
            result: { kind: "blocked", reason: "reservation-in-flight" },
          };
        }
        if (
          isReplayableRecoveryTransactionError(error) &&
          attempt < this.maxAttempts
        ) {
          const retryBackoffMs = recoveryTransactionBackoffMs(attempt, error);
          this.serviceLogger.warn("recovery.retry_credit.retry", {
            ...input,
            checkoutRecoveryId: input.recoveryId,
            retryIntentId: input.outreachAttemptId.slice("retry_".length),
            stage,
            attempt,
            queueWaitMs,
            maxAttempts: this.maxAttempts,
            ...timing.snapshot(),
            ...transactionFailureDetails(error),
            retryBackoffMs,
            sourceError: initialOutreachDiagnostic(error),
            ...databaseErrorContext(error),
          });
          await waitForRecoveryTransactionReplay(retryBackoffMs);
          continue;
        }
        this.serviceLogger.error("recovery.retry_credit.failed", {
          ...input,
          checkoutRecoveryId: input.recoveryId,
          retryIntentId: input.outreachAttemptId.slice("retry_".length),
          stage,
          attempt,
          queueWaitMs,
          maxAttempts: this.maxAttempts,
          retryExhausted: isReplayableRecoveryTransactionError(error),
          ...timing.snapshot(),
          ...transactionFailureDetails(error),
          sourceError: initialOutreachDiagnostic(error),
          ...databaseErrorContext(error),
        });
        throw error;
      }
    }
    throw new Error("Unreachable retry funding state");
  }

  async settleConfirmedInitialOutreach(
    input: ConfirmedInitialOutreachCreditInput,
  ): Promise<ConfirmedInitialOutreachSettlement> {
    let stage: string;
    let sourceKind: string | undefined;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      stage = "identity";
      sourceKind = undefined;
      const timing = new RecoveryTransactionTiming();
      const setStage = (value: string, kind?: string) => {
        stage = value;
        timing.enter(value);
        if (kind) sourceKind = kind;
      };
      try {
        const result = await this.database.$transaction(
          (tx) =>
            timing.measure(async () => {
              const attemptEvidence = await readInitialAttempt(tx, input);
              const pointer = await readInitialMessage(
                tx,
                input.outboundMessageId,
              );
              if (!pointer) throw new HoldSignal("message-not-confirmed");
              if (
                pointer.conversation.checkoutRecovery?.shopId !== input.shopId
              )
                throw new HoldSignal("lineage-conflict");
              setStage("shop_lock");
              const shops = await tx.$queryRaw<
                Array<{ id: string; platform: string }>
              >`SELECT "id", "platform" FROM "commerce"."Shop" WHERE "id"=${input.shopId} FOR KEY SHARE`;
              if (shops.length !== 1) throw new HoldSignal("lineage-conflict");
              setStage("message_lock");
              await tx.$queryRaw`SELECT "id" FROM "whatsapp"."ConversationMessage" WHERE "id"=${input.outboundMessageId} FOR UPDATE`;
              setStage("message_evidence");
              const message = await readInitialMessage(
                tx,
                input.outboundMessageId,
              );
              if (
                !message ||
                message.id !== pointer.id ||
                message.providerMessageId !== pointer.providerMessageId ||
                message.conversationId !== pointer.conversationId ||
                message.conversation.shopId !== pointer.conversation.shopId ||
                message.conversation.checkoutRecovery?.id !==
                  input.recoveryId ||
                message.conversation.checkoutRecovery.shopId !== input.shopId
              )
                throw new HoldSignal("lineage-conflict");
              const usage = await validateInitialMessageIdentity(
                tx,
                input,
                attemptEvidence,
                message,
                false,
              );
              if (
                !(
                  message.status === "SENT" ||
                  message.status === "DELIVERED" ||
                  message.status === "READ"
                ) ||
                !message.sentAt ||
                message.providerFailureCode ||
                message.failedAt
              )
                throw new HoldSignal("message-not-confirmed");
              setStage("source_lookup");
              const source = await findExactRecoveryReservationSource(
                tx,
                input.shopId,
                input.outreachAttemptId,
              );
              if (!source) throw new HoldSignal("lineage-conflict");
              const { reservation, kind } = source;
              sourceKind = kind;
              const sourceInfo = {
                reservationId: reservation.id,
                sourceKey: reservation.sourceKey,
              };
              if (reservation.quantity !== 1)
                throw new HoldSignal("lineage-conflict", sourceInfo);
              if (
                reservation.compensationUsageEventId ||
                reservation.compensationReason ||
                reservation.compensationDisposition ||
                reservation.compensatedAt
              )
                throw new HoldSignal("reservation-compensated", sourceInfo);
              if (
                reservation.committedUsageEventId &&
                (await tx.usageEvent.count({
                  where: {
                    correctionOfUsageEventId: reservation.committedUsageEventId,
                  },
                })) > 0
              )
                throw new HoldSignal("reservation-compensated", sourceInfo);
              if (reservation.status === UsageReservationStatus.AMBIGUOUS)
                throw new HoldSignal("reservation-ambiguous", sourceInfo);
              if (reservation.status === UsageReservationStatus.RELEASED)
                throw new HoldSignal("reservation-released", sourceInfo);
              if (
                reservation.status !== UsageReservationStatus.RESERVED &&
                reservation.status !== UsageReservationStatus.COMMITTED
              )
                throw new HoldSignal("lineage-conflict", sourceInfo);
              if (reservation.status === UsageReservationStatus.RESERVED) {
                setStage("source_commit");
                try {
                  const outcome = await commitSource(
                    tx,
                    source,
                    input.shopId,
                    message.sentAt,
                  );
                  if (
                    !isPositiveOwnerOutcome(
                      outcome,
                      input.shopId,
                      reservation.sourceKey,
                    )
                  )
                    throw new HoldSignal(
                      "settlement-not-committed",
                      sourceInfo,
                    );
                } catch (error) {
                  if (
                    error instanceof PaidIncludedRecoveryReservationError &&
                    error.reason === "PERIOD_NOT_CURRENT_OPEN"
                  )
                    throw new HoldSignal(
                      "paid-period-not-current",
                      sourceInfo,
                      error,
                    );
                  throw error;
                }
              }
              setStage("committed_usage_verification");
              // Already-committed replay has already read the exact source in
              // this transaction. A new commit must still reread and verify it.
              const committedSource =
                reservation.status === UsageReservationStatus.COMMITTED
                  ? source
                  : await findExactRecoveryReservationSource(
                      tx,
                      input.shopId,
                      input.outreachAttemptId,
                    );
              if (
                !committedSource ||
                committedSource.reservation.id !== reservation.id ||
                committedSource.reservation.status !==
                  UsageReservationStatus.COMMITTED
              )
                throw new HoldSignal("settlement-not-committed", sourceInfo);
              const committedUsage = await readCommittedRecoveryUsage(
                tx,
                committedSource,
              );
              if (
                committedUsage.provider !== shops[0]!.platform ||
                !committedUsage.quantity.equals(1) ||
                (kind === "paid" &&
                  committedUsage.billingPeriodId !==
                    (await paidPeriodId(tx, reservation)))
              )
                throw new HoldSignal("lineage-conflict", sourceInfo);
              if (
                usage &&
                (usage.sourceType !== "OUTBOUND_AUTOMATED_MESSAGE" ||
                  usage.idempotencyKey !==
                    `recovery-outreach:${input.outreachAttemptId}`)
              )
                throw new HoldSignal("lineage-conflict", sourceInfo);
              return {
                kind: "settled",
                disposition:
                  reservation.status === UsageReservationStatus.COMMITTED
                    ? "already-committed"
                    : "committed",
                sourceKind: kind,
                sourceKey: reservation.sourceKey,
                reservationId: reservation.id,
                committedUsageEventId: committedUsage.id,
                outboundMessageId: message.id,
                sentAt: message.sentAt,
              } as const;
            }),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        const elapsed = timing.snapshot();
        if (
          attempt > 1 ||
          elapsed.transactionElapsedMs >= SLOW_RECOVERY_TRANSACTION_MS
        )
          this.serviceLogger.debug(
            "recovery.initial_outreach_credit.transaction_completed",
            {
              operation: "settleConfirmedInitialOutreach",
              ...input,
              attempt,
              outcome: result.kind,
              ...elapsed,
            },
          );
        return result;
      } catch (error) {
        if (error instanceof HoldSignal) {
          this.serviceLogger.warn("recovery.initial_outreach_credit.held", {
            operation: "settleConfirmedInitialOutreach",
            stage,
            ...input,
            ...(error.source ?? {}),
            ...(sourceKind ? { sourceKind } : {}),
            reason: error.reason,
            ...(error.original
              ? {
                  error: error.original,
                  ...errorCauseContext(error.original),
                  ...databaseErrorContext(error.original),
                }
              : {}),
          });
          return {
            kind: "held",
            reason: error.reason,
            ...(error.source
              ? {
                  reservationId: error.source.reservationId,
                  sourceKey: error.source.sourceKey,
                }
              : {}),
          };
        }
        if (error instanceof RecoveryCompensationLineageError) {
          this.serviceLogger.warn("recovery.initial_outreach_credit.held", {
            operation: "settleConfirmedInitialOutreach",
            stage,
            ...input,
            reason: "lineage-conflict",
            error,
            ...errorCauseContext(error),
            ...databaseErrorContext(error),
          });
          return { kind: "held", reason: "lineage-conflict" };
        }
        if (
          isReplayableRecoveryTransactionError(error) &&
          attempt < this.maxAttempts
        ) {
          const retryBackoffMs = recoveryTransactionBackoffMs(attempt, error);
          this.serviceLogger.warn("recovery.initial_outreach_credit.retry", {
            operation: "settleConfirmedInitialOutreach",
            stage,
            ...input,
            ...(sourceKind ? { sourceKind } : {}),
            attempt,
            maxAttempts: this.maxAttempts,
            reasonCode: conflictCode(error),
            ...timing.snapshot(),
            ...transactionFailureDetails(error),
            retryBackoffMs,
            error,
            ...errorCauseContext(error),
            ...databaseErrorContext(error),
          });
          await waitForRecoveryTransactionReplay(retryBackoffMs);
          continue;
        }
        this.serviceLogger.error("recovery.initial_outreach_credit.failed", {
          operation: "settleConfirmedInitialOutreach",
          stage,
          ...input,
          ...(sourceKind ? { sourceKind } : {}),
          attempt,
          maxAttempts: this.maxAttempts,
          retryExhausted: isReplayableRecoveryTransactionError(error),
          ...timing.snapshot(),
          ...transactionFailureDetails(error),
          error,
          ...errorCauseContext(error),
          ...databaseErrorContext(error),
        });
        throw error;
      }
    }
    throw new Error("Unreachable settlement retry state");
  }

  async revalidateExistingInitialOutreach(
    input: ExistingInitialOutreachCreditInput,
  ): Promise<ExistingInitialOutreachCredit> {
    let stage: string;
    let sourceKind: string | undefined;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      stage = "identity";
      sourceKind = undefined;
      const timing = new RecoveryTransactionTiming();
      const setStage = (value: string, kind?: string) => {
        stage = value;
        timing.enter(value);
        if (kind) sourceKind = kind;
      };
      try {
        const result = await this.database.$transaction(
          (tx) =>
            timing.measure(() => revalidate(tx, input, this.now(), setStage)),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        const elapsed = timing.snapshot();
        if (
          attempt > 1 ||
          elapsed.transactionElapsedMs >= SLOW_RECOVERY_TRANSACTION_MS
        )
          this.serviceLogger.debug(
            "recovery.initial_outreach_credit.transaction_completed",
            {
              operation: "revalidateExistingInitialOutreach",
              ...input,
              attempt,
              outcome: result.kind,
              ...elapsed,
            },
          );
        if (result.kind === "held")
          this.serviceLogger.warn("recovery.initial_outreach_credit.held", {
            operation: "revalidateExistingInitialOutreach",
            stage,
            ...input,
            ...(result.reservationId
              ? { reservationId: result.reservationId }
              : {}),
            ...(result.sourceKey ? { sourceKey: result.sourceKey } : {}),
            ...(sourceKind ? { sourceKind } : {}),
            reason: result.reason,
          });
        return result;
      } catch (error) {
        if (error instanceof ExistingHoldSignal) {
          this.serviceLogger.warn("recovery.initial_outreach_credit.held", {
            operation: "revalidateExistingInitialOutreach",
            stage,
            ...input,
            ...(error.source ?? {}),
            ...(sourceKind ? { sourceKind } : {}),
            reason: error.reason,
            ...(error.original
              ? {
                  error: error.original,
                  ...errorCauseContext(error.original),
                  ...databaseErrorContext(error.original),
                }
              : {}),
          });
          return {
            kind: "held",
            reason: error.reason,
            ...(error.source
              ? {
                  reservationId: error.source.reservationId,
                  sourceKey: error.source.sourceKey,
                }
              : {}),
          };
        }
        if (error instanceof RecoveryCompensationLineageError) {
          this.serviceLogger.warn("recovery.initial_outreach_credit.held", {
            operation: "revalidateExistingInitialOutreach",
            stage,
            ...input,
            reason: "lineage-conflict",
            error,
            ...errorCauseContext(error),
            ...databaseErrorContext(error),
          });
          return { kind: "held", reason: "lineage-conflict" };
        }
        if (
          isReplayableRecoveryTransactionError(error) &&
          attempt < this.maxAttempts
        ) {
          const retryBackoffMs = recoveryTransactionBackoffMs(attempt, error);
          this.serviceLogger.warn("recovery.initial_outreach_credit.retry", {
            operation: "revalidateExistingInitialOutreach",
            stage,
            ...input,
            ...(sourceKind ? { sourceKind } : {}),
            attempt,
            maxAttempts: this.maxAttempts,
            reasonCode: conflictCode(error),
            ...timing.snapshot(),
            ...transactionFailureDetails(error),
            retryBackoffMs,
            error,
            ...errorCauseContext(error),
            ...databaseErrorContext(error),
          });
          await waitForRecoveryTransactionReplay(retryBackoffMs);
          continue;
        }
        this.serviceLogger.error("recovery.initial_outreach_credit.failed", {
          operation: "revalidateExistingInitialOutreach",
          stage,
          ...input,
          ...(sourceKind ? { sourceKind } : {}),
          attempt,
          maxAttempts: this.maxAttempts,
          retryExhausted: isReplayableRecoveryTransactionError(error),
          ...timing.snapshot(),
          ...transactionFailureDetails(error),
          error,
          ...errorCauseContext(error),
          ...databaseErrorContext(error),
        });
        throw error;
      }
    }
    throw new Error("Unreachable revalidation retry state");
  }

  async resumePreparedInitialOutreach(
    input: PreparedFundingScope,
  ): Promise<RecoveryBillingAdmissionResult> {
    return this.resumeInitialFunding(input);
  }

  resumeUnpreparedInitialOutreach(
    input: InitialOutreachCreditIdentity,
  ): Promise<RecoveryBillingAdmissionResult> {
    return this.resumeInitialFunding({ ...input, outboundMessageId: null });
  }

  private async resumeInitialFunding(
    input:
      | PreparedFundingScope
      | (InitialOutreachCreditIdentity & { outboundMessageId: null }),
  ): Promise<RecoveryBillingAdmissionResult> {
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        const result = await this.database.$transaction(
          (tx) =>
            input.outboundMessageId === null
              ? reactivateUnpreparedInitialFunding(tx, input, this.now())
              : reactivatePreparedInitialFunding(tx, input, this.now()),
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        );
        this.serviceLogger.info(
          "recovery.initial_deferred_funding.reconsidered",
          {
            ...input,
            outcome: result.kind,
            ...(result.kind === "blocked" ? { reason: result.reason } : {}),
          },
        );
        return result;
      } catch (error) {
        const fields = {
          ...input,
          attempt,
          sourceError: initialOutreachDiagnostic(error),
          ...transactionFailureDetails(error),
        };
        if (
          error instanceof RecoveryCompensationLineageError ||
          error instanceof ExistingHoldSignal
        ) {
          this.serviceLogger.warn(
            "recovery.initial_deferred_funding.held",
            fields,
          );
          return { kind: "blocked", reason: "reservation-in-flight" };
        }
        if (
          attempt < this.maxAttempts &&
          isReplayableRecoveryTransactionError(error)
        ) {
          const retryBackoffMs = recoveryTransactionBackoffMs(attempt, error);
          this.serviceLogger.warn(
            "recovery.initial_deferred_funding.conflict",
            { ...fields, retryBackoffMs },
          );
          await waitForRecoveryTransactionReplay(retryBackoffMs);
          continue;
        }
        this.serviceLogger.error(
          "recovery.initial_deferred_funding.failed",
          fields,
        );
        throw error;
      }
    }
    throw new Error("Unreachable deferred funding state");
  }

  private readonly now = () => new Date();
}

async function commitSource(
  tx: Tx,
  source: NonNullable<
    Awaited<ReturnType<typeof findExactRecoveryReservationSource>>
  >,
  shopId: string,
  sentAt: Date,
) {
  const { reservation, kind } = source;
  if (kind === "free")
    return freeRecoveryReservationService.commitInExistingTransaction(tx, {
      shopId,
      sourceKey: reservation.sourceKey,
    });
  if (kind === "purchased")
    return purchasedRecoveryReservationService.commitInExistingTransaction(tx, {
      shopId,
      sourceKey: reservation.sourceKey,
    });
  if (kind === "promotional")
    return promotionalRecoveryReservationService.commitInExistingTransaction(
      tx,
      { shopId, sourceKey: reservation.sourceKey },
    );
  return paidIncludedRecoveryReservationService.commitInExistingTransaction(
    tx,
    { shopId, sourceKey: reservation.sourceKey, occurredAt: sentAt },
  );
}

function isPositiveOwnerOutcome(
  outcome: {
    kind: string;
    reservation?: {
      shopId: string;
      sourceKey: string;
      status: string;
      quantity: number;
      committedUsageEventId: string | null;
    };
  },
  shopId: string,
  sourceKey: string,
): boolean {
  return (
    (outcome.kind === "committed" || outcome.kind === "already-committed") &&
    outcome.reservation?.shopId === shopId &&
    outcome.reservation.sourceKey === sourceKey &&
    outcome.reservation.status === "COMMITTED" &&
    outcome.reservation.quantity === 1 &&
    !!outcome.reservation.committedUsageEventId
  );
}

function conflictCode(error: unknown): string {
  return error instanceof Prisma.PrismaClientKnownRequestError
    ? error.code
    : "internal-concurrency-conflict";
}

function errorCauseContext(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object" || !("cause" in error)) return {};
  return { cause: (error as { cause?: unknown }).cause };
}

function databaseErrorContext(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") return {};
  const record = error as {
    code?: unknown;
    clientVersion?: unknown;
    meta?: unknown;
  };
  const isPrismaError = error instanceof Prisma.PrismaClientKnownRequestError;
  const suppliedSqlState =
    !!record.meta &&
    typeof record.meta === "object" &&
    typeof (record.meta as Record<string, unknown>).code === "string" &&
    /^[A-Za-z0-9]{5}$/.test(
      (record.meta as Record<string, unknown>).code as string,
    );
  if (!isPrismaError && !suppliedSqlState) return {};
  const databaseError: Record<string, unknown> = {};
  if (
    isPrismaError &&
    typeof record.code === "string" &&
    record.code.length <= 32
  )
    databaseError.code = record.code;
  if (
    isPrismaError &&
    typeof record.clientVersion === "string" &&
    record.clientVersion.length <= 64
  )
    databaseError.clientVersion = record.clientVersion;
  if (
    record.meta &&
    typeof record.meta === "object" &&
    !Array.isArray(record.meta)
  ) {
    const meta = record.meta as Record<string, unknown>;
    const safeMeta: Record<string, unknown> = {};
    for (const key of [
      "modelName",
      "target",
      "constraint",
      "field_name",
    ] as const) {
      const value = meta[key];
      if (typeof value === "string" && /^[A-Za-z0-9_.$:-]{1,128}$/.test(value))
        safeMeta[key] = value;
      else if (
        Array.isArray(value) &&
        value.length <= 16 &&
        value.every(
          (part) =>
            typeof part === "string" && /^[A-Za-z0-9_.$:-]{1,128}$/.test(part),
        )
      )
        safeMeta[key] = value;
    }
    if (typeof meta.code === "string" && /^[A-Za-z0-9]{5}$/.test(meta.code))
      safeMeta.code = meta.code;
    if (Object.keys(safeMeta).length) databaseError.meta = safeMeta;
  }
  return Object.keys(databaseError).length ? { databaseError } : {};
}

type Stage = (stage: string, sourceKind?: string) => void;
type PrePermit =
  | { kind: "ready"; attempt: InitialAttemptEvidence }
  | Extract<ExistingInitialOutreachCredit, { kind: "held" }>;

async function revalidate(
  tx: Tx,
  input: ExistingInitialOutreachCreditInput,
  now: Date,
  setStage: Stage,
): Promise<ExistingInitialOutreachCredit> {
  const eligible = await validatePrePermit(tx, input, now, setStage);
  return eligible.kind === "held"
    ? eligible
    : readReservedRecoveryFunding(
        tx,
        input,
        eligible.attempt.sequence >= 3,
        now,
        setStage,
      );
}

async function validatePrePermit(
  tx: Tx,
  input: ExistingInitialOutreachCreditInput,
  now: Date,
  setStage: Stage,
): Promise<PrePermit> {
  setStage("identity");
  const attempt = await readInitialAttemptIdentity(tx, input);
  let historicalMessageIds: string[] = [];
  if (attempt.sequence >= 3) {
    const conversationId = attempt.checkoutRecovery.conversation?.id;
    requireLineage(conversationId, "initial retry conversation missing");
    setStage("owner_lock");
    const owner = await lockRecoveryContext(tx, conversationId, {
      shopId: input.shopId,
      recoveryId: input.recoveryId,
      contention: "nowait",
    });
    requireLineage(
      owner?.shopId === input.shopId &&
        owner.recoveryId === input.recoveryId &&
        owner.mode === "AI" &&
        !terminalRecovery(owner.recoveryStatus) &&
        !owner.lastInboundAt &&
        owner.inboundVersion === 0,
      "initial retry owner no longer eligible",
    );
    setStage("retry_lineage");
    // The exact attempt evidence was read in this same Serializable snapshot
    // before acquiring the owner locks. No mutation occurs between the reads;
    // the current-attempt/lineage query below still verifies the retry under
    // those locks. A second identical projection is not a freshness check.
    requireLineage(
      attempt.sequence >= 3 &&
        attempt.checkoutRecovery.conversation?.id === conversationId,
      "retry identity changed",
    );
    const links = await requireInitialRetryFundingReady(tx, {
      ...input,
      conversationId,
      attemptId: attempt.id,
      now,
    });
    historicalMessageIds = links.map((link) => link.intent.failedMessageId);
  }
  setStage("message_evidence");
  if (input.outboundMessageId === null)
    await assertNoInitialMessageEvidence(tx, input, attempt, {
      historicalMessageIds,
      revalidatingPreparation: true,
    });
  else {
    await tx.$queryRaw`SELECT "id" FROM "whatsapp"."ConversationMessage" WHERE "id"=${input.outboundMessageId} FOR UPDATE`;
    const message = await readInitialMessage(tx, input.outboundMessageId);
    if (
      !message ||
      (attempt.status !== "PENDING" && attempt.status !== "CAPACITY_BLOCKED") ||
      attempt.sentAt ||
      attempt.failureCode ||
      message.status !== "PENDING" ||
      message.providerDispatchKey ||
      message.providerDispatchAdmittedAt ||
      message.providerDispatchControlRevision !== null ||
      message.providerMessageId ||
      message.sentAt ||
      message.deliveredAt ||
      message.readAt ||
      message.providerFailureCode ||
      message.failedAt
    )
      return { kind: "held", reason: "message-not-pre-permit" };
    await validateInitialMessageIdentity(tx, input, attempt, message, true);
  }
  return { kind: "ready", attempt };
}
