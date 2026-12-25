import { createHash } from "node:crypto";
import { missingShopifyLookupFields } from "../domain/shopify-checkout-lookup-context.js";
import { checkoutDigest } from "../services/checkout-recovery/checkout-event-outcome-fields.js";
import { DelayedError, Worker, type Job } from "bullmq";
import { createBullMQTelemetry } from "@modainteract/moda-interact-shared/observability/bullmq";
import { createLogger } from "@modainteract/moda-interact-shared/logging";

import {
  EVALUATE_PENDING_RECOVERY_JOB,
  PENDING_RECOVERY_CANDIDATE_QUEUE,
  type PendingRecoveryCandidate,
} from "../domain/pending-recovery-candidate.js";
import { connectionRedis } from "../lib/redis.js";
import prisma from "../lib/db.js";
import {
  MANUAL_RECOVERY_APPROVED_JOB,
  manualRecoveryApprovedJobId,
  type ManualRecoveryApprovedJob,
} from "../services/manual-recovery-approval-queue.js";
import { wasManuallyApproved } from "../services/manual-recovery-approval.service.js";
import { observeWorkerJob } from "../observability/worker-metrics.js";
import { pendingRecoveryCandidateService } from "../services/pending-recovery-candidate.service.js";
import { checkoutRecoveryService } from "../services/checkout-recovery.service.js";
import type { WooPendingCandidate } from "../services/woocommerce-recovery/contracts.js";
import type { WooRecoveryOrchestratorService } from "../services/woocommerce-recovery/woo-recovery-orchestrator.service.js";
import { wooCandidateJobId } from "../services/woocommerce-recovery/woo-candidate-queue.service.js";
import {
  WOO_INITIAL_DISPATCH_JOB,
  parseWooInitialDispatchJob,
  type WooInitialDispatchJob,
} from "../services/woocommerce-recovery/woo-initial-dispatch.queue.js";
import { backgroundRuntimeConfigService } from "../runtime/background-runtime-config.js";
import { bindWorkerConcurrency } from "../runtime/queue-concurrency-controller.js";
import { resolveDeploymentEnvironmentName } from "../runtime/deployment-environment.js";
import {
  RECIPIENT_SUPPRESSION_ADMISSION_RETRY_REQUIRED,
  RECIPIENT_SUPPRESSION_RESUME_ENQUEUE_FAILED,
} from "../services/checkout-recovery/recovery-recipient-suppression-admission.service.js";
import { initialOutreachDiagnostic } from "../services/outbound-whatsapp-admission/outbound-provider-failure.service.js";

const bullMQTelemetry = createBullMQTelemetry({
  serviceName: "moda-recovery-worker",
  enableMetrics: false,
});
const workerMetricDefinition = {
  workerName: "pending-recovery-candidate",
  queueName: PENDING_RECOVERY_CANDIDATE_QUEUE,
  jobNames: [
    EVALUATE_PENDING_RECOVERY_JOB,
    WOO_INITIAL_DISPATCH_JOB,
    MANUAL_RECOVERY_APPROVED_JOB,
  ],
} as const;
const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

type PendingRecoveryJob =
  | PendingRecoveryCandidate
  | WooPendingCandidate
  | WooInitialDispatchJob
  | ManualRecoveryApprovedJob;

function isWooCandidate(value: unknown): value is WooPendingCandidate {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.source !== "woocommerce" ||
    typeof candidate.shopId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(candidate.shopId) ||
    typeof candidate.checkoutToken !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/.test(candidate.checkoutToken) ||
    !Number.isSafeInteger(candidate.generation) ||
    Number(candidate.generation) < 1 ||
    typeof candidate.lastEventId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:~-]{0,127}$/.test(candidate.lastEventId) ||
    typeof candidate.lastActivityAt !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(candidate.lastActivityAt)
  )
    return false;
  const timestamp = Date.parse(candidate.lastActivityAt);
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString() !== candidate.lastActivityAt
  )
    return false;
  const basket = candidate.basket;
  return Boolean(
    basket &&
    typeof basket === "object" &&
    ["nonempty", "empty", "unknown"].includes(
      String((basket as { kind?: unknown }).kind),
    ),
  );
}

function wooJobFields(
  job: { id?: string; attemptsMade: number },
  stage: string,
) {
  return {
    queue: PENDING_RECOVERY_CANDIDATE_QUEUE,
    source: "woocommerce",
    stage,
    jobId:
      typeof job.id === "string" &&
      /^woo-(?:candidate|initial)-[0-9a-f]{64}$/.test(job.id)
        ? job.id
        : null,
    attempt: job.attemptsMade + 1,
  };
}

