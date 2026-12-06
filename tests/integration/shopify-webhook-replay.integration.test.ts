import { randomUUID } from "node:crypto";
import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { describe, expect, it, vi } from "vitest";
import {
  createShopifyOrderJobId,
  createShopifyWebhookJobId,
} from "@modainteract/moda-interact-shared/shopify/node";
import { SHOPIFY_WEBHOOK_QUEUE_CONTRACTS } from "@modainteract/moda-interact-shared/shopify";
import { ShopifyWebhookReplay } from "../../src/events/shopify-webhook-replay.js";

const redisUrl = process.env.TEST_REDIS_URL;
const contracts = SHOPIFY_WEBHOOK_QUEUE_CONTRACTS;
const tenant = { shopId: "shop-a", shopDomain: "a.myshopify.com" };
const checkout = {
  schemaVersion: 2,
  receiptId: "receipt-1",
  deliveryId: "delivery-1",
  eventId: "event-1",
  source: "shopify",
  providerTopic: "CHECKOUTS_CREATE",
  tenant,
  occurredAt: "2026-10-23T10:00:00.000Z",
  receivedAt: "2026-10-23T10:00:01.000Z",
  traceId: "trace-a",
  orderingKey: "shop-a:checkout-1",
  eventType: "checkout.created",
  payload: {
    checkoutToken: "checkout-1",
    cartToken: null,
    abandonedCheckoutUrl: "https://a.myshopify.com/recover",
    checkoutCreatedAt: "2026-10-23T09:00:00Z",
  },
};

const order = {
  ...checkout,
  providerTopic: "ORDERS_CREATE",
  eventType: "order.completed",
  orderingKey: "shop-a:order-1",
  payload: {
    orderId: "gid://shopify/Order/1",
    checkoutToken: "checkout-1",
    cartToken: null,
    completedAt: "2026-10-23T10:00:00.000Z",
  },
};

async function withQueue(
  queueName: string,
  run: (
    queue: Queue<unknown>,
    replay: ShopifyWebhookReplay,
    recoverWorker: () => void,
  ) => Promise<void>,
): Promise<void> {
  const connection = new Redis(redisUrl!, { maxRetriesPerRequest: null });
  const options = { connection, prefix: `shopify-replay-test-${randomUUID()}` };
  const queue = new Queue<unknown>(queueName, {
    ...options,
    defaultJobOptions: {
      attempts: 2,
      removeOnComplete: true,
      removeOnFail: false,
    },
  });
  let healthy = false;
  const worker = new Worker(
    queueName,
    async () => {
      if (!healthy) throw new Error("Simulated temporary worker failure");
    },
    options,
  );
  const logger = { info: vi.fn(), error: vi.fn() };
  try {
    await run(queue, new ShopifyWebhookReplay([queue], logger), () => {
      healthy = true;
    });
    expect(logger.error).not.toHaveBeenCalled();
  } finally {
    try {
      await worker.close();
      await queue.obliterate({ force: true });
    } finally {
      await queue.close();
      await connection.quit();
    }
  }
}

describe.skipIf(!redisUrl)("Shopify webhook replay", () => {
  it("recovers the original checkout job without another publication and skips a mismatched identity", async () => {
    const { queueName, jobName } = contracts.CHECKOUT_EVENTS;
    await withQueue(queueName, async (queue, replay, recoverWorker) => {
      const invalidId = "wrong-tenant--checkout";
      const jobId = `${tenant.shopId}--${createShopifyWebhookJobId(tenant.shopId, checkout.deliveryId)}`;
      await queue.add(jobName, checkout, { jobId: invalidId });
      await vi.waitFor(async () =>
        expect(await queue.getFailedCount()).toBe(1),
      );
      await queue.add(jobName, checkout, { jobId });
      await vi.waitFor(async () =>
        expect(await queue.getFailedCount()).toBe(2),
      );

      recoverWorker();
      await replay.runPage(1);
      expect(await (await queue.getJob(jobId))?.getState()).toBe("failed");
      await replay.runPage(1);

      await vi.waitFor(async () =>
        expect(await queue.getJob(jobId)).toBeUndefined(),
      );
      expect(await (await queue.getJob(invalidId))?.getState()).toBe("failed");
    });
  });

  it("retains an order job that fails its replay and leaves its retry counters exhausted", async () => {
    const { queueName, jobName } = contracts.ORDER_EVENTS;
    await withQueue(queueName, async (queue, replay) => {
      const jobId = `${tenant.shopId}--${createShopifyOrderJobId(tenant.shopId, order.payload.orderId)}`;
      await queue.add(jobName, order, { jobId });
      await vi.waitFor(async () =>
        expect(await queue.getFailedCount()).toBe(1),
      );

      await replay.runPage(10);
      await vi.waitFor(async () => {
        const job = await queue.getJob(jobId);
        expect(job?.attemptsMade).toBe(3);
        expect(await job?.getState()).toBe("failed");
      });
      await replay.runPage(10);

      const job = await queue.getJob(jobId);
      expect(job?.data).toEqual(order);
      expect(job?.attemptsMade).toBe(3);
      expect(await job?.getState()).toBe("failed");
    });
  });
});
