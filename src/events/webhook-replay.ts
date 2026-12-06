import { createHash } from "node:crypto";
import {
  safeParseNormalizedWhatsAppStatus,
  WHATSAPP_PROVIDER_STATUS_SCHEMA_VERSION,
} from "@modainteract/moda-interact-shared/billing";
import { safeParseNormalizedWhatsAppInboundMessage } from "@modainteract/moda-interact-shared/whatsapp";
import {
  META_TEMPLATE_STATUS_JOB,
  META_TEMPLATE_STATUS_QUEUE,
  MetaTemplateStatusObservationV2Schema,
  formatMetaTemplateStatusJobId,
} from "@modainteract/moda-interact-shared/whatsapp-template-events";
import type { Job, Queue } from "bullmq";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import {
  createShopifyOrderJobId,
  createShopifyWebhookJobId,
} from "@modainteract/moda-interact-shared/shopify/node";
import { SHOPIFY_WEBHOOK_QUEUE_CONTRACTS } from "@modainteract/moda-interact-shared/shopify";
import { parseRuntimeShopifyEvent } from "./shopify-contract-adapter.js";

const contracts = SHOPIFY_WEBHOOK_QUEUE_CONTRACTS;
const replayableEvents = [
  [contracts.CHECKOUT_EVENTS, "checkout.created"],
  [contracts.CHECKOUT_UPDATED_EVENTS, "checkout.updated"],
  [contracts.CART_ACTIVITY_EVENTS, "cart.activity"],
  [contracts.ORDER_EVENTS, "order.completed"],
] as const;

export const shopifyWebhookReplayQueues = [
  contracts.CHECKOUT_EVENTS.queueName,
  contracts.ORDER_EVENTS.queueName,
] as const;

export const whatsappWebhookReplayQueue = META_TEMPLATE_STATUS_QUEUE;

type ReplayQueue = Pick<Queue<unknown>, "name" | "getJobs" | "getJob">;

type ReplayCandidate = Pick<
  Job<unknown>,
  "id" | "name" | "data" | "opts" | "attemptsMade" | "attemptsStarted"
>;

function isWhatsAppWebhook(
  job: ReplayCandidate,
  inboundMaxDelayedRetries: number,
): boolean {
  const hash = (input: string) =>
    createHash("sha256").update(input).digest("hex");
  switch (job.name) {
    case "message-received": {
      // Respect the existing platform retry budget. A delayed inbound attempt
      // that already started is counted by the exhaustion checks above.
      if (inboundMaxDelayedRetries < 1) return false;
      const parsed = safeParseNormalizedWhatsAppInboundMessage(job.data);
      return (
        parsed.success && job.id === `wa-${hash(parsed.data.providerMessageId)}`
      );
    }
    case "message-status": {
      const parsed = safeParseNormalizedWhatsAppStatus(job.data);
      if (!parsed.success) return false;
      const event = parsed.data;
      const identity = `${event.providerAccountId}:${event.providerPhoneNumberId}:${event.providerMessageId}:${event.status}`;
      const code =
        event.schemaVersion === WHATSAPP_PROVIDER_STATUS_SCHEMA_VERSION &&
        event.status === "FAILED"
          ? event.failure?.providerCode
          : undefined;
      return (
        job.id ===
        `ws-${hash(code ? `${identity}:failure:${code}` : identity).slice(0, 61)}`
      );
    }
    case META_TEMPLATE_STATUS_JOB: {
      const parsed = MetaTemplateStatusObservationV2Schema.safeParse(job.data);
      return (
        parsed.success &&
        job.id ===
          formatMetaTemplateStatusJobId(
            parsed.data.eventIdentity.slice("meta-template-status:v2:".length),
          )
      );
    }
    default:
      return false;
  }
}

function canReplay(
  job: ReplayCandidate,
  queueName: string,
  inboundMaxDelayedRetries: number,
): boolean {
  const attempts = job.opts.attempts;
  if (
    !attempts ||
    job.attemptsMade !== attempts ||
    job.attemptsStarted !== attempts
  ) {
    return false;
  }

  if (queueName === META_TEMPLATE_STATUS_QUEUE) {
    return isWhatsAppWebhook(job, inboundMaxDelayedRetries);
  }
  if (job.opts.removeOnFail !== false) return false;
  const match = replayableEvents.find(
    ([contract]) =>
      contract.queueName === queueName && contract.jobName === job.name,
  );
  if (!match) return false;

  try {
    const event = parseRuntimeShopifyEvent(job.data);
    if (event.eventType !== match[1]) return false;
    const { shopId } = event.tenant;
    const expectedId =
      event.eventType === "order.completed"
        ? createShopifyOrderJobId(shopId, event.payload.orderId)
        : createShopifyWebhookJobId(shopId, event.deliveryId);
    return job.id === `${shopId}--${expectedId}`;
  } catch {
    // Invalid envelopes stay in the failed set for inspection.
    return false;
  }
}

/** Called by the existing RECOVERY_CAPACITY_REPAIR lease owner. */
export class WebhookReplay {
  private readonly offsets = new Map<string, number>();

  constructor(
    private readonly queues: readonly ReplayQueue[],
    private readonly logger: Pick<StructuredLogger, "info" | "error">,
  ) {}

  async runPage(limit: number, inboundMaxDelayedRetries = 0): Promise<void> {
    await Promise.all(
      this.queues.map(async (queue) => {
        const provider =
          queue.name === META_TEMPLATE_STATUS_QUEUE ? "whatsapp" : "shopify";
        try {
          await this.replayQueuePage(
            queue,
            limit,
            inboundMaxDelayedRetries,
            provider,
          );
        } catch (error) {
          this.logger.error(`${provider}.webhook_replay.page_failed`, {
            queue: queue.name,
            error,
          });
        }
      }),
    );
  }

  private async replayQueuePage(
    queue: ReplayQueue,
    limit: number,
    inboundMaxDelayedRetries: number,
    provider: "shopify" | "whatsapp",
  ): Promise<void> {
    const start = this.offsets.get(queue.name) ?? 0;
    const jobs = await queue.getJobs(
      ["failed"],
      start,
      start + limit - 1,
      true,
    );
    let requeued = 0;
    for (const candidate of jobs) {
      if (
        !candidate?.id ||
        !canReplay(candidate, queue.name, inboundMaxDelayedRetries)
      )
        continue;
      try {
        const job = await queue.getJob(candidate.id);
        if (
          !job ||
          !canReplay(job, queue.name, inboundMaxDelayedRetries) ||
          (await job.getState()) !== "failed"
        )
          continue;

        // Preserve the event and the counters. The next failure is retained
        // for inspection because it has already passed the original budget.
        await job.retry("failed");
        requeued++;
        this.logger.info(`${provider}.webhook_replay.requeued`, {
          queue: queue.name,
          jobId: job.id,
          jobName: job.name,
        });
      } catch (error) {
        this.logger.error(`${provider}.webhook_replay.job_failed`, {
          queue: queue.name,
          jobId: candidate.id,
          error,
        });
      }
    }
    // Walk past permanently failed jobs, accounting for jobs moved out of
    // the failed set by this page. Wrap around to pick up concurrent changes.
    this.offsets.set(
      queue.name,
      jobs.length < limit ? 0 : start + jobs.length - requeued,
    );
  }
}
