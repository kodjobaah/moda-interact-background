import { resolveLiveBudget } from "../commerce/live-budget.js";
import { resolveCommerceEnvironment } from "../commerce/model-environment.js";
import { canProcessConversation } from "../services/recovery-sender-pool/inbound-authority.js";
import {
  AiFailureFallbackService,
  withGenerationBudget,
} from "../services/ai-failure-fallback.js";
import {
  bindMultipartQueue,
  recoveryMultipartEngine,
  processMultipartStatus,
  MULTIPART_CONTINUATION_JOB,
} from "../services/recovery-multipart/runtime.js";
import { DelayedError, Queue, Worker } from "bullmq";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { createBullMQTelemetry } from "@modainteract/moda-interact-shared/observability/bullmq";
import { observeConversationTurn } from "@modainteract/moda-interact-shared/observability/genai";
import { safeParseNormalizedWhatsAppInboundMessage } from "@modainteract/moda-interact-shared/whatsapp";
import {
  META_TEMPLATE_STATUS_JOB,
  type MetaTemplateStatusObservationV2,
} from "@modainteract/moda-interact-shared/whatsapp-template-events";

import { readDeliveryContinuityPolicy } from "../services/platform-configuration/consumers.js";
import { connectionRedis } from "../lib/redis.js";
import type { WhatsAppInboundEvent } from "../integration/whatsapp/types.js";
import prisma from "../lib/db.js";
import {
  processRoutedInboundMessage,
  RetryableInboundReplyError,
} from "../services/whatsapp-inbound-processing.service.js";
import { observeWorkerJob } from "../observability/worker-metrics.js";

import { runCommerceAgent } from "../agents/commerce.agent.js";
import type { RecoveryAgentContext } from "../agents/types.js";
import { checkoutRecoveryService } from "../services/checkout-recovery.service.js";
import { conversationService } from "../services/conversation.service.js";
import { moderationTurnGate } from "../services/conversation-moderation/moderation-turn-gate.js";
import { AiTurnOwnershipService } from "../services/recovery-conversation/ai-turn-ownership.service.js";
import { ConversationWrapperService } from "../services/conversation-wrappers/service.js";
import { inboundWhatsAppAbuseAdmissionService } from "../services/inbound-whatsapp-abuse-admission.service.js";
import { outboundWhatsAppAdmissionService } from "../services/outbound-whatsapp-admission.service.js";
import { whatsappProviderStatusService } from "../services/whatsapp-provider-status.service.js";
import { processTemplateStatusJob } from "../services/meta-template-management/status-job.js";
import { shopExecutionEligibilityService } from "../services/shop-execution-eligibility.service.js";
import {
  ConversationTurnProcessor,
  type ConversationTurnJob,
} from "../services/conversation-turn-processor.service.js";
import { backgroundRuntimeConfigService } from "../runtime/background-runtime-config.js";
import { bindWorkerConcurrency } from "../runtime/queue-concurrency-controller.js";
import { resolveDeploymentEnvironmentName } from "../runtime/deployment-environment.js";
import {
  evaluateRecoveryRecipientOwnership,
  recoveryRecipientAttemptsSelect,
  recoveryRecipientCustomerSelect,
} from "../services/recovery-recipient-ownership.js";

const logger = createLogger({
  serviceName: "moda-messaging-worker",
  environment: resolveDeploymentEnvironmentName(),
});

const bullMQTelemetry = createBullMQTelemetry({
  serviceName: "moda-messaging-worker",
  enableMetrics: false,
});
const workerMetricDefinition = {
  workerName: "whatsapp",
  queueName: "whatsapp-events",
  jobNames: [
    "message-received",
    "message-status",
    "process-conversation-turn",
    META_TEMPLATE_STATUS_JOB,
    MULTIPART_CONTINUATION_JOB,
  ],
} as const;
const conversationTurnObservation = {
  mapException: () => ({
    name: "InboundTurnError",
    message: "Inbound conversation turn failed",
  }),
} as const;

export const whatsappQueue = new Queue("whatsapp-events", {
  connection: connectionRedis,
});

bindMultipartQueue(whatsappQueue);

const conversationTurnProcessor = new ConversationTurnProcessor<
  RecoveryAgentContext,
  Awaited<ReturnType<typeof runCommerceAgent>>
