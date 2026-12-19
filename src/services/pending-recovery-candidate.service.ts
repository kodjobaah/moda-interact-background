import {
  EVALUATE_PENDING_RECOVERY_JOB,
  PENDING_RECOVERY_CANDIDATE_QUEUE,
  type PendingRecoveryCandidate,
} from "../domain/pending-recovery-candidate.js";

import { Queue } from "bullmq";
import { mergeShopifyLookupContext } from "../domain/shopify-checkout-lookup-context.js";
import {
  nextShopifyVerificationRetry,
  SHOPIFY_VERIFICATION_HORIZON_MS,
  SHOPIFY_VERIFICATION_INDEX_CUSHION_MS,
} from "../domain/shopify-abandoned-verification-retry.js";
import { createBullMQTelemetry } from "@modainteract/moda-interact-shared/observability/bullmq";

import { connectionRedis } from "../lib/redis.js";
import { readRecoveryExecutionPolicy } from "./platform-configuration/consumers.js";
import type { CheckoutCreatedContractInput } from "../events/shopify-contract-adapter.js";
import { createPendingRecoveryCandidateJobId } from "@modainteract/moda-interact-shared/shopify/node";
import type { InternationalContext } from "@modainteract/moda-interact-shared/internationalization";
import { shopExecutionEligibilityService } from "./shop-execution-eligibility.service.js";
import { recoveryPolicyService } from "./recovery-policy.service.js";
import { PendingRecoveryCandidateIndexStore } from "./pending-recovery-candidate/candidate-index.store.js";
import { CheckoutOrderGuardService } from "./pending-recovery-candidate/checkout-order-guard.service.js";
import { PendingRecoveryCandidateLifecycleService } from "./pending-recovery-candidate/candidate-lifecycle.service.js";
import {
  PendingRecoveryCandidateActivityService,
  type CandidateActivityInput,
  type CandidateActivityResult,
} from "./pending-recovery-candidate/candidate-activity.service.js";
import {
  candidateActivityDueAtMs,
  canonicalCandidateActivityAt,
  maxCandidateActivityAt,
  mergeCandidateInternationalContext,
  optionalCandidateInternationalContext,
} from "./pending-recovery-candidate/candidate-activity.js";

const bullMQTelemetry = createBullMQTelemetry({
  serviceName: "moda-shopify-event-worker",
});

export type { CandidateActivityInput, CandidateActivityResult };

let pendingCandidateQueue: Queue<
  PendingRecoveryCandidate,
  void,
  string
> | null = null;

function getPendingCandidateQueue() {
  if (!pendingCandidateQueue) {
    pendingCandidateQueue = new Queue(PENDING_RECOVERY_CANDIDATE_QUEUE, {
      connection: connectionRedis,
      telemetry: bullMQTelemetry,
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: "exponential",
          delay: 1_000,
        },
        removeOnComplete: true,
        removeOnFail: false,
      },
    });
  }

  return pendingCandidateQueue;
}

export async function resetPendingCandidateQueueForTests() {
  await pendingCandidateQueue?.close();
  pendingCandidateQueue = null;
}

export class PendingRecoveryCandidateService {
  private readonly candidateLifecycleService: PendingRecoveryCandidateLifecycleService;
  private readonly candidateActivityService: PendingRecoveryCandidateActivityService;

  constructor(
    private readonly candidateIndexStore = new PendingRecoveryCandidateIndexStore(),
    private readonly checkoutOrderGuard = new CheckoutOrderGuardService(),
  ) {
    this.candidateLifecycleService =
      new PendingRecoveryCandidateLifecycleService({
        getQueue: () => getPendingCandidateQueue(),
        candidateIndexStore: this.candidateIndexStore,
        withCheckoutLock: (shopId, checkoutToken, callback) =>
          this.checkoutOrderGuard.withCheckoutLock(
            shopId,
            checkoutToken,
            callback,
          ),
      });
    this.candidateActivityService = new PendingRecoveryCandidateActivityService(
      {
        resolveCandidate: (input) =>
          this.candidateLifecycleService.resolve(input),
        withCheckoutLock: (shopId, checkoutToken, callback) =>
          this.checkoutOrderGuard.withCheckoutLock(
            shopId,
            checkoutToken,
            callback,
          ),
        cancelCandidate: (candidate) =>
          this.candidateLifecycleService.cancel(candidate),
        resolveDelayMinutes: async (shopId) =>
          (await recoveryPolicyService.resolve(shopId)).recoveryDelayMinutes,
        getQueue: () => getPendingCandidateQueue(),
        candidateIndexStore: this.candidateIndexStore,
      },
    );
  }

