import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionRedis } from "../../src/lib/redis.js";
import {
  admitInitialOutreach,
  hasInitialOutreachAdmission,
} from "../../src/services/initial-outreach-gate.service.js";
import {
  closeManualRecoveryApprovalQueue,
  enqueueApprovedRecoveries,
  reopenFailedManualApprovals,
} from "../../src/services/manual-recovery-approval-queue.js";
import { moderationAssessmentService } from "../../src/services/conversation-moderation/moderation-assessment.service.js";
import { outboundWhatsAppAdmissionService } from "../../src/services/outbound-whatsapp-admission.service.js";
import { whatsAppService } from "../../src/services/whatsapp.service.js";
import { createWooRecoveryRuntime } from "../../src/services/woocommerce-recovery/woo-recovery-composition.js";
import {
  WooInitialDispatchQueue,
  wooInitialDispatchJobId,
} from "../../src/services/woocommerce-recovery/woo-initial-dispatch.queue.js";
import { createPendingRecoveryCandidateWorker } from "../../src/workers/pending-recovery-candidate.worker.js";
import { allowModerationFixture } from "./fixtures/arch040-allow-moderation.fixture.js";
import {
  createWooOutreachFixture,
  mockWooOutreachSenderConfiguration,
} from "./fixtures/arch048-woo-outreach.fixture.js";
import { WOO_TEST_SENDER_WABA } from "./fixtures/woo-approved-initial-template.fixture.js";
import { mockWooOutreachCatalogue } from "./fixtures/woo-outreach-catalogue.fixture.js";

vi.mock("../../src/runtime/background-runtime-config.js", () => ({
  backgroundRuntimeConfigService: {
    current: () => ({ version: 1, pendingRecoveryQueueGlobalConcurrency: 1 }),
    subscribe: () => () => undefined,
  },
}));