/** Woo jobs never enter Shopify materialization or Shopify index cleanup. */
async function processWooJob(
  job: Job<PendingRecoveryJob>,
  token: string | undefined,
  orchestrator:
    | Pick<
        WooRecoveryOrchestratorService,
        "onCandidateMatured" | "onInitialDispatch"
      >
    | undefined,
): Promise<void> {
  const stage =
    job.name === WOO_INITIAL_DISPATCH_JOB
      ? "initial-dispatch"
      : "candidate-maturity";
  const fields = wooJobFields(job, stage);
  let shopId: string | undefined;
  let eventId: string | undefined;
  try {
    if (!orchestrator) throw new Error("WOO_RECOVERY_ORCHESTRATOR_UNAVAILABLE");
    if (job.name === WOO_INITIAL_DISPATCH_JOB) {
      const initial = parseWooInitialDispatchJob(job);
      if (
        initial.approvedAtMs !== undefined &&
        !(await prisma.checkoutRecovery.findFirst({
          where: {
            id: initial.recoveryId,
            manualApprovalGrantedAt: new Date(initial.approvedAtMs),
          },
          select: { id: true },
        }))
      ) {
        logger.info("woocommerce.recovery.job.completed", {
          ...fields,
          outcome: "suppressed",
          reason: "manual-approval-replaced",
        });
        return;
      }
      logger.info("woocommerce.recovery.job.started", fields);
      const outcome = await orchestrator.onInitialDispatch(
        initial.recoveryId,
        initial.attemptId,
      );
      if (
        outcome.kind === "marketing-deferred" ||
        outcome.kind === "preparation-deferred"
      ) {
        await job.moveToDelayed(
          Math.max(outcome.dueAtMs, Date.now() + 1_000),
          token,
        );
        logger.info(
          outcome.kind === "preparation-deferred"
            ? "woocommerce.recovery.initial.preparation_deferred"
            : "woocommerce.recovery.initial.marketing_deferred",
          {
            ...fields,
            reason: outcome.reason,
            nextDueAt: new Date(outcome.dueAtMs).toISOString(),
          },
        );
        throw new DelayedError();
      }
      logger.info("woocommerce.recovery.job.completed", {
        ...fields,
        outcome: outcome.kind,
      });
      return;
    }
    if (
      job.name !== EVALUATE_PENDING_RECOVERY_JOB ||
      !job.id ||
      !job.data ||
      typeof job.data !== "object" ||
      (job.data as { source?: unknown }).source !== "woocommerce"
    ) {
      throw new Error("WOO_CANDIDATE_SOURCE_INVALID");
    }
    if (!isWooCandidate(job.data))
      throw new Error("WOO_CANDIDATE_IDENTITY_INVALID");
    const candidate = job.data;
    shopId = candidate.shopId;
    if (wooCandidateJobId(candidate, candidate.generation) !== job.id) {
      throw new Error("WOO_CANDIDATE_JOB_IDENTITY_INVALID");
    }
    eventId =
      typeof candidate.lastEventId === "string"
        ? createHash("sha256").update(candidate.lastEventId).digest("hex")
        : undefined;
    logger.info("woocommerce.recovery.job.started", {
      ...fields,
      shopId,
      ...(eventId ? { eventId } : {}),
    });
    const outcome = await orchestrator.onCandidateMatured(candidate, {
      jobId: job.id,
    });
    logger.info("woocommerce.recovery.job.completed", {
      ...fields,
      shopId,
      ...(eventId ? { eventId } : {}),
      outcome: outcome.kind,
    });
  } catch (error) {
    if (error instanceof DelayedError) throw error;
    const sourceError = initialOutreachDiagnostic(error);
    logger.error("woocommerce.recovery.job.failed", {
      ...fields,
      ...(typeof shopId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(shopId)
        ? { shopId }
        : {}),
      ...(eventId ? { eventId } : {}),
      reason: "processing_failure",
      errorName: sourceError.name,
      errorMessage: sourceError.message,
      sourceError,
    });
    throw error;
  }
}

