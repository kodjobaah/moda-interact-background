import { expect, it, vi } from "vitest";
import type { CandidateFacadeContext } from "../pending-recovery-candidate.service.test.js";
import { SHOPIFY_VERIFICATION_DELAYS_MS } from "../../../../src/domain/shopify-abandoned-verification-retry.js";

export function registerLookupRecoveryCases(context: CandidateFacadeContext) {
  const { serviceModule, queueInstance, domainModule, redisZsets } = context;
  const service = serviceModule.pendingRecoveryCandidateService;
  const firstActivity = "2026-11-30T10:00:00.000Z";
  const laterActivity = "2026-11-30T10:01:00.000Z";
  const url = "https://shop.example/recover";
  const checkout = {
    shopDomain: "shop.myshopify.com",
    checkoutToken: "lookup-recovery",
    cartToken: "lookup-cart",
    checkoutCreatedAt: firstActivity,
    abandonedCheckoutUrl: url,
    activityAt: firstActivity,
  };
  const identity = { shopId: "shop_1", checkoutToken: checkout.checkoutToken };

  async function createIncomplete() {
    const result = await service.scheduleFromCheckoutCreated({
      ...checkout,
      checkoutCreatedAt: null,
      abandonedCheckoutUrl: null,
    });
    if (result.outcome !== "enqueued")
      throw new Error("Expected new candidate");
    return result;
  }

  it("retains existing lookup fields when a newer checkout-created event omits them", async () => {
    const first = await service.scheduleFromCheckoutCreated(checkout);
    if (first.outcome !== "enqueued") throw new Error("Expected new candidate");
    const second = await service.scheduleFromCheckoutCreated({
      ...checkout,
      checkoutCreatedAt: null,
      abandonedCheckoutUrl: null,
      activityAt: laterActivity,
    });
    expect(second).toMatchObject({
      outcome: "refreshed",
      jobId: first.jobId,
      candidate: {
        checkoutCreatedAt: firstActivity,
        abandonedCheckoutUrl: url,
        lastActivityAt: laterActivity,
      },
    });
    expect(queueInstance.jobs.get(first.jobId)?.data).toMatchObject({
      checkoutCreatedAt: firstActivity,
      abandonedCheckoutUrl: url,
    });
    expect(queueInstance.addCalls).toHaveLength(1);
  });

  it("retains newer lookup context on an older conflicting checkout-created event", async () => {
    await service.scheduleFromCheckoutCreated({
      ...checkout,
      activityAt: laterActivity,
    });
    const refreshed = await service.scheduleFromCheckoutCreated({
      ...checkout,
      abandonedCheckoutUrl: "https://shop.example/older-recover",
      checkoutCreatedAt: "2026-11-30T09:00:00.000Z",
    });
    expect(refreshed).toMatchObject({
      candidate: {
        abandonedCheckoutUrl: url,
        checkoutCreatedAt: firstActivity,
        lastActivityAt: laterActivity,
      },
    });
  });

  it("enriches a delayed verification candidate from a replay without resetting the retry clock or due time", async () => {
    const first = await createIncomplete();
    const job = queueInstance.jobs.get(first.jobId)!;
    const now = Date.parse(laterActivity);
    const move = vi.fn(async (updated, _dueAtMs) => job.updateData(updated));
    await expect(
      service.deferShopifyVerification(first.candidate, first.jobId, move, now),
    ).resolves.toMatchObject({ kind: "deferred" });
    const shopIndex = redisZsets.get(
      domainModule.pendingCandidateShopIndexKey(identity.shopId),
    );
    const dueAtMs = shopIndex?.get(first.jobId);
    const verification = { firstAttemptAtMs: now, deferrals: 1 };
    const refreshed = await service.scheduleFromCheckoutCreated(checkout);
    expect(refreshed).toMatchObject({
      outcome: "refreshed",
      jobId: first.jobId,
      candidate: {
        abandonedCheckoutUrl: url,
        checkoutCreatedAt: firstActivity,
        shopifyVerification: verification,
      },
    });
    expect(job.data).toMatchObject({
      abandonedCheckoutUrl: url,
      shopifyVerification: verification,
    });
    expect(job.delayChanges).toHaveLength(0);
    expect(shopIndex?.get(first.jobId)).toBe(dueAtMs);
  });

  it("preserves a late checkout-created enrichment by scheduling an indexed successor to an active job", async () => {
    const first = await createIncomplete();
    const job = queueInstance.jobs.get(first.jobId)!;
    job.state = "active";
    const second = await service.scheduleFromCheckoutCreated(checkout);
    if (second.outcome !== "enqueued" && second.outcome !== "refreshed")
      throw new Error("Expected a successor");
    expect(second.jobId).not.toBe(first.jobId);
    expect(second.candidate).toMatchObject({
      abandonedCheckoutUrl: url,
      checkoutCreatedAt: firstActivity,
    });
    expect(job.data.abandonedCheckoutUrl).toBeNull();
    const move = vi.fn(async () => undefined);
    await expect(
      service.deferShopifyVerification(first.candidate, first.jobId, move),
    ).resolves.toEqual({ kind: "superseded" });
    expect(move).not.toHaveBeenCalled();
    await service.handleCandidateMatured(first.candidate, first.jobId);
    expect(await service.findCandidateJobIdByCheckout(identity)).toBe(
      second.jobId,
    );
    // Further replays must address the successor, not re-index the base job.
    const third = await service.scheduleFromCheckoutCreated({
      ...checkout,
      abandonedCheckoutUrl: null,
      checkoutCreatedAt: null,
    });
    expect(third).toMatchObject({
      jobId: second.jobId,
      candidate: { abandonedCheckoutUrl: url },
    });
    expect(queueInstance.addCalls).toHaveLength(2);
  });

  it("does not erase hints supplied just as a worker acquired its job", async () => {
    const first = await createIncomplete();
    const job = queueInstance.jobs.get(first.jobId)!;
    await job.updateData({
      ...job.data,
      abandonedCheckoutUrl: url,
      checkoutCreatedAt: firstActivity,
    });
    job.state = "active";
    const move = vi.fn(async (updated, _dueAtMs) => job.updateData(updated));
    await expect(
      service.deferShopifyVerification(
        first.candidate,
        first.jobId,
        move,
        Date.parse(laterActivity),
      ),
    ).resolves.toMatchObject({ kind: "deferred" });
    expect(move).toHaveBeenCalledWith(
      expect.objectContaining({
        abandonedCheckoutUrl: url,
        checkoutCreatedAt: firstActivity,
      }),
      expect.any(Number),
    );
  });

  it("respects newer activity written during the delayed-to-active transition", async () => {
    const first = await createIncomplete();
    const job = queueInstance.jobs.get(first.jobId)!;
    await job.updateData({ ...job.data, lastActivityAt: laterActivity });
    job.state = "active";
    const now = Date.parse(laterActivity) + 1000;
    const dueAtMs = Date.parse(laterActivity) + 45 * 60_000;
    const move = vi.fn(async (updated, _dueAtMs) => job.updateData(updated));
    await expect(
      service.deferShopifyVerification(first.candidate, first.jobId, move, now),
    ).resolves.toEqual({ kind: "activity-rescheduled", dueAtMs });
    expect(job.data).toMatchObject({ lastActivityAt: laterActivity });
    expect(job.data).not.toHaveProperty("shopifyVerification");
  });

  it("uses one bounded episode across repeated lookup-unavailable results and retains indexes until terminal cleanup", async () => {
    const first = await createIncomplete();
    const job = queueInstance.jobs.get(first.jobId)!;
    const move = vi.fn(async (updated, _dueAtMs) => job.updateData(updated));
    let now = Date.parse(laterActivity);
    for (const delay of SHOPIFY_VERIFICATION_DELAYS_MS) {
      const result = await service.deferShopifyVerification(
        job.data,
        first.jobId,
        move,
        now,
      );
      expect(result).toMatchObject({ kind: "deferred", dueAtMs: now + delay });
      now += delay;
      expect(await service.findCandidateJobIdByCheckout(identity)).toBe(
        first.jobId,
      );
    }
    await expect(
      service.deferShopifyVerification(job.data, first.jobId, move, now),
    ).resolves.toEqual({ kind: "exhausted" });
    expect(move).toHaveBeenCalledTimes(SHOPIFY_VERIFICATION_DELAYS_MS.length);
    await service.handleCandidateMatured(job.data, first.jobId);
    expect(await service.findCandidateJobIdByCheckout(identity)).toBeNull();
    expect(
      redisZsets.has(
        domainModule.pendingCandidateShopIndexKey(identity.shopId),
      ),
    ).toBe(false);
  });

  it("does not reschedule a checkout-created event after an order is recorded", async () => {
    await service.markOrderProcessed(identity.shopId, identity.checkoutToken);
    await expect(
      service.scheduleFromCheckoutCreated(checkout),
    ).resolves.toMatchObject({ outcome: "discarded-order-completed" });
    expect(queueInstance.addCalls).toHaveLength(0);
  });

  it("preserves the delayed verification window when a late update reaches scheduling after deferral", async () => {
    const first = await createIncomplete();
    const job = queueInstance.jobs.get(first.jobId)!;
    const now = Date.parse(laterActivity);
    const move = vi.fn(async (updated, _dueAtMs) => job.updateData(updated));
    await service.deferShopifyVerification(
      first.candidate,
      first.jobId,
      move,
      now,
    );
    const refreshed = await service.scheduleFromCheckoutUpdated(checkout);
    expect(refreshed).toMatchObject({
      jobId: first.jobId,
      candidate: {
        abandonedCheckoutUrl: url,
        checkoutCreatedAt: firstActivity,
        shopifyVerification: { firstAttemptAtMs: now, deferrals: 1 },
      },
    });
    expect(job.delayChanges).toHaveLength(0);
    expect(
      redisZsets
        .get(domainModule.pendingCandidateShopIndexKey(identity.shopId))
        ?.get(first.jobId),
    ).toBe(now + SHOPIFY_VERIFICATION_DELAYS_MS[0]);
  });
}
