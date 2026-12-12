import { lockInstalledShop } from "../shop-removal/lifetime-credits.js";
import { Prisma, SubscriptionProjectionStatus } from "@prisma/client";
import { BillingPlanMaterializationService } from "../billing-plan-materialization.service.js";
import type { PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";

import type { PartnerSubscription } from "../../providers/shopify-partner-billing.provider.js";
import { ensureCurrentBillingPeriodProjection } from "../current-billing-period-projection.service.js";
import { ensureLifetimeFreeCounterForMappedSubscription } from "./lifetime-free-counter-repair.js";
import {
  readLockedGenericSubscription,
  type GenericExistingSubscription,
} from "./generic-subscription-lock.js";
import {
  hasValidProviderBillingCycle,
  type ObservedBillingPlan,
  type ObservedPlanProjection,
} from "./observed-plan-projection.js";
import type { BillingReconciliationSchedulerService } from "./reconciliation-scheduler.service.js";
import { resolveShopifyUsageEventMapping } from "./shopify-usage-event-mapping.js";
import { retireUnmappedCurrentPeriod } from "../billing-period-transition/retire-unmapped-current-period.js";

const GENERIC_PROJECTION_RETRY_MS = 60 * 1000;

type GenericSubscriptionProjectionDatabase = Pick<
  PrismaClient,
  "$transaction" | "billingPlan" | "merchantPricingPlan" | "subscription"
>;
type ReconciliationScheduler = Pick<
  BillingReconciliationSchedulerService,
  "enqueue"
> &
  Partial<
    Pick<BillingReconciliationSchedulerService, "publishCommittedFailure">
  >;

type GenericSubscriptionProjectionInput = {
  shopId: string;
  provider: PartnerSubscription;
  plan: ObservedBillingPlan | null;
  existing: GenericExistingSubscription | null;
  projection: ObservedPlanProjection;
  now: Date;
};

export type GenericSubscriptionProjectionResult = {
  billingPeriodId: string | null;
  packMeterHandle: string | null;
};

export class GenericSubscriptionProjectionService {
  constructor(
    private readonly database: GenericSubscriptionProjectionDatabase,
    private readonly scheduler: ReconciliationScheduler,
    private readonly logger: StructuredLogger,
  ) {}

  async reconcile(
    input: GenericSubscriptionProjectionInput,
  ): Promise<GenericSubscriptionProjectionResult> {
    const { shopId, provider, plan, existing, projection, now } = input;
    const existingPending = provider.pendingPlanHandle
      ? await this.database.billingPlan.findUnique({
          where: { shopifyPlanHandle: provider.pendingPlanHandle },
          select: { id: true, active: true },
        })
      : null;
    const pendingPlan =
      existingPending ??
      (provider.pendingPlanHandle
        ? await new BillingPlanMaterializationService(
            this.database,
            this.logger,
          ).materializeIfMissing(provider.pendingPlanHandle)
        : null);

    if (projection.executableMapped && plan) {
      if (!hasValidProviderBillingCycle(provider)) {
        return this.recordMissingBillingCycle(shopId, provider, existing, now);
      }
      return this.materialiseMappedProjection({
        shopId,
        provider,
        plan,
        existing,
        pendingPlan,
        projection,
        now,
      });
    }

    const committedSubscriptionId = await this.recordFailClosedProjection({
      shopId,
      provider,
      plan,
      existing,
      pendingPlan,
      projection,
      now,
    });
    if (
      committedSubscriptionId &&
      (projection.status === SubscriptionProjectionStatus.UNMAPPED ||
        projection.syncErrorCode)
    ) {
      await this.scheduler.publishCommittedFailure?.(
        shopId,
        committedSubscriptionId,
      );
    }

    return {
      billingPeriodId: null,
      packMeterHandle: plan?.active
        ? (plan.shopifyRecoveryCreditPackEventHandle ?? null)
        : null,
    };
  }

  private async recordFailClosedProjection(input: {
    shopId: string;
    provider: PartnerSubscription;
    plan: ObservedBillingPlan | null;
    existing: GenericExistingSubscription | null;
    pendingPlan: { id: string; active: boolean } | null;
    projection: ObservedPlanProjection;
    now: Date;
  }): Promise<string | null> {
    const { shopId, provider, plan, existing, pendingPlan, projection, now } =
      input;
    return this.database.$transaction(
      async (transaction: Prisma.TransactionClient) => {
        const current = await readLockedGenericSubscription(
          transaction,
          shopId,
          existing,
        );
        if (!current) return null;
        const usageEventMapping = await resolveShopifyUsageEventMapping(
          transaction,
          provider.planHandle,
          provider.usageEventHandles,
        );
        if (projection.status === SubscriptionProjectionStatus.UNMAPPED) {
          await retireUnmappedCurrentPeriod(transaction, {
            subscriptionId: current.id,
            billingPeriodId: current.billingPeriodId,
            now,
          });
        }
        await transaction.subscription.update({
          where: { id: current.id },
          data: {
            ...this.failClosedProjectionData(
              provider,
              plan,
              pendingPlan,
              projection,
              now,
            ),
            unmappedShopifyUsageEventHandles:
              usageEventMapping.unmappedProviderHandles,
          },
        });
        return current.id;
      },
    );
  }

  private async recordMissingBillingCycle(
    shopId: string,
    provider: PartnerSubscription,
    existing: GenericExistingSubscription | null,
    now: Date,
  ): Promise<GenericSubscriptionProjectionResult> {
    const failed = await this.database.$transaction(
      async (transaction: Prisma.TransactionClient) => {
        const current = await readLockedGenericSubscription(
          transaction,
          shopId,
          existing,
        );
        if (!current) return { kind: "stale" as const };

        const usageEventMapping = await resolveShopifyUsageEventMapping(
          transaction,
          provider.planHandle,
          provider.usageEventHandles,
        );
        const nextReconcileAt = new Date(
          now.getTime() + GENERIC_PROJECTION_RETRY_MS,
        );
        await transaction.subscription.update({
          where: { id: current.id },
          data: {
            unmappedShopifyUsageEventHandles:
              usageEventMapping.unmappedProviderHandles,
            status: SubscriptionProjectionStatus.SYNC_ERROR,
            observedShopifyPlanHandle: provider.planHandle,
            lastSyncErrorCode: "MISSING_BILLING_CYCLE",
            lastSyncErrorAt: now,
            lastSyncedAt: now,
            nextReconcileAt,
          },
        });
        return {
          kind: "failed" as const,
          subscriptionId: current.id,
          nextReconcileAt,
        };
      },
    );

    if (failed.kind === "failed") {
      await this.scheduler.enqueue(
        shopId,
        failed.subscriptionId,
        failed.nextReconcileAt,
        now,
      );
      await this.scheduler.publishCommittedFailure?.(
        shopId,
        failed.subscriptionId,
      );
    }
    return {
      billingPeriodId: existing?.billingPeriodId ?? null,
      packMeterHandle: null,
    };
  }

  private async materialiseMappedProjection(input: {
    shopId: string;
    provider: PartnerSubscription & {
      currentPeriodStart: Date;
      currentPeriodEnd: Date;
    };
    plan: ObservedBillingPlan;
    existing: GenericExistingSubscription | null;
    pendingPlan: { id: string; active: boolean } | null;
    projection: ObservedPlanProjection;
    now: Date;
  }): Promise<GenericSubscriptionProjectionResult> {
    const { shopId, provider, plan, existing, pendingPlan, projection, now } =
      input;
    const result = await this.database.$transaction(
      async (transaction: Prisma.TransactionClient) => {
        const installation = await lockInstalledShop(transaction, shopId);
        if (installation === null) return { kind: "stale" as const };
        const current = await readLockedGenericSubscription(
          transaction,
          shopId,
          existing,
        );
        if (!current) return { kind: "stale" as const };

        const usageEventMapping = await resolveShopifyUsageEventMapping(
          transaction,
          provider.planHandle,
          provider.usageEventHandles,
        );
        const lifetimeCounter =
          await ensureLifetimeFreeCounterForMappedSubscription(
            transaction,
            shopId,
            installation,
          );
        if (lifetimeCounter.kind === "history-conflict") {
          await transaction.subscription.update({
            where: { id: current.id },
            data: {
              unmappedShopifyUsageEventHandles:
                usageEventMapping.unmappedProviderHandles,
              status: SubscriptionProjectionStatus.SYNC_ERROR,
              lastSyncErrorCode: "LIFETIME_FREE_COUNTER_HISTORY_CONFLICT",
              lastSyncErrorAt: now,
              lastSyncedAt: now,
              nextReconcileAt: null,
            },
          });
          return {
            kind: "lifetime-counter-conflict" as const,
            subscriptionId: current.id,
          };
        }

        const period = await ensureCurrentBillingPeriodProjection(transaction, {
          shopId,
          subscriptionId: current.id,
          periodStart: provider.currentPeriodStart,
          periodEnd: provider.currentPeriodEnd,
          providerPlanHandle: provider.planHandle,
          plan,
        });
        if (period.kind === "CONFLICT") {
          const nextReconcileAt = new Date(
            now.getTime() + GENERIC_PROJECTION_RETRY_MS,
          );
          await transaction.subscription.update({
            where: { id: current.id },
            data: {
              unmappedShopifyUsageEventHandles:
                usageEventMapping.unmappedProviderHandles,
              status: SubscriptionProjectionStatus.SYNC_ERROR,
              lastSyncErrorCode: "BILLING_PERIOD_PLAN_CONFLICT",
              lastSyncErrorAt: now,
              lastSyncedAt: now,
              nextReconcileAt,
            },
          });
          return {
            kind: "conflict" as const,
            subscriptionId: current.id,
            nextReconcileAt,
          };
        }

        await transaction.subscription.update({
          where: { id: current.id },
          data: {
            unmappedShopifyUsageEventHandles:
              usageEventMapping.unmappedProviderHandles,
            planId: plan.id,
            observedShopifyPlanHandle: provider.planHandle,
            status: projection.status,
            billingPeriodId: period.billingPeriodId,
            currentPeriodStart: provider.currentPeriodStart,
            currentPeriodEnd: provider.currentPeriodEnd,
            trialEndsAt: provider.trialEndsAt,
            cancelAtPeriodEnd: provider.cancelAtPeriodEnd,
            providerSubscriptionId: provider.providerSubscriptionId,
            lastSyncedAt: now,
            lastSyncErrorCode: null,
            lastSyncErrorAt: null,
            pendingShopifyPlanHandle: provider.pendingPlanHandle,
            pendingPlanId: pendingPlan?.active ? pendingPlan.id : null,
            pendingEffectiveAt: provider.pendingEffectiveAt,
          },
        });
        return {
          kind: "ready" as const,
          billingPeriodId: period.billingPeriodId,
        };
      },
    );

    if (result.kind === "conflict") {
      await this.scheduler.enqueue(
        shopId,
        result.subscriptionId,
        result.nextReconcileAt,
        now,
      );
      await this.scheduler.publishCommittedFailure?.(
        shopId,
        result.subscriptionId,
      );
      return { billingPeriodId: null, packMeterHandle: null };
    }
    if (result.kind === "lifetime-counter-conflict") {
      await this.scheduler.publishCommittedFailure?.(
        shopId,
        result.subscriptionId,
      );
      this.logger.warn(
        "billing.subscription_reconciliation.lifetime_free_counter_history_conflict",
        { shopId },
      );
      return {
        billingPeriodId: existing?.billingPeriodId ?? null,
        packMeterHandle: null,
      };
    }
    if (result.kind === "ready") {
      return {
        billingPeriodId: result.billingPeriodId,
        packMeterHandle: plan.shopifyRecoveryCreditPackEventHandle ?? null,
      };
    }
    return {
      billingPeriodId: null,
      packMeterHandle: plan.shopifyRecoveryCreditPackEventHandle ?? null,
    };
  }

  private failClosedProjectionData(
    provider: PartnerSubscription,
    plan: ObservedBillingPlan | null,
    pendingPlan: { id: string; active: boolean } | null,
    projection: ObservedPlanProjection,
    now: Date,
  ) {
    return {
      planId: projection.planUsable ? (plan?.id ?? null) : null,
      observedShopifyPlanHandle: provider.planHandle,
      status: projection.status,
      billingPeriodId: null,
      currentPeriodStart:
        projection.status === SubscriptionProjectionStatus.UNMAPPED
          ? null
          : provider.currentPeriodStart,
      currentPeriodEnd:
        projection.status === SubscriptionProjectionStatus.UNMAPPED
          ? null
          : provider.currentPeriodEnd,
      trialEndsAt:
        projection.status === SubscriptionProjectionStatus.UNMAPPED
          ? null
          : provider.trialEndsAt,
      cancelAtPeriodEnd: provider.cancelAtPeriodEnd,
      providerSubscriptionId: provider.providerSubscriptionId,
      lastSyncedAt: now,
      lastSyncErrorCode: projection.syncErrorCode,
      lastSyncErrorAt: projection.syncErrorCode ? now : null,
      pendingShopifyPlanHandle: provider.pendingPlanHandle,
      pendingPlanId: pendingPlan?.active ? pendingPlan.id : null,
      pendingEffectiveAt: provider.pendingEffectiveAt,
      ...(projection.syncErrorCode ? {} : { nextReconcileAt: null }),
    };
  }
}
