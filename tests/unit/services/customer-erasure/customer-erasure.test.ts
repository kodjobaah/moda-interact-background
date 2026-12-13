import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { CustomerErasureWorker } from "../../../../src/services/customer-erasure/customer-erasure.js";

vi.mock(
  "../../../../src/services/pending-recovery-candidate.service.js",
  () => ({
    pendingRecoveryCandidateService: { cancelCandidateByCheckout: vi.fn() },
  }),
);

function fixture() {
  const row = {
    id: "erasure",
    shopId: "shop-a",
    source: "SHOPIFY",
    status: "RUNNING",
    selectors: { platformCustomerId: "123", resolvedCustomerId: null },
    requestedAt: new Date("2026-12-12"),
    attemptCount: 1,
  };
  const tx = {
    $queryRaw: vi.fn(async () => [row]),
    customerErasure: { delete: vi.fn() },
    customerErasureStep: { create: vi.fn() },
    shopifyCustomerDataRequest: { deleteMany: vi.fn() },
  };
  const db = {
    $queryRaw: vi.fn(async () => [row]),
    $transaction: vi.fn(
      async (run: (transaction: typeof tx) => Promise<void>) => run(tx),
    ),
    shop: {
      findUnique: vi.fn(async () => ({
        id: row.shopId,
        domain: "shop-a.myshopify.com",
        platform: "SHOPIFY",
      })),
    },
    customerErasureStep: { findUnique: vi.fn(async () => null) },
    customerErasure: { updateMany: vi.fn() },
  };
  const log = vi.fn();
  const storage = vi.fn();
  const worker = new CustomerErasureWorker(
    db as unknown as PrismaClient,
    new Map(),
    storage,
    log,
  );
  return { worker, db, tx, storage, log };
}

describe("scheduled customer erasure", () => {
  it("removes matching exports even when Moda has no customer, then deletes the request", async () => {
    const f = fixture();
    await f.worker.runOnce();
    expect(f.tx.shopifyCustomerDataRequest.deleteMany).toHaveBeenCalledWith({
      where: {
        shopId: "shop-a",
        OR: [
          { shopifyCustomerId: { in: ["123", "gid://shopify/Customer/123"] } },
          { orderIds: { hasSome: [] } },
        ],
      },
    });
    expect(f.tx.customerErasureStep.create).toHaveBeenCalled();
    expect(f.tx.customerErasure.delete).toHaveBeenCalledWith({
      where: { id: "erasure" },
    });
    expect(f.storage).not.toHaveBeenCalled();
    expect(f.log).toHaveBeenCalledWith("customer_erasure.completed");
  });

  it("keeps a failed request for retry with no completion checkpoint", async () => {
    const f = fixture();
    f.tx.shopifyCustomerDataRequest.deleteMany.mockRejectedValueOnce(
      new Error("database unavailable"),
    );
    await f.worker.runOnce();
    expect(f.tx.customerErasure.delete).not.toHaveBeenCalled();
    expect(f.tx.customerErasureStep.create).not.toHaveBeenCalled();
    expect(f.db.customerErasure.updateMany).toHaveBeenCalledWith({
      where: {
        id: "erasure",
        status: "RUNNING",
        leaseToken: expect.any(String),
      },
      data: expect.objectContaining({
        status: "PENDING",
        leaseToken: null,
        leaseExpiresAt: null,
        lastFailureCode: "ERASURE_CLEANUP_RETRY",
      }),
    });
  });
});