  async scheduleFromCheckoutCreated(
    input: CheckoutCreatedContractInput,
  ): Promise<
    | {
        outcome: "enqueued" | "refreshed";
        jobId: string;
        delayMinutes: number;
        candidate: PendingRecoveryCandidate;
      }
    | {
        outcome: "discarded-shop-unavailable";
        shopDomain: string;
        reason?:
          | "CONTRACT_REQUIRED"
          | "SUBSCRIPTION_FROZEN"
          | "SHOP_UNAVAILABLE"
          | "UNMAPPED_PLAN"
          | "SYNC_ERROR";
      }
    | { outcome: "discarded-subscription-frozen"; shopDomain: string }
    | { outcome: "discarded-order-completed"; shopDomain: string }
  > {
    const shopDomain = input.shopDomain.trim().toLowerCase();
    const shop =
      await shopExecutionEligibilityService.resolveShopByDomain(shopDomain);

    if (!shop) {
      throw new Error(`Shop not found for domain: ${shopDomain}`);
    }
    if (shop.status !== "ACTIVE") {
      return { outcome: "discarded-shop-unavailable", shopDomain };
    }
    const execution = shopExecutionEligibilityService.evaluateResolvedShop(
      shop,
      "recovery",
    );
    if (!execution.allowed) {
      if (execution.reason === "SUBSCRIPTION_FROZEN") {
        return { outcome: "discarded-subscription-frozen", shopDomain };
      }
      return {
        outcome: "discarded-shop-unavailable",
        shopDomain,
        reason: execution.reason,
      };
    }

    const policy = await recoveryPolicyService.resolve(shop.id);
    const delayMinutes = policy.recoveryDelayMinutes;
    const schedulingNow = Date.now();

    const candidate: PendingRecoveryCandidate = {
      shopId: shop.id,
      shopDomain,
      checkoutToken: input.checkoutToken,
      cartToken: input.cartToken,
      abandonedCheckoutUrl: input.abandonedCheckoutUrl,
      checkoutCreatedAt: input.checkoutCreatedAt,
      ...(input.internationalContext
        ? { internationalContext: input.internationalContext }
        : {}),
      lastActivityAt: canonicalCandidateActivityAt(
        input.activityAt,
        schedulingNow,
      ),
    };

    return this.checkoutOrderGuard.withCheckoutLock(
      candidate.shopId,
      candidate.checkoutToken,
      async () => {
        if (
          await this.checkoutOrderGuard.hasOrderProcessed(
            candidate.shopId,
            candidate.checkoutToken,
          )
        ) {
          return { outcome: "discarded-order-completed", shopDomain } as const;
        }
        return this.scheduleCreatedCandidate(
          candidate,
          delayMinutes,
          schedulingNow,
        );
      },
    );
  }