describe.runIf(
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" &&
    Boolean(process.env.TEST_DATABASE_URL && process.env.TEST_REDIS_URL),
)("WooCommerce manual recovery release", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("reopens a failed approval and sends one initial message after merchant retry with automatic recovery off", async () => {
    const fixture = await createWooOutreachFixture();
    const { db, shopId, recoveryId } = fixture;
    const runtime = createWooRecoveryRuntime("moda-recovery-worker");
    const queue = new WooInitialDispatchQueue();
    let worker:
      ReturnType<typeof createPendingRecoveryCandidateWorker> | undefined;
    try {
      const catalogueReads = mockWooOutreachCatalogue();
      mockWooOutreachSenderConfiguration(fixture.senderConfiguration);
      vi.spyOn(
        outboundWhatsAppAdmissionService,
        "getProviderAccountId",
      ).mockResolvedValue(WOO_TEST_SENDER_WABA);
      vi.spyOn(whatsAppService, "getProviderAccountId").mockResolvedValue(
        WOO_TEST_SENDER_WABA,
      );
      const send = vi
        .spyOn(whatsAppService, "sendWhatsAppTemplate")
        .mockResolvedValue({ providerMessageId: "wamid-woo-manual-approval" });
      const moderation = allowModerationFixture();
      vi.spyOn(moderationAssessmentService, "assessText").mockImplementation(
        moderation.assessText,
      );
      vi.spyOn(
        moderationAssessmentService,
        "requireCurrentAllowance",
      ).mockImplementation(moderation.requireCurrentAllowance);

      await db.$executeRaw`
        UPDATE commerce."Shop"
        SET "manualRecoveryApproval" = true, "onboardingCompleted" = true
        WHERE id = ${shopId}
      `;
      const feature = await db.feature.update({
        where: { key: "checkout_recovery" },
        data: { activationMode: "MERCHANT_OPT_IN" },
      });
      await db.shopFeaturePreference.upsert({
        where: { shopId_featureId: { shopId, featureId: feature.id } },
        create: { shopId, featureId: feature.id, enabled: false },
        update: { enabled: false },
      });

      await expect(
        fixture.service.enqueueInitial(recoveryId),
      ).resolves.toMatchObject({ kind: "queued" });
      const attempt = await db.recoveryOutreachAttempt.findFirstOrThrow({
        where: { checkoutRecoveryId: recoveryId, sequence: 1 },
      });
      await queue.initial(recoveryId, attempt.id);
      worker = createPendingRecoveryCandidateWorker(runtime.orchestrator);
      await worker.waitUntilReady();

      async function readRecovery() {
        const [recovery] = await db.$queryRaw<
          {
            status: string;
            manualApprovalRequestedAt: Date | null;
            manualApprovalGrantedAt: Date | null;
            manualApprovalQueuedAt: Date | null;
          }[]
        >`
          SELECT status::text AS status,
            "manualApprovalRequestedAt", "manualApprovalGrantedAt", "manualApprovalQueuedAt"
          FROM commerce."CheckoutRecovery"
          WHERE id = ${recoveryId}
        `;
        return recovery;
      }
      await expect
        .poll(
          async () => ({
            recovery: await readRecovery(),
            job: await queue.state(recoveryId, attempt.id),
          }),
          { timeout: 20_000 },
        )
        .toMatchObject({
          recovery: {
            status: "DETECTED",
            manualApprovalRequestedAt: expect.any(Date),
            manualApprovalGrantedAt: null,
          },
          job: null,
        });
      expect(send).not.toHaveBeenCalled();

      // Persist the same approval handoff as the merchant API. The production
      // publisher and worker own all processing after this database write.
      async function approveFromQueue() {
        const [approval] = await db.$queryRaw<{ approvedAt: Date }[]>`
          UPDATE commerce."CheckoutRecovery"
          SET "manualApprovalGrantedAt" = CURRENT_TIMESTAMP
          WHERE id = ${recoveryId} AND status = 'DETECTED'
            AND "manualApprovalRequestedAt" IS NOT NULL
            AND "manualApprovalGrantedAt" IS NULL
          RETURNING "manualApprovalGrantedAt" AS "approvedAt"
        `;
        if (!approval) throw new Error("Manual recovery approval was not recorded");
        await enqueueApprovedRecoveries(5);
        return approval.approvedAt.getTime();
      }

      const approvalScope = {
        recoveryId,
        shopId,
        outreachAttemptId: attempt.id,
      };
      const dispatch = runtime.orchestrator.onInitialDispatch.bind(
        runtime.orchestrator,
      );
      const failBeforeSending = vi
        .spyOn(runtime.orchestrator, "onInitialDispatch")
        .mockImplementation(async () => {
          expect(await admitInitialOutreach(approvalScope)).toBe("admitted");
          throw new Error("fixture product lookup was denied");
        });

      const firstApproval = await approveFromQueue();
      await expect
        .poll(() => queue.state(recoveryId, attempt.id, firstApproval), {
          timeout: 20_000,
        })
        .toBe("failed");
      // The worker's clock can lag Postgres. Shift only the retained failure
      // timestamp so the approval and queue timestamps remain valid in SQL.
      const failedJobId = wooInitialDispatchJobId({
        source: "woocommerce",
        recoveryId,
        attemptId: attempt.id,
        approvedAtMs: firstApproval,
      });
      const finishedOn = firstApproval - 60_000;
      const failedJobKey = worker.toKey(failedJobId);
      expect(await connectionRedis.hset(failedJobKey, "finishedOn", finishedOn)).toBe(0);
      expect(await connectionRedis.hget(failedJobKey, "finishedOn")).toBe(String(finishedOn));
      expect(send).not.toHaveBeenCalled();
      expect(await hasInitialOutreachAdmission(approvalScope)).toBe(true);

      await reopenFailedManualApprovals(5);
      expect(await readRecovery()).toMatchObject({
        status: "DETECTED",
        manualApprovalRequestedAt: expect.any(Date),
        manualApprovalGrantedAt: null,
        manualApprovalQueuedAt: null,
      });
      expect(await hasInitialOutreachAdmission(approvalScope)).toBe(false);
      expect(await admitInitialOutreach(approvalScope)).toBe(
        "awaiting-approval",
      );
      await enqueueApprovedRecoveries(5);
      expect(send).not.toHaveBeenCalled();

      failBeforeSending.mockImplementation(dispatch);
      catalogueReads.mockResolvedValue({
        contractVersion: "commerce.v1",
        status: "ERROR",
        code: "DENIED",
        retryable: false,
      });
      await approveFromQueue();
      await expect.poll(readRecovery, { timeout: 20_000 }).toMatchObject({
        status: "MESSAGE_SENT",
        manualApprovalQueuedAt: expect.any(Date),
      });

      await expect(
        runtime.orchestrator.onInitialDispatch(recoveryId, attempt.id),
      ).resolves.toMatchObject({ kind: "already-initialized" });
      await enqueueApprovedRecoveries(5);
      expect(catalogueReads).toHaveBeenCalled();
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          languageCode: expect.any(String),
        }),
      );
      const attempts = await db.recoveryOutreachAttempt.findMany({
        where: { checkoutRecoveryId: recoveryId },
      });
      expect(attempts).toMatchObject([
        {
          id: attempt.id,
          sequence: 1,
          status: "WAITING_FOR_RESPONSE",
          followUpDueAt: null,
        },
      ]);
      expect(
        await db.conversationMessage.findMany({
          where: {
            conversation: { checkoutRecoveryId: recoveryId },
            direction: "OUTBOUND",
          },
          select: { providerMessageId: true, status: true },
        }),
      ).toEqual([
        { providerMessageId: "wamid-woo-manual-approval", status: "SENT" },
      ]);
      expect(
        await db.$queryRaw`
        SELECT "manualRecoveryApproval"
        FROM commerce."Shop" WHERE id = ${shopId}
      `,
      ).toEqual([{ manualRecoveryApproval: true }]);
      expect(
        await db.shopFeaturePreference.findUniqueOrThrow({
          where: { shopId_featureId: { shopId, featureId: feature.id } },
        }),
      ).toMatchObject({ enabled: false });
    } finally {
      await worker?.close();
      await Promise.all([
        closeManualRecoveryApprovalQueue(),
        runtime.close(),
        queue.close(),
      ]);
      await fixture.cleanup();
      await connectionRedis.quit();
    }
  }, 90_000);
});
