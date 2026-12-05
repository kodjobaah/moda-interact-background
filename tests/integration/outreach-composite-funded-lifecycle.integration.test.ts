import "dotenv/config";
import { randomInt, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Queue } from "bullmq";
import Redis from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RECOVERY_OUTREACH_FOLLOW_UP_QUEUE,
  createRecoveryOutreachFollowUpJobId,
} from "../../src/domain/recovery-outreach-follow-up.js";
import { RecoveryOutreachFinalizationService } from "../../src/services/checkout-recovery/recovery-outreach-finalization.service.js";
import { RecoverySenderPoolService } from "../../src/services/recovery-sender-pool/sender-pool.service.js";
import { RecoveryFollowUpPolicyService } from "../../src/services/recovery-conversation/recovery-follow-up-policy.service.js";
import { RecoveryAllowanceService } from "../../src/services/recovery-allowance/renewal.service.js";
import { recoveryOutreachAttemptService } from "../../src/services/recovery-outreach-attempt.service.js";
import { recoveryOutreachFollowUpService } from "../../src/services/recovery-outreach-follow-up.service.js";
import { recoveryBillingService } from "../../src/services/recovery-billing.service.js";
import { writeLocalStop } from "../../src/services/whatsapp-contact-opt-out/stop-writer.js";
import { startArch040BackgroundMocks } from "./fixtures/arch040-background-mocks.fixture.js";
import {
  seedCatalogue,
  type Catalogue,
} from "./fixtures/outreach-composite/catalogue.js";
import {
  platforms,
  recipient,
  seedCheckout,
} from "./fixtures/outreach-composite/checkout.js";
import {
  expectCredits,
  seedFunding,
  seedConsent,
  type LifecycleCheckout,
} from "./fixtures/outreach-lifecycle/authority.js";
import {
  injectLateInitialPermitFault,
  lateInitialPermitCases,
} from "./fixtures/outreach-lifecycle/late-initial-permit-fault.js";
import {
  lifecycleSender,
  prepareLifecycleTemplate,
  reserveCredit,
  type LifecycleTemplate,
} from "./fixtures/outreach-lifecycle/send.js";

const integration =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" ? describe : describe.skip;

/** Funded send-boundary integration, not an assertion that the checkout/maturity
 * workers have executed. The same recovery and real attempt/credit ledger are
 * used throughout initial + sequence-two claim + follow-up settlement. */
