import { createHash, randomUUID } from "node:crypto";
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { ConversationType, PrismaClient } from "@prisma/client";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { expect, it, vi } from "vitest";
import { ShopRemovalClaims } from "../../src/services/shop-removal/claims.js";
import { createShopPurgeOperations } from "../../src/services/shop-removal/operations.js";
import { createShopPurgeExecutor } from "../../src/services/shop-removal/purge-shop-generation.js";
import { processShopRemoval } from "../../src/workers/shop-removal.worker.js";

it("removes only the requested generation when two shops share a recipient and a media reference", async () => {
  if (process.env.MODA_DISPOSABLE_INTEGRATION !== "1")
    throw new Error("Disposable infrastructure required.");
  const database = new URL(process.env.DATABASE_URL!);
  const redis = new URL(process.env.REDIS_URL!);
  if (
    ![database, redis].every((url) =>
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname),
    )
  ) {
    throw new Error("Use local disposable PostgreSQL and Redis only.");
  }
  const db = new PrismaClient();
  const connection = new Redis(redis.toString(), {
    maxRetriesPerRequest: null,
  });
  const queue = new Queue(`shop-removal-test-${randomUUID()}`, { connection });
  const origin = "https://media.example.test";
  const mediaBucket = "demo-media";
  const recipient = "12025550125";
  const shopA = {
    id: "arch079-purge-a",
    domain: "arch079-purge-a.myshopify.com",
    shopifyShopId: "gid://shopify/Shop/979901",
  };
  const shopB = {
    id: "arch079-purge-b",
    domain: "arch079-purge-b.myshopify.com",
    shopifyShopId: "gid://shopify/Shop/979902",
  };
  const recoveryKey = (shopId: string, suffix: string) =>
    `conversation-products/v1/${createHash("sha256").update(shopId).digest("hex")}/${"c".repeat(64)}/${suffix.repeat(64)}.jpg`;
  const sharedKey = recoveryKey(shopA.id, "a");
  const exclusiveKey = recoveryKey(shopA.id, "b");
  // Identical content also has an independently scoped object for shop B.
  const otherKey = recoveryKey(shopB.id, "a");
  const objects = new Set([sharedKey, exclusiveKey, otherKey]);
  const deleted: string[] = [];
  const send = async (command: DeleteObjectCommand | HeadObjectCommand) => {
    const { Bucket, Key } = command.input;
    if (Bucket !== mediaBucket || !Key)
      throw new Error("Unexpected test media locator");
    if (command instanceof DeleteObjectCommand) {
      objects.delete(Key);
      deleted.push(Key);
    }
    if (command instanceof HeadObjectCommand && !objects.has(Key)) {
      throw Object.assign(new Error("Missing test object"), {
        $metadata: { httpStatusCode: 404 },
      });
    }
    return {};
  };

  try {
    const migration = await db.$queryRaw<{ installed: boolean }[]>`
      SELECT to_regprocedure('commerce.execute_shop_removal_incident_command()') IS NOT NULL AS installed
    `;
    expect(migration[0]?.installed).toBe(true);
    const conversations = [];
    for (const shop of [shopA, shopB]) {
      await db.shop.create({
        data: {
          ...shop,
          platform: "SHOPIFY",
          status: shop === shopA ? "UNINSTALLED" : "ACTIVE",
        },
      });
      const customer = await db.customer.create({ data: { shopId: shop.id } });
      await db.customerPhone.create({
        data: {
          customerId: customer.id,
          phone: `+${recipient}`,
          whatsappCanonicalPhone: recipient,
          whatsappPhoneVerifiedAt: new Date(),
        },
      });
      const conversation = await db.conversation.create({
        data: {
          shopId: shop.id,
          customerId: customer.id,
          type: ConversationType.PRODUCT_SUPPORT,
          standaloneScopeKey: shop.id,
        },
      });
      conversations.push(conversation);
      await db.shopBrand.create({
        data: {
          shopId: shop.id,
          logoUrl: `${origin}/${sharedKey}`,
          coverImageUrl: `${origin}/${shop === shopA ? exclusiveKey : otherKey}`,
        },
      });
      await queue.add(
        "test-conversation",
        { conversationId: conversation.id },
        { jobId: shop.id, delay: 60_000 },
      );
    }
    const now = Date.now();
    const removal = await db.shopRemoval.create({
      data: {
        shopifyShopId: "979901",
        shopDomain: shopA.domain,
        activeShopId: shopA.id,
        status: "PENDING_REMOVAL",
        installationGeneration: 1,
        uninstalledAt: new Date(now - 2 * 86_400_000),
        redactReceivedAt: new Date(now - 60_000),
        removalDueAt: new Date(now - 1_000),
        removalDeadlineAt: new Date(now + 86_400_000),
      },
    });
    const operations = createShopPurgeOperations({
      db,
      queues: new Map([[queue.name, queue]]),
      async openStorage() {
        return {
          bucket: "demo-knowledge",
          environment: "test",
          publicMedia: { bucketName: mediaBucket, publicOrigin: origin },
          client: { send } as unknown as Pick<S3Client, "send">,
          close() {},
        };
      },
    });
    const job = { shopRemovalId: removal.id, installationGeneration: 1 };
    const claims = new ShopRemovalClaims(db);
    const executor = vi.fn(createShopPurgeExecutor(operations));
    await processShopRemoval(job, claims, executor);
    expect(executor).toHaveBeenCalledOnce();
    // The worker records execution failures in the ledger. Surface the original
    // error here so an integration failure points to the operation that failed.
    await executor.mock.results[0]?.value;
    await processShopRemoval(job, claims, executor);
    expect(executor).toHaveBeenCalledOnce();

    const ledger = await db.shopRemoval.findUniqueOrThrow({
      where: { id: removal.id },
    });
    expect(ledger).toMatchObject({
      status: "REMOVED",
      activeShopId: null,
      remainingLifetimeCredits: null,
    });
    expect(
      await db.shopRemovalEvent.count({
        where: { shopRemovalId: removal.id, type: "REMOVAL_COMPLETED" },
      }),
    ).toBe(1);
    expect(
      await db.shopRemovalCleanupStep.count({
        where: { shopRemovalId: removal.id },
      }),
    ).toBe(0);
    expect(await db.shop.findUnique({ where: { id: shopA.id } })).toBeNull();
    expect(
      await db.shopBrand.findUnique({ where: { shopId: shopA.id } }),
    ).toBeNull();
    expect(
      await db.conversation.findMany({
        where: { id: { in: conversations.map(({ id }) => id) } },
      }),
    ).toEqual([expect.objectContaining({ shopId: shopB.id })]);
    expect(
      await db.customerPhone.findMany({
        where: { whatsappCanonicalPhone: recipient },
        select: { customer: { select: { shopId: true } } },
      }),
    ).toEqual([{ customer: { shopId: shopB.id } }]);
    expect(
      await db.shopBrand.findUnique({ where: { shopId: shopB.id } }),
    ).toMatchObject({ logoUrl: `${origin}/${sharedKey}` });
    expect(await queue.getJob(shopA.id)).toBeUndefined();
    expect(await queue.getJob(shopB.id)).toBeDefined();
    expect(deleted).toEqual([exclusiveKey]);
    expect(objects).toEqual(new Set([sharedKey, otherKey]));
  } finally {
    try {
      await queue.obliterate({ force: true });
    } finally {
      await queue.close();
      connection.disconnect();
      await db.$disconnect();
    }
  }
});
