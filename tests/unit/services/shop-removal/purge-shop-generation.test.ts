import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { ShopRemovalOwnershipLost } from "../../../../src/services/shop-removal/claims.js";
import {
  DATABASE_PREPARED,
  externalCleanupStep,
} from "../../../../src/services/shop-removal/cleanup-steps.js";
import {
  createShopPurgeExecutor,
  type ShopPurgeOperations,
} from "../../../../src/services/shop-removal/purge-shop-generation.js";

const claim = {
  shopRemovalId: "ledger-1",
  installationGeneration: 2,
  shopifyShopId: "123",
  removalAttemptId: "attempt-1",
};
const warehouse = "demo.myshopify.com";
const objects = [
  { kind: "r2-object", bucket: "media", key: "shared.jpg" },
  { kind: "queue-job", queue: "recovery", jobId: "job-2" },
] as const;

type Step = {
  id: string;
  stepKey: string;
  locator: Prisma.JsonValue;
  completedAt?: Date;
};

function setup() {
  const steps: Step[] = [];
  const controller = new AbortController();
  let owned = true;
  const reservations = vi.fn().mockResolvedValue(0);
  const counter = vi.fn().mockResolvedValue({
    grantedQuantity: 2,
    committedQuantity: 2,
    reservedQuantity: 0,
    refundingQuantity: 0,
  });
  function selectStep(options: {
    where: { stepKey?: string; completedAt: null | { not: null } };
  }) {
    return (
      steps.find((step) =>
        options.where.stepKey === undefined
          ? step.completedAt === undefined
          : step.stepKey === options.where.stepKey && step.completedAt,
      ) ?? null
    );
  }
  const tx = {
    $queryRaw: vi.fn(async (query: TemplateStringsArray) =>
      query.join("").includes("purge_shop_immutable_history")
        ? [{ purged: true }]
        : [],
    ),
    shopRemoval: {
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        activeShopId: "shop-A",
        shopDomain: warehouse,
        remainingLifetimeCredits: null,
      }),
      update: vi.fn(),
    },
    shop: {
      findUnique: vi.fn().mockResolvedValue({
        platform: "SHOPIFY",
        shopifyShopId: "gid://shopify/Shop/123",
        domain: warehouse,
        status: "UNINSTALLED",
      }),
      delete: vi.fn(),
    },
    session: { deleteMany: vi.fn() },
    subscription: { findUnique: vi.fn().mockResolvedValue(null) },
    usageEvent: { count: vi.fn().mockResolvedValue(0) },
    usageReservation: { count: reservations },
    shopEntitlementCounter: { findUnique: counter },
    shopRemovalEvent: {
      create: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    shopRemovalCleanupStep: {
      findFirst: vi.fn(selectStep),
      createMany: vi.fn(({ data }: { data: Step[] }) => {
        steps.push(...data.map((item) => ({ ...item, id: item.stepKey })));
      }),
      create: vi.fn(({ data }: { data: Step }) => {
        steps.push({ ...data, id: data.stepKey });
      }),
      update: vi.fn(
        ({
          where,
          data,
        }: {
          where: { id: string };
          data: { completedAt: Date };
        }) => {
          Object.assign(
            steps.find((step) => step.id === where.id)!,
            data,
          );
        },
      ),
      count: vi.fn(() => steps.filter((step) => !step.completedAt).length),
      deleteMany: vi.fn(() => steps.splice(0)),
    },
  };
  const operations = {
    inventory: vi.fn().mockResolvedValue([...objects, objects[0]]),
    purgeChildren: vi.fn().mockResolvedValue(undefined),
    verifyChildrenAbsent: vi.fn().mockResolvedValue(undefined),
    removeExternal: vi.fn().mockResolvedValue(true),
  } satisfies ShopPurgeOperations;
  const execute = createShopPurgeExecutor(operations);
  const assertOwnership = async () => {
    if (!owned) throw new ShopRemovalOwnershipLost();
  };
  return {
    operations,
    reservations,
    steps,
    tx,
    loseOwnership: () => {
      owned = false;
    },
    run: () =>
      execute({
        claim,
        signal: controller.signal,
        assertOwnership,
        withOwnership: async (callback) => {
          await assertOwnership();
          return callback(tx as unknown as Prisma.TransactionClient);
        },
      }),
  };
}