integration("Funded proactive outreach composite lifecycle", () => {
  let db: PrismaClient;
  let redis: Redis;
  let queue: Queue;
  let harness: Awaited<ReturnType<typeof startArch040BackgroundMocks>>;
  let catalogue: Catalogue;
  let sender: ReturnType<typeof lifecycleSender>;
  const accountId = BigInt(`0x${randomUUID().replaceAll("-", "")}`).toString();
  const poolPhone = String(randomInt(70_000_000_000_000, 80_000_000_000_000));
  const ownedJobs = new Set<string>();

  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL;
    const redisUrl = process.env.TEST_REDIS_URL;
    const loopback = (value: string) =>
      ["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname);
    if (
      !url ||
      !redisUrl ||
      process.env.DATABASE_URL !== url ||
      process.env.REDIS_URL !== redisUrl ||
      !loopback(url) ||
      !loopback(redisUrl) ||
      process.env.DEPLOYMENT_ENVIRONMENT_NAME !== "test"
    )
      throw new Error("Use the disposable integration runner");
    db = new PrismaClient({ datasourceUrl: url });
    redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
    queue = new Queue(RECOVERY_OUTREACH_FOLLOW_UP_QUEUE, { connection: redis });
    const configuration = await db.platformConfiguration.upsert({
      where: {
        environment_key: { environment: "test", key: "messaging.sender" },
      },
      create: {
        environment: "test",
        key: "messaging.sender",
        value: { fixture: true },
      },
      update: {},
    });
    harness = await startArch040BackgroundMocks({
      rowId: configuration.id,
      version: configuration.version,
      providerAccountId: accountId,
      standalonePhoneNumberId: "15550123457",
      pooledPhoneNumberId: poolPhone,
    });
    await db.whatsAppPoolSender.create({
      data: {
        providerPhoneNumberId: poolPhone,
        providerAccountId: accountId,
        allocationEnabled: true,
        verifiedAt: new Date(Date.now() - 60_000),
      },
    });
    catalogue = await seedCatalogue(db, accountId);
    sender = lifecycleSender(db, harness);
  }, 60_000);

  afterAll(async () => {
    try {
      for (const jobId of ownedJobs)
        await (await queue.getJob(jobId))?.remove();
      await catalogue?.close();
      // Consent receipts are append-only; do not delete their owners. The
      // integration runner destroys this disposable database after the run.
      if (db)
        await db.whatsAppPoolSender.updateMany({
          where: {
            providerPhoneNumberId: poolPhone,
            providerAccountId: accountId,
          },
          data: { allocationEnabled: false },
        });
    } finally {
      try {
        await recoveryOutreachFollowUpService.close();
        await queue?.close();
      } finally {
        try {
          await redis?.quit();
          await harness?.close();
        } finally {
          await db?.$disconnect();
        }
      }
    }
  }, 60_000);

  async function fixture(platform: (typeof platforms)[number], grant = true) {
    const f = await seedCheckout(
      db,
      catalogue,
      accountId,
      platform,
      "INITIAL",
      "NO_OFFER",
    );
    await seedFunding(db, f);
    const customerId = await seedConsent(db, f, grant);
    if (grant) {
      const allocation = await new RecoverySenderPoolService(db).allocate({
        conversationId: f.conversation.id,
        canonicalRecipient: recipient,
        initialAttemptId: f.attempt.id,
      });
      expect(allocation).toMatchObject({
        kind: "assigned",
        sender: {
          providerAccountId: accountId,
          providerPhoneNumberId: poolPhone,
        },
      });
    }
    return { f, customerId };
  }

  async function preflight(f: LifecycleCheckout) {
    return sender.consent.preflight({
      shopId: f.shop.id,
      recoveryId: f.recovery.id,
      recipient,
    });
  }

  async function expectProviderSend(
    f: LifecycleCheckout,
    attemptId: string,
    template: LifecycleTemplate,
    before: number,
  ) {
    const messages = await harness.whatsapp.waitForMessageCount(before + 1);
    expect(harness.requests).toHaveLength(before + 1);
    expect(messages[before]!.body).toMatchObject({
      type: "template",
      to: recipient,
      template: {
        name: template.prepared.providerTemplateName,
        language: { code: template.prepared.providerLanguageCode },
        components: template.prepared.template.components,
      },
    });
    const usage = await db.usageEvent.findUniqueOrThrow({
      where: { idempotencyKey: `recovery-outreach:${attemptId}` },
    });
    expect(usage).toMatchObject({
      shopId: f.shop.id,
      metric: "OUTBOUND_AUTOMATED_MESSAGE",
    });
    expect(Number(usage.quantity)).toBe(1);
    if (!usage.sourceId) throw new Error("Outbound usage has no message owner");
    const message = await db.conversationMessage.findUniqueOrThrow({
      where: { id: usage.sourceId },
    });
    expect(message.providerDispatchKey).not.toBeNull();
    expect(message).toMatchObject({
      conversationId: f.conversation.id,
      direction: "OUTBOUND",
      senderType: "AUTOMATION",
      status: "SENT",
      dispatchProviderPhoneNumberId: poolPhone,
    });
    expect(message.providerDispatchAdmittedAt).not.toBeNull();
    expect(message.providerMessageId).not.toBeNull();
    if (!message.sentAt) throw new Error("Expected confirmed message sentAt");
    expect(
      await db.conversationModerationAssessment.count({
        where: { conversationMessageId: message.id, decision: "ALLOW" },
      }),
    ).toBe(1);
    return { ...message, sentAt: message.sentAt };
  }

  async function expectPreProviderRefusal(f: LifecycleCheckout) {
    // A refused prepared send retains its exact failed message as audit
    // evidence. A null attempt link would not prove that the permit ran.
    const attempt = await db.recoveryOutreachAttempt.findUniqueOrThrow({
      where: { id: f.attempt.id },
    });
    expect(attempt).toMatchObject({
      status: "FAILED",
      failureCode: "PRE_PROVIDER_REFUSED",
      sentAt: null,
      followUpDueAt: null,
    });
    expect(attempt.closedAt).not.toBeNull();
    if (!attempt.outboundMessageId)
      throw new Error("Expected refused message lineage");
    const message = await db.conversationMessage.findUniqueOrThrow({
      where: { id: attempt.outboundMessageId },
    });
    expect(message).toMatchObject({
      conversationId: f.conversation.id,
      direction: "OUTBOUND",
      senderType: "AUTOMATION",
      status: "FAILED",
      providerDispatchKey: null,
      providerDispatchAdmittedAt: null,
      providerDispatchControlRevision: null,
      providerMessageId: null,
      sentAt: null,
      deliveredAt: null,
      readAt: null,
    });
    expect(
      await db.conversationModerationAssessment.count({
        where: { conversationMessageId: message.id, decision: "ALLOW" },
      }),
    ).toBe(1);
    expect(
      await sender.outbound.inspectInitialOutreachAdmission({
        shopId: f.shop.id,
        recoveryId: f.recovery.id,
        outreachAttemptId: attempt.id,
      }),
    ).toMatchObject({
      kind: "failed",
      disposition: "pre-permit-refused",
      message: { id: message.id },
    });
    expect(
      await db.usageEvent.count({
        where: { idempotencyKey: `recovery-outreach:${attempt.id}` },
      }),
    ).toBe(0);
  }

  it.each(
    platforms.flatMap((platform) =>
      (["none", "missing-product"] as const).map((fault) => ({
        platform,
        fault,
      })),
    ),
  )(
    "$platform commits exactly two logical outreach credits with $fault media",
    async ({ platform, fault }) => {
      const { f, customerId } = await fixture(platform);
      const finalizer = new RecoveryOutreachFinalizationService();
      const followUps = new RecoveryFollowUpPolicyService(db);
      const allowance = new RecoveryAllowanceService(db);
      const initialTemplate = await prepareLifecycleTemplate(
        db,
        f,
        f.request,
        fault,
      );
      await expectCredits(db, f.shop.id, 0, 0);
      const consent = await preflight(f);
      expect(consent.kind).toBe("allowed");
      const initialFunding = await reserveCredit(f, f.attempt.id);
      await expectCredits(db, f.shop.id, 1, 0);
      const before = harness.requests.length;
      const sent = await sender.send(
        f,
        customerId,
        f.attempt.id,
        "INITIAL",
        initialTemplate,
        initialFunding,
        consent,
      );
      expect(
        sent,
        `Initial outreach result: ${JSON.stringify(sent)}`,
      ).toMatchObject({
        kind: "admitted",
      });
      const initialMessage = await expectProviderSend(
        f,
        f.attempt.id,
        initialTemplate,
        before,
      );
      // Initial confirmation settlement is deliberately replayed; a replay must
      // not charge another credit or create a second physical message.
      const policy = { followUpEnabled: true, followUpDelayMinutes: 60 };
      ownedJobs.add(
        createRecoveryOutreachFollowUpJobId(
          { checkoutRecoveryId: f.recovery.id, sequence: 2 },
          new Date(initialMessage.sentAt.getTime() + 60 * 60_000),
        ),
      );
      for (let i = 0; i < 2; i++) {
        const attempt = await db.recoveryOutreachAttempt.findUniqueOrThrow({
          where: { id: f.attempt.id },
        });
        expect(
          await finalizer.finalizeConfirmedInitialOutreach({
            recovery: f.recovery,
            attempt,
            message: initialMessage,
            policy,
          }),
        ).toMatchObject({
          kind: "finalized",
          outboundMessageId: initialMessage.id,
        });
      }
      await expectCredits(db, f.shop.id, 0, 1);
      expect(
        await sender.send(
          f,
          customerId,
          f.attempt.id,
          "INITIAL",
          initialTemplate,
          initialFunding,
          consent,
        ),
      ).toMatchObject({ kind: "suppressed", reason: "duplicate" });
      expect(harness.requests).toHaveLength(before + 1);
      const initial = await db.recoveryOutreachAttempt.findUniqueOrThrow({
        where: { id: f.attempt.id },
      });
      expect(initial).toMatchObject({
        sequence: 1,
        status: "WAITING_FOR_RESPONSE",
        outboundMessageId: initialMessage.id,
      });
      if (!initial.followUpDueAt)
        throw new Error("Expected durable follow-up due time");
      expect(initial.followUpDueAt.getTime()).toBe(
        initialMessage.sentAt.getTime() + 60 * 60_000,
      );
      const jobId = createRecoveryOutreachFollowUpJobId(
        { checkoutRecoveryId: f.recovery.id, sequence: 2 },
        initial.followUpDueAt,
      );
      ownedJobs.add(jobId);
      expect((await queue.getJob(jobId))?.data).toMatchObject({
        checkoutRecoveryId: f.recovery.id,
        sequence: 2,
      });
      const claimInput = {
        recoveryId: f.recovery.id,
        initiator: "scheduled_no_response" as const,
        initiationKey: `scheduled-no-response:${f.recovery.id}`,
        recipient,
      };
      expect(
        await followUps.claimSequenceTwo({
          ...claimInput,
          now: new Date(initial.followUpDueAt.getTime() - 1),
        }),
      ).toMatchObject({ kind: "suppressed", reason: "follow-up-not-due" });
      // Advance only the claim's explicit policy clock. No real hour-long sleep,
      // no timestamp rewriting and no claim of worker/scheduler execution.
      const now = new Date(initial.followUpDueAt.getTime() + 1);
      const claims = await Promise.all([
        followUps.claimSequenceTwo({ ...claimInput, now }),
        followUps.claimSequenceTwo({ ...claimInput, now }),
      ]);
      expect(claims.map((result) => result.kind).sort()).toEqual([
        "claimed",
        "suppressed",
      ]);
      const claim = claims.find((result) => result.kind === "claimed");
      if (!claim || claim.kind !== "claimed")
        throw new Error("Expected exactly one follow-up claim");
      expect(claims).toContainEqual({
        kind: "suppressed",
        reason: "already-claimed",
      });
      const second = await db.recoveryOutreachAttempt.findUniqueOrThrow({
        where: { id: claim.attemptId },
      });
      // Reuse the actual claimed attempt and current basket, not a synthetic
      // sequence-two receipt or the initial attempt's image identity.
      const { outreachEvaluation: _initialEvaluation, ...followUpRequest } =
        f.request;
      const followUpTemplate = await prepareLifecycleTemplate(
        db,
        f,
        {
          ...followUpRequest,
          stage: "FOLLOW_UP",
          productImage: {
            ...f.request.productImage!,
            stage: "FOLLOW_UP",
            outreachAttemptId: second.id,
          },
        },
        fault,
      );
      expect(
        await recoveryOutreachAttemptService.markNoResponseIfWaiting(
          initial.id,
        ),
      ).toMatchObject({ count: 1 });
      const block = await allowance.beginFollowUp({
        shopId: f.shop.id,
        recoveryId: f.recovery.id,
        attemptId: second.id,
        limits: await allowance.limits(f.shop.id),
      });
      const followUpFunding = await reserveCredit(f, second.id);
      await allowance.attachFollowUp(block, followUpFunding.sourceKey);
      await expectCredits(db, f.shop.id, 1, 1);
      expect(
        await sender.send(
          f,
          customerId,
          second.id,
          "FOLLOW_UP",
          followUpTemplate,
          followUpFunding,
          await preflight(f),
        ),
      ).toMatchObject({ kind: "admitted" });
      const followUpMessage = await expectProviderSend(
        f,
        second.id,
        followUpTemplate,
        before + 1,
      );
      await finalizer.finalizeConfirmedOutreach({
        recovery: f.recovery,
        attempt: second,
        admission: followUpFunding,
        message: followUpMessage,
      });
      await expectCredits(db, f.shop.id, 0, 2);
      expect(
        await followUps.claimSequenceTwo({ ...claimInput, now }),
      ).toMatchObject({ kind: "suppressed", reason: "already-claimed" });
      const attempts = await db.recoveryOutreachAttempt.findMany({
        where: { checkoutRecoveryId: f.recovery.id },
        orderBy: { sequence: "asc" },
      });
      expect(
        attempts.map((a) => ({
          sequence: a.sequence,
          outboundMessageId: a.outboundMessageId,
        })),
      ).toEqual([
        { sequence: 1, outboundMessageId: initialMessage.id },
        { sequence: 2, outboundMessageId: followUpMessage.id },
      ]);
      expect(
        await db.conversationMessage.count({
          where: {
            conversationId: f.conversation.id,
            direction: "OUTBOUND",
            providerMessageId: { not: null },
          },
        }),
      ).toBe(2);
      expect(harness.requests).toHaveLength(before + 2);
      await expectCredits(db, f.shop.id, 0, 2);
    },
    90_000,
  );

  it.each(platforms)(
    "%s lacks verified consent and cannot pass the production preflight",
    async (platform) => {
      const { f } = await fixture(platform, false);
      const before = harness.requests.length;
      expect(await preflight(f)).toMatchObject({ kind: "denied" });
      await expectCredits(db, f.shop.id, 0, 0);
      expect(harness.requests).toHaveLength(before);
    },
    30_000,
  );

  it.each(lateInitialPermitCases)(
    "%s defers %s (%s) and resumes the same funded message when valid",
    async (platform, fault, reason) => {
      const { f, customerId } = await fixture(platform);
      const template = await prepareLifecycleTemplate(db, f, f.request, "none");
      const consent = await preflight(f);
      expect(consent.kind).toBe("allowed");
      const funding = await reserveCredit(f, f.attempt.id);
      await expectCredits(db, f.shop.id, 1, 0);
      const before = harness.requests.length;
      const restoreFault = await injectLateInitialPermitFault(
        db,
        f,
        poolPhone,
        fault,
      );
      try {
        expect(
          await sender.send(
            f,
            customerId,
            f.attempt.id,
            "INITIAL",
            template,
            funding,
            consent,
          ),
        ).toMatchObject({
          kind: "suppressed",
          reason,
          deliveryOutcome: {
            reasonCode: reason,
            stage: "final_permit",
            providerDispatchState: "NOT_DISPATCHED",
          },
        });
      } finally {
        await restoreFault();
      }
      const scope = {
        shopId: f.shop.id,
        recoveryId: f.recovery.id,
        outreachAttemptId: f.attempt.id,
      };
      const progress =
        await sender.outbound.inspectInitialOutreachAdmission(scope);
      expect(progress).toMatchObject({
        kind: "prepared",
        message: {
          status: "PENDING",
          providerDispatchKey: null,
          providerDispatchAdmittedAt: null,
          providerMessageId: null,
          sentAt: null,
        },
      });
      if (progress.kind !== "prepared")
        throw new Error("Expected recoverable preparation");
      expect(harness.requests).toHaveLength(before);
      expect(
        await db.conversationMessage.count({
          where: {
            conversationId: f.conversation.id,
            providerDispatchAdmittedAt: { not: null },
          },
        }),
      ).toBe(0);
      await expectCredits(db, f.shop.id, 1, 0);
      const reservation = await db.usageReservation.findUniqueOrThrow({
        where: { sourceKey: funding.sourceKey },
      });
      expect(reservation).toMatchObject({ status: "RESERVED" });
      // The authoritative evidence was restored in finally. Exercise the
      // real final permit with fresh consent and the exact original
      // message/funding identity; this is not a scheduler execution.
      expect(
        await sender.send(
          f,
          customerId,
          f.attempt.id,
          "INITIAL",
          template,
          funding,
          await preflight(f),
        ),
      ).toMatchObject({ kind: "admitted" });
      const message = await expectProviderSend(
        f,
        f.attempt.id,
        template,
        before,
      );
      expect(message.id).toBe(progress.message.id);
      const attempt = await db.recoveryOutreachAttempt.findUniqueOrThrow({
        where: { id: f.attempt.id },
      });
      const policy = { followUpEnabled: true, followUpDelayMinutes: 60 };
      ownedJobs.add(
        createRecoveryOutreachFollowUpJobId(
          { checkoutRecoveryId: f.recovery.id, sequence: 2 },
          new Date(message.sentAt.getTime() + 60 * 60_000),
        ),
      );
      const finalizer = new RecoveryOutreachFinalizationService();
      expect(
        await finalizer.finalizeConfirmedInitialOutreach({
          recovery: f.recovery,
          attempt,
          message,
          policy,
        }),
      ).toMatchObject({ kind: "finalized", outboundMessageId: message.id });
      await expectCredits(db, f.shop.id, 0, 1);
      expect(
        await db.usageReservation.findUniqueOrThrow({
          where: { sourceKey: funding.sourceKey },
        }),
      ).toMatchObject({ id: reservation.id, status: "COMMITTED" });
      expect(
        await db.usageReservation.count({ where: { shopId: f.shop.id } }),
      ).toBe(1);
      expect(
        await db.recoveryOutreachAttempt.count({
          where: { checkoutRecoveryId: f.recovery.id },
        }),
      ).toBe(1);
      expect(
        await db.conversationMessage.count({
          where: { conversationId: f.conversation.id, direction: "OUTBOUND" },
        }),
      ).toBe(1);
      expect(
        await sender.send(
          f,
          customerId,
          f.attempt.id,
          "INITIAL",
          template,
          funding,
          await preflight(f),
        ),
      ).toMatchObject({ kind: "suppressed", reason: "duplicate" });
      expect(harness.requests).toHaveLength(before + 1);
    },
    60_000,
  );

  it.each(platforms)(
    "%s STOP after preparation and reservation prevents dispatch and releases unspent credit",
    async (platform) => {
      const { f, customerId } = await fixture(platform);
      const template = await prepareLifecycleTemplate(db, f, f.request, "none");
      const consent = await preflight(f);
      expect(consent.kind).toBe("allowed");
      const funding = await reserveCredit(f, f.attempt.id);
      await expectCredits(db, f.shop.id, 1, 0);
      await writeLocalStop(db, {
        canonical: recipient,
        shopId: f.shop.id,
        eventId: randomUUID(),
        at: new Date(),
      });
      expect(await preflight(f)).toMatchObject({ kind: "denied" });
      const before = harness.requests.length;
      const result = await sender.send(
        f,
        customerId,
        f.attempt.id,
        "INITIAL",
        template,
        funding,
        consent,
      );
      expect(result).toMatchObject({
        kind: "suppressed",
        reason: "conversation-invalid",
      });
      expect(harness.requests).toHaveLength(before);
      expect(
        await db.conversationMessage.count({
          where: {
            conversationId: f.conversation.id,
            providerDispatchAdmittedAt: { not: null },
          },
        }),
      ).toBe(0);
      // The worker owns compensation on a confirmed pre-provider denial. This
      // boundary driver invokes the same production release service explicitly.
      await recoveryBillingService.releaseBeforeProvider(funding);
      await expectCredits(db, f.shop.id, 0, 0);
      expect(
        await db.usageReservation.findUniqueOrThrow({
          where: { sourceKey: funding.sourceKey },
        }),
      ).toMatchObject({ status: "RELEASED" });
      await expectPreProviderRefusal(f);
    },
    60_000,
  );
});
