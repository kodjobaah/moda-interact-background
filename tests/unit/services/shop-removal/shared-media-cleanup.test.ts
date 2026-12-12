import { createHash } from "node:crypto";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type { Prisma } from "@prisma/client";
import type { Queue } from "bullmq";
import { expect, it, vi } from "vitest";
import { removeOwnedQueueJob } from "../../../../src/services/shop-removal/external-cleanup.js";
import { createShopPurgeOperations } from "../../../../src/services/shop-removal/operations.js";
import { inventoryPublicMedia } from "../../../../src/services/shop-removal/public-media-cleanup.js";
import { inventoryShopQueueJobs } from "../../../../src/services/shop-removal/queue-cleanup.js";

it("deletes the target's exclusive media and retains the media referenced by the other shop", async () => {
  const target = {
    shopId: "shop-a",
    domain: "a.myshopify.com",
    shopifyShopId: "1",
  };
  const other = {
    shopId: "shop-b",
    domain: "b.myshopify.com",
    shopifyShopId: "2",
  };
  const config = {
    bucketName: "media",
    publicOrigin: "https://media.example.test",
  };
  const key = (shopId: string, content: string) => {
    const tenant = createHash("sha256").update(shopId).digest("hex");
    return `conversation-products/v1/${tenant}/${"a".repeat(64)}/${content.repeat(64)}.jpg`;
  };
  const shared = key(target.shopId, "b");
  const exclusive = key(target.shopId, "c");
  const foreign = key(other.shopId, "d");
  const references = new Map([
    [target.shopId, [shared, exclusive, foreign]],
    [other.shopId, [shared, foreign]],
  ]);
  const objects = new Set([shared, exclusive, foreign]);
  const send = vi.fn(
    async (command: DeleteObjectCommand | HeadObjectCommand) => {
      if (command instanceof DeleteObjectCommand)
        objects.delete(command.input.Key!);
      if (
        command instanceof HeadObjectCommand &&
        !objects.has(command.input.Key!)
      ) {
        throw Object.assign(new Error("Absent"), {
          $metadata: { httpStatusCode: 404 },
        });
      }
      return {};
    },
  );
  const db = {
    $queryRaw: vi.fn(
      async (_query: TemplateStringsArray, objectKey: string) => [
        {
          referenced: [...references.values()].some((keys) =>
            keys.includes(objectKey),
          ),
        },
      ],
    ),
  } as unknown as Pick<Prisma.TransactionClient, "$queryRaw">;
  const tx = {
    shopBrand: { findUnique: async () => null },
    conversationMessage: { findMany: async () => [] },
    conversationDeliveryPart: { findMany: async () => [] },
    commerceConversationProductContext: {
      findMany: async ({ where }: { where: { shopId: string } }) => [
        {
          references: references.get(where.shopId)?.map((objectKey) => ({
            url: `${config.publicOrigin}/${objectKey}`,
          })),
        },
      ],
    },
    recoveryOutreachAttempt: { findMany: async () => [] },
  } as unknown as Prisma.TransactionClient;
  const operations = createShopPurgeOperations({
    db,
    queues: new Map(),
    openStorage: async () => ({
      bucket: "knowledge",
      environment: "test",
      publicMedia: config,
      client: { send } as unknown as Pick<S3Client, "send">,
      close() {},
    }),
  });
  const planned = await inventoryPublicMedia(tx, target, config);
  expect(planned).toEqual([
    { kind: "r2-object", bucket: "media", key: shared },
    { kind: "r2-object", bucket: "media", key: exclusive },
  ]);

  references.delete(target.shopId);
  for (const locator of planned) {
    await expect(
      operations.removeExternal(locator, target, new AbortController().signal),
    ).resolves.toBe(true);
  }
  expect(send.mock.calls.map(([command]) => command.input.Key)).toEqual([
    exclusive,
    exclusive,
  ]);
  expect(objects).toEqual(new Set([shared, foreign]));
});

it("uses conversation ownership when two jobs have the same recipient and rejects a changed job", async () => {
  const scope = {
    shopId: "shop-a",
    domain: "a.myshopify.com",
    shopifyShopId: "1",
  };
  const a = {
    id: "job-a",
    name: "conversation",
    data: { conversationId: "conversation-a", recipient: "12025550125" },
    getState: async () => "delayed",
    remove: vi.fn(async () => {
      jobs.delete("job-a");
    }),
  };
  const b = {
    ...a,
    id: "job-b",
    data: { ...a.data, conversationId: "conversation-b" },
    remove: vi.fn(),
  };
  const jobs = new Map([
    ["job-a", a],
    ["job-b", b],
  ]);
  const queue = {
    getJobs: async () => [...jobs.values()],
    getJob: async (id: string) => jobs.get(id),
  } as unknown as Pick<Queue, "getJobs" | "getJob">;
  const db = {
    checkoutRecovery: { findMany: async () => [] },
    recoveryOutreachAttempt: { findMany: async () => [] },
    conversation: { findMany: async () => [{ id: "conversation-a" }] },
  } as unknown as Prisma.TransactionClient;
  const queues = new Map([["conversations", queue]]);
  const [locator] = await inventoryShopQueueJobs(db, scope, queues);
  expect(locator).toMatchObject({ kind: "queue-job", jobId: "job-a" });
  if (locator?.kind !== "queue-job") throw new Error("Expected queue locator");
  const original = a.data;
  a.data = b.data;
  await expect(
    removeOwnedQueueJob(queues, locator, scope, new AbortController().signal),
  ).resolves.toBe(false);
  a.data = original;
  await expect(
    removeOwnedQueueJob(queues, locator, scope, new AbortController().signal),
  ).resolves.toBe(true);
  expect([...jobs.keys()]).toEqual(["job-b"]);
  expect(b.remove).not.toHaveBeenCalled();
});
