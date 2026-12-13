import { S3Client } from "@aws-sdk/client-s3";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { SHOPIFY_WEBHOOK_QUEUE_CONTRACTS } from "@modainteract/moda-interact-shared/shopify";
import { Queue } from "bullmq";
import prisma from "../lib/db.js";
import { connectionRedis } from "../lib/redis.js";
import { CustomerErasureWorker } from "../services/customer-erasure/customer-erasure.js";
import {
  readR2Configuration,
  readShopBrandPublicMediaConfiguration,
} from "../services/platform-configuration/consumers.js";
import { CONTROLLED_QUEUE_DEFINITIONS } from "./queue-concurrency-controller.js";

export function startCustomerErasureRuntime(logger: StructuredLogger) {
  const connection = connectionRedis.duplicate({
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    commandTimeout: 5_000,
  });
  const names = new Set([
    ...CONTROLLED_QUEUE_DEFINITIONS.map(([name]) => name),
    ...Object.values(SHOPIFY_WEBHOOK_QUEUE_CONTRACTS).map(
      ({ queueName }) => queueName,
    ),
  ]);
  const queues = new Map(
    [...names].map((name) => {
      const queue = new Queue(name, { connection });
      queue.on("error", () =>
        logger.warn("customer_erasure.queue_unavailable", { queue: name }),
      );
      return [name, queue] as const;
    }),
  );
  const worker = new CustomerErasureWorker(
    prisma,
    queues,
    async () => {
      const [r2, config] = await Promise.all([
        readR2Configuration(),
        readShopBrandPublicMediaConfiguration(),
      ]);
      const client = new S3Client({
        endpoint: r2.endpoint,
        region: "auto",
        forcePathStyle: true,
        credentials: {
          accessKeyId: r2.accessKeyId,
          secretAccessKey: r2.secretAccessKey,
        },
      });
      return { config, client, close: () => client.destroy() };
    },
    (event, code) => {
      if (code) logger.warn(event, { code });
      else logger.info(event);
    },
  );

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    try {
      await worker.runOnce();
    } catch {
      logger.warn("customer_erasure.poll_failed");
    } finally {
      if (!stopped) {
        timer = setTimeout(() => {
          active = tick();
        }, 60_000);
        timer.unref();
      }
    }
  };
  let active = tick();
  return {
    async close() {
      stopped = true;
      clearTimeout(timer);
      await active;
      try {
        await Promise.all([...queues.values()].map((queue) => queue.close()));
      } finally {
        connection.disconnect();
      }
    },
  };
}