  private async scheduleCreatedCandidate(
    candidate: PendingRecoveryCandidate,
    delayMinutes: number,
    schedulingNow: number,
  ) {
    const queue = getPendingCandidateQueue();
    const legacyJobId = createPendingRecoveryCandidateJobId(
      candidate.shopId,
      candidate.checkoutToken,
    );
    const jobId = `${candidate.shopId}--${legacyJobId}`;

    const [newJob, legacyJob] = await Promise.all([
      queue.getJob(jobId),
      queue.getJob(legacyJobId),
    ]);
    // An indexed successor takes priority over the original checkout job ID.
    const indexedJobId =
      await this.candidateIndexStore.findByCheckout(candidate);
    const indexedJob =
      indexedJobId === jobId
        ? newJob
        : indexedJobId === legacyJobId
          ? legacyJob
          : indexedJobId
            ? await queue.getJob(indexedJobId)
            : null;
    const existingJob = indexedJob ?? newJob ?? legacyJob;
    const activeJobId =
      indexedJob && indexedJobId
        ? indexedJobId
        : newJob
          ? jobId
          : legacyJob
            ? legacyJobId
            : jobId;
    if (existingJob) {
      const existing = existingJob.data;
      if (
        existing.shopId !== candidate.shopId ||
        existing.checkoutToken !== candidate.checkoutToken
      ) {
        throw new Error("Pending Shopify candidate identity mismatch");
      }
      const previousCartToken = existing.cartToken;
      const previousActivityAt =
        existing.lastActivityAt ?? existing.checkoutCreatedAt;
      const newerActivity =
        !previousActivityAt ||
        Date.parse(candidate.lastActivityAt ?? "") >
          Date.parse(previousActivityAt);
      const lookupContext = mergeShopifyLookupContext(
        candidate,
        existing,
        newerActivity,
      );
      const lookupChanged =
        lookupContext.abandonedCheckoutUrl !== existing.abandonedCheckoutUrl ||
        lookupContext.checkoutCreatedAt !== existing.checkoutCreatedAt;
      const stateBeforeRefresh = await existingJob.getState();

      // Never replace the payload owned by an indexed active/waiting job. Use
      // the existing update/successor path so a worker holding the old payload
      // cannot remove or overwrite the newer candidate after materialization.
      if (indexedJob && ["active", "waiting"].includes(stateBeforeRefresh)) {
        if (newerActivity || lookupChanged) {
          return this.candidateLifecycleService.scheduleFromCheckoutUpdated(
            {
              ...candidate,
              ...lookupContext,
              ...(!newerActivity ? { cartToken: existing.cartToken } : {}),
            },
            delayMinutes,
          );
        }
        return {
          outcome: "refreshed" as const,
          jobId: activeJobId,
          delayMinutes,
          candidate: existing,
        };
      }

      // Duplicate/older events may supply missing lookup hints, but must not
      // restart a bounded verification episode or advance its scheduled retry.
      if (existing.shopifyVerification && !newerActivity) {
        const enriched = { ...existing, ...lookupContext };
        if (lookupChanged && stateBeforeRefresh === "delayed") {
          await existingJob.updateData(enriched);
        }
        return {
          outcome: "refreshed" as const,
          jobId: activeJobId,
          delayMinutes,
          candidate: stateBeforeRefresh === "delayed" ? enriched : existing,
        };
      }
      const effectiveLastActivityAt = maxCandidateActivityAt(
        previousActivityAt,
        candidate.lastActivityAt,
      );
      const effectiveCandidate = {
        ...candidate,
        ...lookupContext,
        cartToken: newerActivity
          ? (candidate.cartToken ?? existing.cartToken)
          : (existing.cartToken ?? candidate.cartToken),
        ...optionalCandidateInternationalContext(
          mergeCandidateInternationalContext(
            existing.internationalContext,
            candidate.internationalContext,
          ),
        ),
        lastActivityAt: effectiveLastActivityAt,
      };
      if (newJob && legacyJob && activeJobId === jobId) {
        await legacyJob.remove();
        await this.candidateIndexStore.removeShopMember(
          candidate.shopId,
          legacyJobId,
        );
      }
      if (
        previousCartToken &&
        previousCartToken !== effectiveCandidate.cartToken
      ) {
        await this.candidateIndexStore.removeCartAlias(
          candidate.shopId,
          previousCartToken,
        );
      }
      await existingJob.updateData(effectiveCandidate);
      const state = await existingJob.getState();
      if (state === "delayed") {
        const dueAtMs = candidateActivityDueAtMs(
          effectiveLastActivityAt,
          delayMinutes,
        );
        await existingJob.changeDelay(Math.max(0, dueAtMs - Date.now()));
      }

      await this.candidateIndexStore.upsert({
        candidate: effectiveCandidate,
        jobId: activeJobId,
        delayMinutes,
        dueAtMs:
          state === "delayed"
            ? candidateActivityDueAtMs(effectiveLastActivityAt, delayMinutes)
            : Date.now(),
        shouldIndexShop:
          state === "delayed" || state === "waiting" || state === "active",
      });

      return {
        outcome: "refreshed" as const,
        jobId: activeJobId,
        delayMinutes,
        candidate: effectiveCandidate,
      };
    }

    const dueAtMs = candidateActivityDueAtMs(
      candidate.lastActivityAt,
      delayMinutes,
    );
    await queue.add(EVALUATE_PENDING_RECOVERY_JOB, candidate, {
      jobId,
      delay: Math.max(0, dueAtMs - schedulingNow),
    });

    await this.candidateIndexStore.upsert({
      candidate,
      jobId,
      delayMinutes,
      dueAtMs,
      shouldIndexShop: true,
    });

    return {
      outcome: "enqueued" as const,
      jobId,
      delayMinutes,
      candidate,
    };
  }

