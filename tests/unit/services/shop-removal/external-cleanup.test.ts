import type { Prisma } from "@prisma/client";
import {
  deleteShopKnowledgeRows,
  inventoryShopKnowledge,
} from "../../../../src/services/shop-removal/knowledge-cleanup.js";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type { Queue } from "bullmq";
import { describe, expect, it, vi } from "vitest";
import {
  knowledgeObjectLocator,
  removeKnowledgeObject,
  removeOwnedQueueJob,
} from "../../../../src/services/shop-removal/external-cleanup.js";

const configuration = { bucket: "knowledge", environment: "test" };
const shop = { shopId: "shop-A" };
const signal = new AbortController().signal;

describe("shop removal external ownership", () => {
  it("refuses another shop's upload and shared recovery media", async () => {
    const send = vi.fn();
    const client = { send } as unknown as Pick<S3Client, "send">;
    for (const key of [
      "merchant-knowledge/test/shop-B/asset-1/source.csv",
      "merchant-knowledge/test/shop-A/../source.csv",
      "recovery-product/asset-1",
    ]) {
      expect(knowledgeObjectLocator(configuration, shop, key)).toBeNull();
      await expect(
        removeKnowledgeObject(
          client,
          configuration,
          { kind: "r2-object", bucket: "knowledge", key },
          shop,
          signal,
        ),
      ).resolves.toBe(false);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("only completes a knowledge object step after a confirmed missing response", async () => {
    const notFound = Object.assign(new Error("not found"), {
      $metadata: { httpStatusCode: 404 },
    });
    const forbidden = Object.assign(new Error("forbidden"), {
      $metadata: { httpStatusCode: 403 },
    });
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(notFound)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(forbidden);
    const client = { send } as unknown as Pick<S3Client, "send">;
    const locator = knowledgeObjectLocator(
      configuration,
      shop,
      "merchant-knowledge/test/shop-A/asset-1/source.csv",
    )!;
    await expect(
      removeKnowledgeObject(client, configuration, locator, shop, signal),
    ).resolves.toBe(true);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(DeleteObjectCommand);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(HeadObjectCommand);
    await expect(
      removeKnowledgeObject(client, configuration, locator, shop, signal),
    ).rejects.toBe(forbidden);
  });

  it("leaves foreign and active jobs alone, then verifies owned jobs are absent", async () => {
    const locator = {
      kind: "queue-job",
      queue: "recovery",
      jobId: "job-1",
    } as const;
    const remove = vi.fn();
    const getState = vi
      .fn()
      .mockResolvedValueOnce("active")
      .mockResolvedValueOnce("failed");
    const getJob = vi
      .fn()
      .mockResolvedValueOnce({ data: { shopId: "shop-B" }, getState, remove })
      .mockResolvedValue({ data: { shopId: "shop-A" }, getState, remove });
    const queues = new Map([
      ["recovery", { getJob }],
    ]) as unknown as ReadonlyMap<string, Pick<Queue, "getJob">>;
    await expect(
      removeOwnedQueueJob(queues, locator, shop, signal),
    ).resolves.toBe(false);
    await expect(
      removeOwnedQueueJob(queues, locator, shop, signal),
    ).resolves.toBe(false);
    expect(remove).not.toHaveBeenCalled();
    getJob
      .mockResolvedValueOnce({ data: { shopId: "shop-A" }, getState, remove })
      .mockResolvedValue(undefined);
    await expect(
      removeOwnedQueueJob(queues, locator, shop, signal),
    ).resolves.toBe(true);
    expect(remove).toHaveBeenCalledWith({ removeChildren: false });
    await expect(
      removeOwnedQueueJob(queues, locator, shop, signal),
    ).resolves.toBe(true);
    expect(remove).toHaveBeenCalledOnce();
  });
});

it("captures owned uploads before deleting sources and assets in dependency order", async () => {
  const scope = { ...shop, domain: "demo.myshopify.com", shopifyShopId: "123" };
  const key = "merchant-knowledge/test/shop-A/asset-1/source.csv";
  const now = new Date("2026-12-12T12:00:00Z");
  const recorded: string[] = [];
  const findMany = vi
    .fn()
    .mockResolvedValueOnce([
      { objectKey: key, uploadExpiresAt: new Date(now.getTime() + 1) },
    ])
    .mockResolvedValueOnce([{ objectKey: key, uploadExpiresAt: now }]);
  const mocked = {
    merchantKnowledgeSource: {
      deleteMany: vi.fn(() => recorded.push("sources")),
      count: vi.fn().mockResolvedValue(0),
    },
    merchantKnowledgeUploadedAsset: {
      findMany,
      deleteMany: vi.fn(() => recorded.push("assets")),
      count: vi.fn().mockResolvedValue(0),
    },
  };
  const tx = mocked as unknown as Prisma.TransactionClient;

  await expect(
    inventoryShopKnowledge(tx, scope, configuration, now),
  ).rejects.toMatchObject({ code: "PURGE_EXTERNAL_NOT_VERIFIED" });
  expect(recorded).toEqual([]);
  await expect(
    inventoryShopKnowledge(tx, scope, configuration, now),
  ).resolves.toEqual([{ kind: "r2-object", bucket: "knowledge", key }]);
  expect(findMany).toHaveBeenCalledWith({
    where: { shopId: "shop-A" },
    select: { objectKey: true, uploadExpiresAt: true },
  });
  await deleteShopKnowledgeRows(tx, scope);
  expect(recorded).toEqual(["sources", "assets"]);
  expect(mocked.merchantKnowledgeUploadedAsset.deleteMany).toHaveBeenCalledWith(
    { where: { shopId: "shop-A" } },
  );
});
