import { Queue } from "bullmq";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { resolveDeploymentEnvironmentName } from "../runtime/deployment-environment.js";
import {
  readWooCouponPolicy,
  readDeliveryContinuityPolicy,
} from "../services/platform-configuration/consumers.js";
import prisma from "../lib/db.js";
import { startReadyWorkerProcess } from "../runtime/readiness.js";
import { closeWorkerObservability } from "../runtime/observability.js";
import { connectionRedis } from "../lib/redis.js";
import { startQueuePerformanceTelemetry } from "../observability/queue-performance.js";
import { backgroundRuntimeConfigService } from "../runtime/background-runtime-config.js";
import { backgroundRuntimeLeaseService } from "../runtime/background-runtime-lease.js";
import { startDynamicLeasedScheduler } from "../runtime/dynamic-leased-scheduler.js";
import { startQueueConcurrencyController } from "../runtime/queue-concurrency-controller.js";
import { initialOutreachDiagnostic } from "../services/recovery-delivery-retry/error-diagnostic.js";
import { TerminalInitialFundingCleanup } from "../services/recovery-billing/terminal-initial-funding.js";
import { ScheduledFollowUpRetryReconciliationService } from "../services/recovery-delivery-retry/follow-up-reconciliation.js";
import { retryWorkerEnabled } from "../services/recovery-delivery-retry/sweep.js";
import { checkoutRecoveryExpiryService } from "../services/checkout-recovery-expiry.service.js";
import {
  WebhookReplay,
  shopifyWebhookReplayQueues,
  whatsappWebhookReplayQueue,
} from "../events/webhook-replay.js";
import {
  WooCouponDispatcherService,
  WOO_COUPON_SYNC_QUEUE_NAME,
} from "../services/woo-coupon-dispatcher.service.js";

const wooDispatchLogger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