  async scheduleFromCheckoutUpdated(input: {
    shopDomain: string;
    checkoutToken: string;
    cartToken?: string | null;
    checkoutCreatedAt?: string | null;
    abandonedCheckoutUrl?: string | null;
    activityAt: string;
    internationalContext?: InternationalContext;
  }) {
    const shopDomain = input.shopDomain.trim().toLowerCase();
    const shop =
      await shopExecutionEligibilityService.resolveShopByDomain(shopDomain);
    if (!shop) throw new Error(`Shop not found for domain: ${shopDomain}`);
    if (shop.status !== "ACTIVE") {
      return { outcome: "discarded-shop-unavailable", shopDomain } as const;
    }
    const execution = shopExecutionEligibilityService.evaluateResolvedShop(
      shop,
      "recovery",
    );
    if (!execution.allowed) {
      if (execution.reason === "SUBSCRIPTION_FROZEN") {
        return {
          outcome: "discarded-subscription-frozen",
          shopDomain,
        } as const;
      }
      return {
        outcome: "discarded-shop-unavailable",
        shopDomain,
        reason: execution.reason,
      } as const;
    }

    return this.checkoutOrderGuard.withCheckoutLock(
      shop.id,
      input.checkoutToken,
      async () => {
        if (
          await this.checkoutOrderGuard.hasOrderProcessed(
            shop.id,
            input.checkoutToken,
          )
        ) {
          return { outcome: "discarded-order-completed", shopDomain } as const;
        }

        const policy = await recoveryPolicyService.resolve(shop.id);
        const delayMinutes = policy.recoveryDelayMinutes;
        const candidate: PendingRecoveryCandidate = {
          shopId: shop.id,
          shopDomain,
          checkoutToken: input.checkoutToken,
          cartToken: input.cartToken ?? null,
          abandonedCheckoutUrl: input.abandonedCheckoutUrl ?? null,
          checkoutCreatedAt: input.checkoutCreatedAt ?? null,
          ...(input.internationalContext
            ? { internationalContext: input.internationalContext }
            : {}),
          lastActivityAt: canonicalCandidateActivityAt(input.activityAt),
        };
        return this.candidateLifecycleService.scheduleFromCheckoutUpdated(
          candidate,
          delayMinutes,
        );
      },
    );
  }

  async findCandidateJobIdByCheckout(input: {
    shopId: string;
    checkoutToken: string;
  }) {
    return this.candidateLifecycleService.findByCheckout(input);
  }

  async findCandidateJobIdByCart(input: { shopId: string; cartToken: string }) {
    return this.candidateLifecycleService.findByCart(input);
  }

  async refreshCandidateActivity(
    input: CandidateActivityInput,
  ): Promise<CandidateActivityResult> {
    return this.candidateActivityService.refresh(input);
  }

  async cancelCandidateByCart(input: {
    shopId: string;
    cartToken: string;
  }): Promise<
    | { outcome: "cancelled"; jobId: string }
    | { outcome: "not-found" }
    | { outcome: "not-reschedulable"; state: string; jobId: string }
  > {
    return this.candidateLifecycleService.cancelByCart(input);
  }

  async cancelCandidateByCheckout(input: {
    shopId: string;
    checkoutToken: string;
  }) {
    return this.candidateLifecycleService.cancelByCheckout(input);
  }

