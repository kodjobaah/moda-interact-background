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

type ReplayQueue = Pick<Queue<unknown>, "name" | "getJobs" | "getJob">;

type ReplayCandidate = Pick<
  Job<unknown>,
  "id" | "name" | "data" | "opts" | "attemptsMade" | "attemptsStarted"
>;

function canReplay(job: ReplayCandidate, queueName: string): boolean {
  const attempts = job.opts.attempts;
  if (
    !attempts ||
    job.attemptsMade !== attempts ||
    job.attemptsStarted !== attempts ||
    job.opts.removeOnFail !== false
  ) {
    return false;
  }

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
export class ShopifyWebhookReplay {
  private readonly offsets = new Map<string, number>();

  constructor(
    private readonly queues: readonly ReplayQueue[],
    private readonly logger: Pick<StructuredLogger, "info" | "error">,
  ) {}

  async runPage(limit: number): Promise<void> {
    await Promise.all(
      this.queues.map(async (queue) => {
        try {
          await this.replayQueuePage(queue, limit);
        } catch (error) {
          this.logger.error("shopify.webhook_replay.page_failed", {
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
      if (!candidate?.id || !canReplay(candidate, queue.name)) continue;
      try {
        const job = await queue.getJob(candidate.id);
        if (
          !job ||
          !canReplay(job, queue.name) ||
          (await job.getState()) !== "failed"
        )
          continue;

        // Preserve the event and the counters. The next failure is retained
        // for inspection because it has already passed the original budget.
        await job.retry("failed");
        requeued++;
        this.logger.info("shopify.webhook_replay.requeued", {
          queue: queue.name,
          jobId: job.id,
          jobName: job.name,
        });
      } catch (error) {
        this.logger.error("shopify.webhook_replay.job_failed", {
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