void startReadyWorkerProcess({
  serviceName: "moda-recovery-worker",
  loadWorkerProcess: async () => {
    await backgroundRuntimeConfigService.start();
    const [
      { closeWorkerResources },
      { createPendingRecoveryCandidateWorker },
      { createRecoveryCapacityResumeWorker },
      { createRecoveryOutreachFollowUpWorker },
      { createShopifyDiscountSyncWorker },
      { createWooCouponSyncWorker },
      { recoveryCapacityResumeService },
      { recoveryOutreachFollowUpService },
    ] = await Promise.all([
      import("./resources.js"),
      import("../workers/pending-recovery-candidate.worker.js"),
      import("../workers/recovery-capacity-resume.worker.js"),
      import("../workers/recovery-outreach-follow-up.worker.js"),
      import("../workers/shopify-discount-sync.worker.js"),
      import("../workers/woo-coupon-sync.worker.js"),
      import("../services/recovery-capacity-resume.service.js"),
      import("../services/recovery-outreach-follow-up.service.js"),
    ]);
    const { createWooRecoveryRuntime } =
      await import("../services/woocommerce-recovery/woo-recovery-composition.js");
    const wooRecovery = createWooRecoveryRuntime("moda-recovery-worker");
    const pendingRecoveryCandidateWorker = createPendingRecoveryCandidateWorker(
      wooRecovery.orchestrator,
    );
    const recoveryCapacityResumeWorker = createRecoveryCapacityResumeWorker();
    const recoveryOutreachFollowUpWorker =
      createRecoveryOutreachFollowUpWorker();
    const shopifyDiscountSyncWorker = createShopifyDiscountSyncWorker();
    const wooCouponSyncWorker = createWooCouponSyncWorker(
      undefined,
      (await readWooCouponPolicy()).workerConcurrency,
    );
    const wooCouponSyncQueue = new Queue(WOO_COUPON_SYNC_QUEUE_NAME, {
      connection: connectionRedis,
    });
    const stopQueueConcurrencyController =
      await startQueueConcurrencyController({
        config: backgroundRuntimeConfigService,
        lease: backgroundRuntimeLeaseService,
      });

    // ARCH-049: independent durable ShopBrand JSONB sweep; no BullMQ wake required.
    const { startShopBrandMediaReconciler } =
      await import("../services/shop-brand-media-orchestration/runner.js");
    const stopShopBrandMediaReconciler = await startShopBrandMediaReconciler();
    const { startShopifyShopNameSync } =
      await import("../services/shopify-shop-name/runner.js");
    const stopShopifyShopNameSync = await startShopifyShopNameSync();
    const { startShopifyBrandSourceSync } =
      await import("../services/shop-brand-media-shopify/runner.js");
    const stopShopifyBrandSourceSync = await startShopifyBrandSourceSync();

    const { startManualRecoveryApprovalPublisher } =
      await import("../services/manual-recovery-approval-queue.js");
    const stopManualRecoveryApprovalPublisher = startManualRecoveryApprovalPublisher((error) => {
      wooDispatchLogger.error("recovery.manual_approval.publish_failed", {
        sourceError: initialOutreachDiagnostic(error),
      });
    });
    const { processAdminRecoveryRepairs } =
      await import("../services/recovery-billing/admin-recovery-repair.js");
    const { WooInitialDispatchQueue } =
      await import("../services/woocommerce-recovery/woo-initial-dispatch.queue.js");
    const adminRecoveryRepairQueue = new WooInitialDispatchQueue();
    const terminalFundingCleanup = new TerminalInitialFundingCleanup(
      prisma,
      wooDispatchLogger,
    );
    const followUpFundingCleanup =
      new ScheduledFollowUpRetryReconciliationService(
        prisma,
        undefined,
        wooDispatchLogger,
      );
    const { ScheduledFollowUpJobRepair } =
      await import("../services/checkout-recovery/scheduled-follow-up-job-repair.js");
    const followUpJobRepair = new ScheduledFollowUpJobRepair();
    const webhookReplayQueues = [
      ...shopifyWebhookReplayQueues,
      whatsappWebhookReplayQueue,
    ].map((name) => new Queue<unknown>(name, { connection: connectionRedis }));
    const webhookReplay = new WebhookReplay(
      webhookReplayQueues,
      wooDispatchLogger,
    );
    let followUpFundingCursor: string | undefined;
    const stopRepairScheduler = await startDynamicLeasedScheduler({
      config: backgroundRuntimeConfigService,
      lease: backgroundRuntimeLeaseService,
      leaseName: "RECOVERY_CAPACITY_REPAIR",
      intervalMs: 5 * 60 * 1000,
      runImmediately: true,
      getIntervalMs: (runtimeConfig) =>
        runtimeConfig.recoveryRepairIntervalSeconds * 1000,
      run: async (runtimeConfig) => {
        try {
          await processAdminRecoveryRepairs(adminRecoveryRepairQueue, (error, recoveryId) => {
            wooDispatchLogger.error("recovery.admin_repair.failed", {
              recoveryId,
              sourceError: initialOutreachDiagnostic(error),
            });
          });
        } catch (error) {
          wooDispatchLogger.error("recovery.admin_repair.scan_failed", {
            sourceError: initialOutreachDiagnostic(error),
          });
        }
        // Same leased repair cycle, no additional scheduler or queue. A failed
        // discovery pass must not prevent the existing funding cleanup.
        const policy = await readDeliveryContinuityPolicy().catch((error) => {
          wooDispatchLogger.error(
            "recovery.delivery_continuity_policy.read_failed",
            {
              sourceError: initialOutreachDiagnostic(error),
            },
          );
          return undefined;
        });
        await webhookReplay.runPage(
          runtimeConfig.recoveryRepairShopBatchSize,
          policy?.inboundReplyMaxDelayedRetries,
        );
        try {
          if (policy) {
            const result = await followUpJobRepair.runPage({
              limit: Math.min(
                runtimeConfig.recoveryRepairShopBatchSize,
                policy.scheduledFollowUpRepairBatchSize,
              ),
              checkoutRecoveryLifetimeDays:
                runtimeConfig.checkoutRecoveryLifetimeDays,
            });
            wooDispatchLogger.info(
              "recovery.follow_up.job_repair_page",
              result,
            );
          }
        } catch (error) {
          wooDispatchLogger.error("recovery.follow_up.job_repair_page_failed", {
            sourceError: initialOutreachDiagnostic(error),
          });
        }
        await recoveryCapacityResumeService.repair(runtimeConfig);
        await terminalFundingCleanup.runPage();
        // Disabling retry execution must not disable settlement or unused
        // funding cleanup. The enabled retry sweep already owns this scan.
        if (
          !retryWorkerEnabled(process.env.MODA_RECOVERY_DELIVERY_RETRY_ENABLED)
        ) {
          const page = await followUpFundingCleanup.reconcilePage({
            limit: 50,
            ...(followUpFundingCursor
              ? { afterId: followUpFundingCursor }
              : {}),
          });
          followUpFundingCursor = page.next ?? undefined;
        }
      },
      onError: (error) => {
        wooDispatchLogger.error("recovery.capacity_repair.failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          error,
        });
      },
    });
    const stopExpiryScheduler = await startDynamicLeasedScheduler({
      config: backgroundRuntimeConfigService,
      lease: backgroundRuntimeLeaseService,
      leaseName: "CHECKOUT_RECOVERY_EXPIRY",
      intervalMs: 60 * 60 * 1000,
      runImmediately: true,
      run: async (runtimeConfig) => {
        await checkoutRecoveryExpiryService.expireInactive(runtimeConfig);
      },
      onError: (error) => {
        wooDispatchLogger.error("recovery.expiry.failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          error,
        });
      },
    });

    // All replicas attempt this tick, but only the PostgreSQL lease holder
    // discovers and dispatches due shops. Never run provider I/O under this lease.
    const stopWooCouponDispatcher = await startDynamicLeasedScheduler({
      config: backgroundRuntimeConfigService,
      lease: backgroundRuntimeLeaseService,
      leaseName: "WOO_COUPON_SYNC_DISPATCH",
      intervalMs: 60_000,
      runImmediately: true,
      run: async () => {
        // The dispatcher is re-created with current policy on every lease cycle.
        const cycle = await readWooCouponPolicy();
        await new WooCouponDispatcherService(
          prisma,
          wooCouponSyncQueue,
          cycle,
        ).dispatch(cycle.dispatchBatchSize);
      },
      onError: (error) => {
        wooDispatchLogger.error("woo.coupon_sync.dispatch_failed", {
          reason: "dispatch_error",
          errorMessage: error instanceof Error ? error.message : String(error),
          error,
        });
      },
    });

    const { createRecoveryDeliveryRetryWorker } =
      await import("../workers/recovery-delivery-retry.worker.js");
    const recoveryDeliveryRetryWorker = createRecoveryDeliveryRetryWorker();

    const closeQueuePerformanceTelemetry = startQueuePerformanceTelemetry({
      connection: connectionRedis,
      queueNames: [
        "pending-recovery-candidates",
        "recovery-capacity-resume",
        "recovery-outreach-follow-up",
        "shopify-discount-sync",
        WOO_COUPON_SYNC_QUEUE_NAME,
      ],
    });

    return {
      workers: [
        pendingRecoveryCandidateWorker,
        recoveryCapacityResumeWorker,
        recoveryOutreachFollowUpWorker,
        shopifyDiscountSyncWorker,
        wooCouponSyncWorker,
        ...(recoveryDeliveryRetryWorker ? [recoveryDeliveryRetryWorker] : []),
      ],
      // startWorkerProcess closes workers first. Then stop producers before
      // closing their queue, and only then disconnect shared Redis/Postgres.
      closeResources: [
        async () => {
          const stopFunctions = [
            stopQueueConcurrencyController,
            wooRecovery.close,
            stopRepairScheduler,
            stopExpiryScheduler,
            stopWooCouponDispatcher,
            stopShopBrandMediaReconciler,
            stopShopifyShopNameSync,
            stopShopifyBrandSourceSync,
            closeWorkerObservability,
            () => backgroundRuntimeConfigService.close(),
            () => recoveryCapacityResumeService.close(),
            () => stopManualRecoveryApprovalPublisher(),
            () => recoveryOutreachFollowUpService.close(),
            closeQueuePerformanceTelemetry,
          ];
          const stopResults = await Promise.allSettled(
            stopFunctions.map((stop) => stop()),
          );
          const queueResults = await Promise.allSettled([
            wooCouponSyncQueue.close(),
            adminRecoveryRepairQueue.close(),
            ...webhookReplayQueues.map((queue) => queue.close()),
          ]);
          const connectionResults = await Promise.allSettled(
            closeWorkerResources.map((close) => close()),
          );
          const results: PromiseSettledResult<unknown>[] = [
            ...stopResults,
            ...queueResults,
            ...connectionResults,
          ];
          const failures = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (failures.length > 0)
            throw new AggregateError(
              failures,
              "Recovery resources failed to close",
            );
        },
      ],
    };
  },
}).catch(reportReadinessFailure);

async function reportReadinessFailure(error: unknown): Promise<void> {
  console.error("worker readiness failed", error);
  await closeWorkerObservability();
  process.exitCode = 1;
}