  /**
   * Resolve a pending candidate by checkout token, falling back to the
   * indexed cart-token correlation only when the checkout token is missing.
   *
   * ARCH-001-BACKGROUND-005. Both lookups are O(1) Redis index reads; no
   * BullMQ queue scan is performed. This lets the order path correlate an
   * order with a pending recovery candidate without scanning jobs.
   */
  async resolveCandidate(input: {
    shopId: string;
    checkoutToken: string | null;
    cartToken: string | null;
  }): Promise<{ jobId: string; candidate: PendingRecoveryCandidate } | null> {
    return this.candidateLifecycleService.resolve(input);
  }

  /**
   * Cancel a resolved pending candidate: remove the delayed BullMQ job and all
   * of its transient correlation aliases (checkout and cart indexes).
   */
  async cancelCandidate(input: {
    jobId: string;
    candidate: PendingRecoveryCandidate;
  }): Promise<{ removed: true }> {
    return this.candidateLifecycleService.cancel(input);
  }

  /**
   * Serialise a callback on a single checkout. Both the order path and the
   * candidate materialization path acquire this checkout-scoped mutex so an
   * order completing a checkout cannot race a recovery message for it.
   */
  async withCheckoutLock<T>(
    shopId: string,
    checkoutToken: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.checkoutOrderGuard.withCheckoutLock(shopId, checkoutToken, fn);
  }

  /**
   * Record that an order for a checkout has been processed. The candidate
   * materialization path reads this to suppress an inappropriate recovery
   * message when the order completed the checkout first.
   */
  async markOrderProcessed(shopId: string, checkoutToken: string) {
    await this.checkoutOrderGuard.markOrderProcessed(shopId, checkoutToken);
  }

  /**
   * True when an order for the checkout has already been processed. Used by the
   * materialization path as a checkout-scoped guard before creating a recovery.
   */
  async hasOrderProcessed(shopId: string, checkoutToken: string) {
    return this.checkoutOrderGuard.hasOrderProcessed(shopId, checkoutToken);
  }

  /** Reschedule the SAME active Shopify BullMQ job when lookup context or
   * authoritative provider confirmation is not yet available. The checkout
   * mutex serialises this transition with order completion and checkout updates.
   * The callback must update the payload and move it to delayed while the
   * worker still owns its BullMQ lock.
   */
  async deferShopifyVerification(
    candidate: PendingRecoveryCandidate,
    jobId: string,
    move: (updated: PendingRecoveryCandidate, dueAtMs: number) => Promise<void>,
    now = Date.now(),
  ): Promise<
    | { kind: "deferred"; dueAtMs: number; attempt: number }
    | { kind: "activity-rescheduled"; dueAtMs: number }
    | { kind: "exhausted" | "superseded" | "order-completed" }
  > {
    return this.checkoutOrderGuard.withCheckoutLock(
      candidate.shopId,
      candidate.checkoutToken,
      async () => {
        const indexed = await this.candidateIndexStore.findByCheckout({
          shopId: candidate.shopId,
          checkoutToken: candidate.checkoutToken,
        });
        if (indexed !== jobId) {
          await this.candidateIndexStore.removeShopMember(
            candidate.shopId,
            jobId,
          );
          return { kind: "superseded" } as const;
        }
        if (
          await this.checkoutOrderGuard.hasOrderProcessed(
            candidate.shopId,
            candidate.checkoutToken,
          )
        ) {
          return { kind: "order-completed" } as const;
        }
        // Reload under the checkout lock: a webhook can refresh a delayed job
        // just as BullMQ acquires it. Do not write the worker's older payload
        // back over more recent activity or newly supplied lookup context.
        const currentJob = await getPendingCandidateQueue().getJob(jobId);
        if (!currentJob) {
          await this.candidateIndexStore.remove(candidate, jobId);
          return { kind: "superseded" } as const;
        }
        const current = currentJob.data;
        if (
          current.shopId !== candidate.shopId ||
          current.checkoutToken !== candidate.checkoutToken
        ) {
          throw new Error("Pending Shopify candidate identity mismatch");
        }
        const observedActivity =
          candidate.lastActivityAt ?? candidate.checkoutCreatedAt;
        const currentActivity =
          current.lastActivityAt ?? current.checkoutCreatedAt;
        if (
          currentActivity &&
          (!observedActivity ||
            Date.parse(currentActivity) > Date.parse(observedActivity))
        ) {
          const { recoveryDelayMinutes } = await recoveryPolicyService.resolve(
            current.shopId,
          );
          const updated = { ...current };
          delete updated.shopifyVerification;
          const dueAtMs = Math.max(
            now + 1_000,
            candidateActivityDueAtMs(
              currentActivity,
              recoveryDelayMinutes,
              now,
            ),
          );
          await this.candidateIndexStore.upsert({
            candidate: updated,
            jobId,
            delayMinutes: recoveryDelayMinutes,
            dueAtMs,
            shouldIndexShop: true,
          });
          await move(updated, dueAtMs);
          return { kind: "activity-rescheduled", dueAtMs } as const;
        }
        const next = nextShopifyVerificationRetry(
          current.shopifyVerification ?? candidate.shopifyVerification,
          now,
        );
        if (!next) return { kind: "exhausted" } as const;
        const updated: PendingRecoveryCandidate = {
          ...current,
          shopifyVerification: next.state,
        };
        // Keep identity discoverable for the delayed attempt. The maturity worker
        // will perform the normal authorisation + completion checks on each retry.
        await this.candidateIndexStore.upsert({
          candidate: updated,
          jobId,
          delayMinutes: 0,
          dueAtMs: next.dueAtMs,
          shouldIndexShop: true,
          retentionMs:
            SHOPIFY_VERIFICATION_HORIZON_MS +
            SHOPIFY_VERIFICATION_INDEX_CUSHION_MS,
        });
        await move(updated, next.dueAtMs);
        return {
          kind: "deferred",
          dueAtMs: next.dueAtMs,
          attempt: next.state.deferrals + 1,
        } as const;
      },
    );
  }