>({
  queue: whatsappQueue,
  currentRouteActive: (id) => canProcessConversation(prisma, id),
  conversation: conversationService,
  moderation: moderationTurnGate,
  ownership: new AiTurnOwnershipService(),
  admission: outboundWhatsAppAdmissionService,
  abuseAdmission: inboundWhatsAppAbuseAdmissionService,
  loadTurn: loadConversationTurn,
  resolveAgentBudget: (input) =>
    resolveLiveBudget({
      ...input,
      db: prisma,
      environment: resolveCommerceEnvironment(),
    }),
  runAgent: (context, { lease, deadlineAt, resolvedBudget }) =>
    deadlineAt === undefined
      ? runCommerceAgent(context, { turnLease: lease })
      : withGenerationBudget(deadlineAt, (signal) =>
          runCommerceAgent(context, {
            signal,
            turnLease: lease,
            ...(resolvedBudget ? { resolvedBudget } : {}),
          }),
        ),
  prepareFailureFallback: (input) =>
    new AiFailureFallbackService().prepare(input),
  aiWrapper: new ConversationWrapperService({
    onMissingSlot: "passthrough",
    logger,
  }),
  getResult: (result) => result,
  logger,
});

export function createWhatsappWorker() {
  const worker = new Worker<
    | WhatsAppInboundEvent
    | ConversationTurnJob
    | MetaTemplateStatusObservationV2
    | { messageId: string }
  >(
    "whatsapp-events",

    async (job) =>
      observeWorkerJob(workerMetricDefinition, job, async () => {
        logger.debug("whatsapp.job.started", {
          jobId: normalizeJobId(job.id),
          jobName: job.name,
          attemptsMade: job.attemptsMade,
          configuredAttempts: job.opts.attempts ?? 1,
        });
        switch (job.name) {
          case "message-received": {
            const attempts = job.opts.attempts ?? 1;
            const finalAttempt = job.attemptsMade + 1 >= attempts;
            try {
              await processInboundJobData(job.data, job.id, { finalAttempt });
            } catch (error) {
              // A terminal transcription can first expose its fallback on the
              // last normal attempt. Delay the original job under the current policy.
              if (
                !(error instanceof RetryableInboundReplyError) ||
                !finalAttempt ||
                !job.token
              )
                throw error;
              const policy = await readDeliveryContinuityPolicy();
              if (
                job.attemptsStarted >=
                attempts + policy.inboundReplyMaxDelayedRetries
              )
                throw error;
              await job.moveToDelayed(
                Date.now() + policy.inboundReplyRetryDelayMs,
                job.token,
              );
              throw new DelayedError();
            }
            return;
          }

          case "process-conversation-turn":
            await conversationTurnProcessor.process(
              job.data as ConversationTurnJob,
              job,
            );
            return;

          case "message-status":
            if (!(await processMultipartStatus(job.data)))
              await whatsappProviderStatusService.process(job.data);
            return;

          case MULTIPART_CONTINUATION_JOB: {
            const data = job.data as { messageId?: unknown };
            if (
              typeof data.messageId !== "string" ||
              !data.messageId ||
              data.messageId.length > 128
            )
              throw new Error("Invalid multipart continuation identity");
            await recoveryMultipartEngine.continue(data.messageId);
            return;
          }

          case META_TEMPLATE_STATUS_JOB:
            await processTemplateStatusJob(job.name, job.data, job.id);
            return;

          default:
            throw new Error(`Unknown WhatsApp job: ${job.name}`);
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
    "whatsappQueueGlobalConcurrency",
  );
  worker.on("completed", (job) => {
    logger.debug("whatsapp.job.completed", {
      jobId: normalizeJobId(job.id),
      jobName: job.name,
      attemptsMade: job.attemptsMade,
    });
  });
  worker.on("failed", (job, error) => {
    logger.error("whatsapp.job.failed", {
      jobId: normalizeJobId(job?.id),
      jobName: job?.name ?? null,
      attemptsMade: job?.attemptsMade ?? null,
      ...boundedError(error),
    });
  });
  worker.on("error", (error) => {
    logger.error("whatsapp.worker.error", boundedError(error));
  });
  logger.info("whatsapp.worker.started", {
    queueName: "whatsapp-events",
    concurrency: worker.concurrency,
  });
  return worker;
}

export {};
export async function processInboundMessage(
  event: WhatsAppInboundEvent,
  audioOptions: { finalAttempt?: boolean } = {},
) {
  return processRoutedInboundMessage(
    event,
    audioOptions,
    logger,
    (conversationId, version) =>
      conversationTurnProcessor.enqueue(conversationId, version),
  );
}

function isContinuingRecoveryStatus(
  status: string | null | undefined,
): boolean {
  return status === "MESSAGE_SENT" || status === "ENGAGED";
}

export async function processInboundJobData(
  input: unknown,
  jobId?: string,
  audioOptions: { finalAttempt?: boolean } = {},
) {
  const parsed = safeParseNormalizedWhatsAppInboundMessage(input);
  if (!parsed.success) {
    logger.warn("whatsapp.inbound.invalid_job", {
      jobId: normalizeJobId(jobId),
    });
    return;
  }
  await observeConversationTurn(
    "whatsapp",
    () => processInboundMessage(parsed.data, audioOptions),
    conversationTurnObservation,
  );
}

function normalizeJobId(jobId: string | undefined): string | null {
  return typeof jobId === "string" ? jobId.slice(0, 192) : null;
}

function boundedError(error: unknown): {
  errorName: string;
  errorMessage: string;
  prismaCode: string | null;
  prismaClientVersion: string | null;
  redactionApplied: boolean;
  truncated: boolean;
} {
  const source = error instanceof Error ? error : new Error(String(error));
  let errorMessage = source.message;
  let redactionApplied = false;
  const redact = (pattern: RegExp, replacement: string) => {
    errorMessage = errorMessage.replace(pattern, replacement);
    redactionApplied ||= errorMessage !== source.message;
  };

  redact(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]");
  redact(
    /\b((?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi,
    "$1[REDACTED]",
  );
  redact(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED]");
  redact(/\+?\d[\d\s().-]{7,}\d/g, "[REDACTED]");

  const boundedMessage = errorMessage.slice(0, 512);
  const safeCode = (key: "code" | "clientVersion") => {
    const value = (source as Error & Record<string, unknown>)[key];
    return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value)
      ? value
      : null;
  };

  return {
    errorName: source.name.slice(0, 64),
    errorMessage: boundedMessage,
    prismaCode: safeCode("code"),
    prismaClientVersion: safeCode("clientVersion"),
    redactionApplied,
    truncated: errorMessage.length > 512,
  };
}

export async function loadConversationTurn(
  conversationId: string,
  pendingTurnStartedAt: Date,
) {
  const conversation = await prisma.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: {
      id: true,
      type: true,
      shopId: true,
      customerId: true,
      customer: { select: { phone: true, id: true, firstName: true } },
      shop: { select: { domain: true, status: true } },
      checkoutRecoveryId: true,
      checkoutRecovery: {
        select: {
          id: true,
          shopId: true,
          status: true,
          shop: {
            select: { domain: true, status: true, defaultCountryCode: true },
          },
          customer: { select: recoveryRecipientCustomerSelect },
          outreachAttempts: recoveryRecipientAttemptsSelect,
        },
      },
      messages: {
        where: {
          processableAt: { gte: pendingTurnStartedAt },
          direction: "INBOUND",
          senderType: "CUSTOMER",
        },
        select: { inReplyToProviderId: true },
      },
    },
  });
  const shopId = conversation.checkoutRecovery?.shopId;
  const owner = conversation.checkoutRecovery;
  const ownership = !owner
    ? { recipient: null, reason: "RECOVERY_MISSING" }
    : conversation.shopId && conversation.shopId !== owner.shopId
      ? { recipient: null, reason: "CONVERSATION_SHOP_MISMATCH" }
      : conversation.customerId &&
          conversation.customerId !== owner.customer?.id
        ? { recipient: null, reason: "CONVERSATION_CUSTOMER_MISMATCH" }
        : evaluateRecoveryRecipientOwnership(owner, conversationId);
  const to = ownership.recipient;
  const shopStatus = conversation.checkoutRecovery?.shop?.status;
  const recoveryStatus = conversation.checkoutRecovery?.status;
  const executionScope = isContinuingRecoveryStatus(recoveryStatus)
    ? "recovery"
    : "general";
  const execution =
    shopId && shopStatus === "ACTIVE"
      ? await shopExecutionEligibilityService.evaluate(
          shopId,
          undefined,
          executionScope,
        )
      : null;
  if (shopId && (shopStatus !== "ACTIVE" || execution?.allowed === false)) {
    return {
      shopId,
      to: to ?? "",
      customerPhone: to ?? "",
      conversationType: conversation.type,
      checkoutRecoveryId: conversation.checkoutRecoveryId,
      hasReplyContext: false,
      context: null,
      languageMessage: "",
      shopUnavailable: true,
      ...(execution?.allowed === false
        ? { shopUnavailableReason: execution.reason }
        : {}),
    };
  }
  if (!shopId || !to)
    throw new Error(
      `Conversation ${conversationId} has no outbound ownership (${ownership.reason ?? "RECOVERY_SHOP_MISSING"})`,
    );

  const settledMetadata = {
    customerPhone: to,
    conversationType: conversation.type,
    checkoutRecoveryId: conversation.checkoutRecoveryId,
    hasReplyContext: conversation.messages.some(
      (message) => message.inReplyToProviderId !== null,
    ),
  } as const;

  if (!conversation.checkoutRecoveryId)
    throw new Error("Recovery ownership is required");
  const context = await checkoutRecoveryService.getAgentContext({
    checkoutRecoveryId: conversation.checkoutRecoveryId,
    conversationId,
    pendingTurnStartedAt,
  });

  return {
    shopId,
    to,
    ...settledMetadata,
    context,
    ...(context.conversation.oversized
      ? {
          clarificationText:
            "Please send a shorter question so I can help with your basket.",
        }
      : {}),
    languageMessage:
      context.conversation.messages
        .filter((message) => message.role === "user")
        .at(-1)?.content ?? "",
  };
}