export function createPendingRecoveryCandidateWorker(
  woo?: Pick<
    WooRecoveryOrchestratorService,
    "onCandidateMatured" | "onInitialDispatch"
  > &
    Partial<Pick<WooRecoveryOrchestratorService, "onManualApproval">>,
) {
  const worker = new Worker<PendingRecoveryJob>(
    PENDING_RECOVERY_CANDIDATE_QUEUE,
    async (job, token) =>
      observeWorkerJob(workerMetricDefinition, job, async () => {
        // An explicit Woo source marker is the *only* maturity discriminator.
        // The missing marker is legacy Shopify; an unknown marker is an error.
        if (job.name === MANUAL_RECOVERY_APPROVED_JOB) {
          const { shopId, recoveryId, approvedAtMs } =
            job.data as ManualRecoveryApprovedJob;
          if (
            !/^[A-Za-z0-9_-]{1,128}$/.test(recoveryId ?? "") ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(shopId ?? "") ||
            (approvedAtMs !== undefined &&
              (!Number.isSafeInteger(approvedAtMs) ||
                approvedAtMs <= 0 ||
                approvedAtMs > 8.64e15)) ||
            job.id !== manualRecoveryApprovedJobId(recoveryId, approvedAtMs)
          ) {
            throw new Error("Invalid manual recovery approval job");
          }
          const recovery = await prisma.checkoutRecovery.findFirst({
            where: {
              id: recoveryId,
              shopId,
              status: "DETECTED",
              shop: { status: "ACTIVE" },
            },
            select: { shop: { select: { platform: true } } },
          });
          if (
            !recovery ||
            !(await wasManuallyApproved(
              recoveryId,
              shopId,
              prisma,
              approvedAtMs,
            ))
          )
            return;

          if (recovery.shop.platform === "WOOCOMMERCE") {
            if (!woo?.onManualApproval)
              throw new Error("Woo recovery approval unavailable");
            await woo.onManualApproval(shopId, recoveryId, approvedAtMs);
          } else if (recovery.shop.platform === "SHOPIFY") {
            await checkoutRecoveryService.resumeCapacityBlockedRecovery(
              recoveryId,
              "manual-approval-" + recoveryId,
            );
          }
          return;
        }
        if (job.name === WOO_INITIAL_DISPATCH_JOB) {
          await processWooJob(job, token, woo);
          return;
        }
        if (job.name === EVALUATE_PENDING_RECOVERY_JOB) {
          const source =
            job.data && typeof job.data === "object"
              ? (job.data as { source?: unknown }).source
              : undefined;
          if (source === "woocommerce") {
            await processWooJob(job, token, woo);
            return;
          }
          if (source !== undefined) {
            logger.error("woocommerce.recovery.job.failed", {
              ...wooJobFields(job, "candidate-routing"),
              reason: "unknown-source",
            });
            throw new Error("UNKNOWN_RECOVERY_CANDIDATE_SOURCE");
          }
        }
        switch (job.name) {
          case EVALUATE_PENDING_RECOVERY_JOB: {
            const shopifyCandidate = job.data as PendingRecoveryCandidate;
            let materializationOutcome: string | undefined;
            let materializationRecoveryId: string | undefined;
            let initialDueAtMs: number | undefined;
            let initialDeferralReason: string | undefined;
            let materializationFailed = false;
            let materializationError: unknown;
            try {
              // Materialize the matured candidate into durable recovery state using
              // current Shopify data (ARCH-001-BACKGROUND-004), never the webhook
              // payload embedded in the job.
              const result =
                await checkoutRecoveryService.materializeMaturedCandidate(
                  shopifyCandidate,
                  {
                    ...(typeof job.id === "string" ? { jobId: job.id } : {}),
                    retrySuppressionAdmission:
                      job.attemptsMade > 0 &&
                      isSuppressionResumeEnqueueFailure(job.failedReason),
                  },
                );
              materializationOutcome = result.outcome;
              if (
                result.outcome === "deferred-marketing-cooldown" ||
                result.outcome === "deferred-initial-preparation"
              ) {
                initialDueAtMs = result.dueAtMs;
                initialDeferralReason = result.reason;
              }
              materializationRecoveryId =
                "recoveryId" in result ? result.recoveryId : undefined;
              if (result.outcome === "deferred-lookup-unavailable") {
                logger.warn("recovery.pending_candidate.lookup_unavailable", {
                  jobId:
                    typeof job.id === "string"
                      ? job.id.slice(0, 192)
                      : (job.id ?? null),
                  shopId: shopifyCandidate.shopId,
                  checkoutDigest: checkoutDigest(
                    shopifyCandidate.checkoutToken,
                  ),
                  outcome: result.outcome,
                  missingLookupFields:
                    missingShopifyLookupFields(shopifyCandidate),
                });
              }
            } catch (error) {
              materializationFailed = true;
              materializationError = error;
            }

            if (!materializationFailed && initialDueAtMs !== undefined) {
              if (!job.id)
                throw new Error(
                  "Initial outreach deferral requires an indexed candidate job",
                );
              const deferred =
                await pendingRecoveryCandidateService.deferShopifyMarketing(
                  shopifyCandidate,
                  job.id,
                  initialDueAtMs,
                  (dueAtMs) => job.moveToDelayed(dueAtMs, token),
                  materializationOutcome === "deferred-marketing-cooldown" &&
                    initialDeferralReason === "recipient-retry-cooldown",
                );
              if (deferred === "deferred") {
                logger.info(
                  materializationOutcome === "deferred-initial-preparation"
                    ? "recovery.pending_candidate.preparation_deferred"
                    : "recovery.pending_candidate.marketing_deferred",
                  {
                    shopId: shopifyCandidate.shopId,
                    checkoutDigest: checkoutDigest(
                      shopifyCandidate.checkoutToken,
                    ),
                    jobId: job.id,
                    reason: initialDeferralReason,
                    nextDueAt: new Date(initialDueAtMs).toISOString(),
                  },
                );
                throw new DelayedError();
              }
              if (deferred === "superseded") return;
              // Order completion follows the normal compare-and-remove path.
            }

            // Both missing lookup context and delayed provider visibility use
            // the same bounded Shopify verification episode. Neither is an
            // application exception and neither should consume normal retries.
            if (
              !materializationFailed &&
              (materializationOutcome === "discarded-not-found" ||
                materializationOutcome === "deferred-lookup-unavailable")
            ) {
              if (!job.id) {
                throw new Error(
                  "Shopify verification requires an indexed candidate job",
                );
              }
              const lookupUnavailable =
                materializationOutcome === "deferred-lookup-unavailable";
              const verificationReason = lookupUnavailable
                ? "shopify-lookup-context-missing"
                : "shopify-abandoned-checkout-not-found";
              const deferred =
                await pendingRecoveryCandidateService.deferShopifyVerification(
                  shopifyCandidate,
                  job.id,
                  async (updated, dueAtMs) => {
                    await job.updateData(updated);
                    await job.moveToDelayed(dueAtMs, token);
                  },
                );
              if (deferred.kind === "deferred") {
                logger.info(
                  "recovery.pending_candidate.shopify_verification_deferred",
                  {
                    shopId: shopifyCandidate.shopId,
                    checkoutDigest: checkoutDigest(
                      shopifyCandidate.checkoutToken,
                    ),
                    jobId: job.id,
                    attempt: deferred.attempt,
                    nextDueAt: new Date(deferred.dueAtMs).toISOString(),
                    reason: verificationReason,
                    ...(lookupUnavailable
                      ? {
                          missingLookupFields:
                            missingShopifyLookupFields(shopifyCandidate),
                        }
                      : {}),
                  },
                );
                // BullMQ's special control signal avoids marking a deliberate
                // delay as failed or consuming its three normal error attempts.
                throw new DelayedError();
              }
              if (deferred.kind === "activity-rescheduled") {
                logger.info("recovery.pending_candidate.activity_rescheduled", {
                  shopId: shopifyCandidate.shopId,
                  checkoutDigest: checkoutDigest(
                    shopifyCandidate.checkoutToken,
                  ),
                  jobId: job.id,
                  nextDueAt: new Date(deferred.dueAtMs).toISOString(),
                });
                throw new DelayedError();
              }
              if (deferred.kind === "superseded") {
                // The next generation owns the index. NEVER remove its aliases.
                logger.info(
                  "recovery.pending_candidate.shopify_verification_superseded",
                  {
                    shopId: shopifyCandidate.shopId,
                    jobId: job.id,
                    checkoutDigest: checkoutDigest(
                      shopifyCandidate.checkoutToken,
                    ),
                  },
                );
                return;
              }
              logger.info(
                "recovery.pending_candidate.shopify_verification_terminal",
                {
                  shopId: shopifyCandidate.shopId,
                  jobId: job.id,
                  checkoutDigest: checkoutDigest(
                    shopifyCandidate.checkoutToken,
                  ),
                  reason: deferred.kind,
                  verificationReason,
                  ...(lookupUnavailable
                    ? {
                        missingLookupFields:
                          missingShopifyLookupFields(shopifyCandidate),
                      }
                    : {}),
                },
              );
              if (deferred.kind === "order-completed") {
                materializationOutcome = "discarded-order-completed";
              } else if (lookupUnavailable) {
                materializationOutcome = "discarded-lookup-unavailable";
              }
            }

            let cleanupFailed = false;
            let cleanupError: unknown;
            try {
              // The candidate is no longer pending once it has matured: drop the
              // O(1) candidate lookup indexes regardless of the materialization
              // outcome (created, terminally discarded, or provider error).
              // Genuine deferrals have already returned without cleanup.
              await pendingRecoveryCandidateService.handleCandidateMatured(
                shopifyCandidate,
                job.id,
              );
            } catch (error) {
              cleanupFailed = true;
              cleanupError = error;
            }

            if (materializationFailed && cleanupFailed) {
              const primaryMessage =
                materializationError instanceof Error
                  ? materializationError.message
                  : String(materializationError);
              const cleanupMessage =
                cleanupError instanceof Error
                  ? cleanupError.message
                  : String(cleanupError);
              try {
                logger.error(
                  "recovery.pending_candidate.processing_cleanup_failed",
                  {
                    queue: PENDING_RECOVERY_CANDIDATE_QUEUE,
                    jobId:
                      typeof job.id === "string"
                        ? createHash("sha256").update(job.id).digest("hex")
                        : null,
                    attempt: job.attemptsMade + 1,
                    shopId:
                      typeof shopifyCandidate.shopId === "string"
                        ? shopifyCandidate.shopId
                        : null,
                    materializationError:
                      initialOutreachDiagnostic(materializationError),
                    cleanupError: initialOutreachDiagnostic(cleanupError),
                  },
                );
              } catch {
                // Preserve both failures and the established retry behavior if the sink throws.
              }
              throw new Error(
                `${primaryMessage}: candidate index cleanup failed: ${cleanupMessage}`,
                {
                  cause: new AggregateError(
                    [materializationError, cleanupError],
                    "Materialization and candidate cleanup failed",
                  ),
                },
              );
            }
            if (cleanupFailed) throw cleanupError;
            if (materializationFailed) throw materializationError;
            logger.info(
              "recovery.pending_candidate.materialization_completed",
              {
                shopId: shopifyCandidate.shopId,
                checkoutDigest: checkoutDigest(shopifyCandidate.checkoutToken),
                jobId:
                  typeof job.id === "string" &&
                  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(job.id)
                    ? job.id
                    : null,
                ...(materializationRecoveryId
                  ? { recoveryId: materializationRecoveryId }
                  : {}),
                outcome: materializationOutcome ?? "unclassified",
                candidateIndexCleanup: "completed",
              },
            );
            return;
          }
          default:
            throw new Error(`Unknown pending candidate job: ${job.name}`);
        }
      }),
    {
      connection: connectionRedis,
      telemetry: bullMQTelemetry,
    },
  );
  bindWorkerConcurrency(
    worker,
    backgroundRuntimeConfigService,
    "pendingRecoveryQueueGlobalConcurrency",
  );

  worker.on("failed", (job, error) => {
    // Job-level failures were already logged inside the Woo processor; this
    // event covers the pre-existing Shopify path without printing job payloads.
    if (
      job?.name !== EVALUATE_PENDING_RECOVERY_JOB ||
      (job.data as { source?: unknown } | undefined)?.source !== "woocommerce"
    ) {
      const sourceError = initialOutreachDiagnostic(error);
      logger.error("recovery.pending_candidate.job_failed", {
        queue: PENDING_RECOVERY_CANDIDATE_QUEUE,
        jobId: job?.id
          ? createHash("sha256").update(job.id).digest("hex")
          : null,
        attempt: job ? job.attemptsMade + 1 : null,
        shopId:
          typeof (job?.data as { shopId?: unknown } | undefined)?.shopId ===
          "string"
            ? (job!.data as { shopId: string }).shopId
            : null,
        errorName: sourceError.name,
        errorMessage: sourceError.message,
        sourceError,
      });
    }
  });
  worker.on("error", (error) => {
    const sourceError = initialOutreachDiagnostic(error);
    logger.error("recovery.pending_candidate.worker_error", {
      queue: PENDING_RECOVERY_CANDIDATE_QUEUE,
      errorName: sourceError.name,
      errorMessage: sourceError.message,
      sourceError,
    });
  });
  return worker;
}

function isSuppressionResumeEnqueueFailure(
  failedReason: string | undefined,
): boolean {
  return (
    isRetryMarker(failedReason, RECIPIENT_SUPPRESSION_RESUME_ENQUEUE_FAILED) ||
    isRetryMarker(failedReason, RECIPIENT_SUPPRESSION_ADMISSION_RETRY_REQUIRED)
  );
}

function isRetryMarker(
  failedReason: string | undefined,
  marker: string,
): boolean {
  return (
    typeof failedReason === "string" &&
    (failedReason === marker || failedReason.startsWith(`${marker}:`))
  );
}