  /** A policy hold is not an application failure or a new activity event.
   * Keep the same indexed candidate and move its active BullMQ job to delayed.
   * A concurrent checkout update or completed order retains priority. */
  async deferShopifyMarketing(
    candidate: PendingRecoveryCandidate,
    jobId: string,
    dueAtMs: number,
    move: (dueAtMs: number) => Promise<void>,
    initialMarketingHold = false,
  ): Promise<"deferred" | "superseded" | "order-completed"> {
    return this.checkoutOrderGuard.withCheckoutLock<
      "deferred" | "superseded" | "order-completed"
    >(candidate.shopId, candidate.checkoutToken, async () => {
      const indexed = await this.candidateIndexStore.findByCheckout(candidate);
      if (indexed !== jobId) return "superseded";
      if (
        await this.checkoutOrderGuard.hasOrderProcessed(
          candidate.shopId,
          candidate.checkoutToken,
        )
      )
        return "order-completed";
      if (!Number.isSafeInteger(dueAtMs))
        throw new Error("Invalid marketing deferral date");
      const nextDue = Math.max(dueAtMs, Date.now() + 1_000);
      await this.candidateIndexStore.upsert({
        candidate,
        jobId,
        delayMinutes: 0,
        dueAtMs: nextDue,
        shouldIndexShop: true,
        ...(initialMarketingHold ? { initialMarketingHold: true } as const : {}),
      });
      await move(nextDue);
      return "deferred";
    });
  }

  async handleCandidateMatured(
    candidate: PendingRecoveryCandidate,
    jobId?: string,
  ) {
    await this.checkoutOrderGuard.withCheckoutLock(
      candidate.shopId,
      candidate.checkoutToken,
      async () => {
        const currentJobId = await this.candidateIndexStore.findByCheckout({
          shopId: candidate.shopId,
          checkoutToken: candidate.checkoutToken,
        });
        if (!jobId || currentJobId === jobId) {
          await this.candidateIndexStore.remove(candidate, jobId);
        } else {
          // Remove the completed job's own shop member only; the current
          // checkout/cart aliases belong to a newer candidate.
          await this.candidateIndexStore.removeShopMember(
            candidate.shopId,
            jobId,
          );
        }
      },
    );
    return candidate;
  }
}

export const pendingRecoveryCandidateService =
  new PendingRecoveryCandidateService(
    new PendingRecoveryCandidateIndexStore(readRecoveryExecutionPolicy),
  );
