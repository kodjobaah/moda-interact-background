import { DelayedError, Worker } from "bullmq";
import { readDeliveryContinuityPolicy } from "../services/platform-configuration/consumers.js";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { resolveDeploymentEnvironmentName } from "../runtime/deployment-environment.js";
import { createBullMQTelemetry } from "@modainteract/moda-interact-shared/observability/bullmq";
import {
  RECOVERY_OUTREACH_FOLLOW_UP_JOB,
  RECOVERY_OUTREACH_FOLLOW_UP_QUEUE,
  type RecoveryOutreachFollowUpJob,
} from "../domain/recovery-outreach-follow-up.js";
import { connectionRedis } from "../lib/redis.js";
import { checkoutRecoveryService } from "../services/checkout-recovery.service.js";
import { backgroundRuntimeConfigService } from "../runtime/background-runtime-config.js";
import { bindWorkerConcurrency } from "../runtime/queue-concurrency-controller.js";

const telemetry = createBullMQTelemetry({
  serviceName: "moda-recovery-worker",
  enableMetrics: false,
});

const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

export function createRecoveryOutreachFollowUpWorker() {
  const worker = new Worker<RecoveryOutreachFollowUpJob>(
    RECOVERY_OUTREACH_FOLLOW_UP_QUEUE,
    async (job, token) => {
      if (job.name !== RECOVERY_OUTREACH_FOLLOW_UP_JOB)
        throw new Error(`Unknown recovery follow-up job: ${job.name}`);
      const result =
        await checkoutRecoveryService.processRecoveryOutreachFollowUp(
          job.data.checkoutRecoveryId,
        );
      if (result.kind === "follow-up-deferred") {
        const policy = await readDeliveryContinuityPolicy();
        const dueAtMs = Math.max(
          result.dueAtMs,
          Date.now() + policy.scheduledFollowUpMinimumQueueDelayMs,
        );
        await job.moveToDelayed(dueAtMs, token);
        logger.info("recovery.follow_up.deferred", {
          recoveryId: job.data.checkoutRecoveryId,
          stage: result.stage,
          reason: result.reason,
          nextDueAt: new Date(dueAtMs).toISOString(),
        });
        throw new DelayedError();
      }
      return result;
    },
    { connection: connectionRedis, telemetry },
  );
  bindWorkerConcurrency(
    worker,
    backgroundRuntimeConfigService,
    "pendingRecoveryQueueGlobalConcurrency",
  );
  worker.on("failed", (job, error) =>
    console.error(`Recovery follow-up job ${job?.id} failed`, error),
  );
  return worker;
}