describe("shop purge executor", () => {
  it("blocks unresolved reservations before creating a plan or removing records", async () => {
    const test = setup();
    test.reservations.mockResolvedValue(1);
    await expect(test.run()).rejects.toMatchObject({
      code: "PURGE_CREDITS_UNSETTLED",
    });
    expect(test.operations.inventory).not.toHaveBeenCalled();
    expect(test.tx.shop.delete).not.toHaveBeenCalled();
    expect(test.tx.shopRemovalEvent.create).not.toHaveBeenCalled();
  });

  it("resumes a partially completed plan without losing zero credits or deleting a shared object", async () => {
    const test = setup();
    const sharedObject = new Set(["shop-A", "shop-B"]);
    test.operations.purgeChildren.mockImplementation(async () => {
      sharedObject.delete("shop-A");
    });
    test.operations.removeExternal
      .mockImplementationOnce(async () => true)
      .mockResolvedValueOnce(false);
    await expect(test.run()).rejects.toMatchObject({
      code: "PURGE_EXTERNAL_NOT_VERIFIED",
    });
    expect(test.steps).toHaveLength(3);
    expect(
      test.steps.find((step) => step.stepKey === DATABASE_PREPARED)
        ?.completedAt,
    ).toBeInstanceOf(Date);
    expect(test.tx.shopRemoval.update).toHaveBeenCalledWith({
      where: { id: "ledger-1" },
      data: { remainingLifetimeCredits: 0 },
    });
    expect(test.tx.shop.delete).not.toHaveBeenCalled();

    await test.run();
    expect(test.operations.purgeChildren).toHaveBeenCalledOnce();
    expect(test.operations.removeExternal).toHaveBeenCalledTimes(3);
    expect(test.tx.session.deleteMany).toHaveBeenCalledWith({
      where: { shop: warehouse },
    });
    expect(test.tx.shop.delete).toHaveBeenCalledWith({
      where: { id: "shop-A" },
    });
    expect(test.tx.shopRemovalEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "REMOVAL_COMPLETED",
        installationGeneration: 2,
      }),
    });
    expect(test.steps).toHaveLength(0);
    expect([...sharedObject]).toEqual(["shop-B"]);
  });

  it("stops before deleting operational children if the database rejects the history claim", async () => {
    const test = setup();
    const rejected = new Error(
      "Shop removal history requires a current authenticated claim",
    );
    test.tx.$queryRaw.mockImplementation(async (query) => {
      if (query.join("").includes("purge_shop_immutable_history"))
        throw rejected;
      return [];
    });
    await expect(test.run()).rejects.toBe(rejected);
    expect(test.operations.purgeChildren).not.toHaveBeenCalled();
    expect(test.operations.removeExternal).not.toHaveBeenCalled();
    expect(test.tx.shop.delete).not.toHaveBeenCalled();
  });

  it("stops before finalizing when another attempt takes ownership", async () => {
    const test = setup();
    test.operations.removeExternal.mockImplementationOnce(async () => {
      test.loseOwnership();
      return true;
    });
    await expect(test.run()).rejects.toBeInstanceOf(ShopRemovalOwnershipLost);
    expect(test.tx.shopRemovalCleanupStep.update).not.toHaveBeenCalled();
    expect(test.tx.shop.delete).not.toHaveBeenCalled();
  });

  it("rejects a stored locator if somebody substitutes a different resource", async () => {
    const test = setup();
    const step = externalCleanupStep(objects[0]);
    test.steps.push(
      {
        id: "prepared",
        stepKey: DATABASE_PREPARED,
        locator: {},
        completedAt: new Date(),
      },
      {
        id: "invalid",
        ...step,
        locator: { ...step.locator, key: "other-shop.jpg" },
      },
    );
    await expect(test.run()).rejects.toThrow(
      "Invalid shop removal cleanup locator",
    );
    expect(test.operations.removeExternal).not.toHaveBeenCalled();
    expect(test.tx.shop.delete).not.toHaveBeenCalled();
  });
});
