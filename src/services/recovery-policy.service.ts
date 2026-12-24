import type { RecoveryOfferMode } from "@prisma/client";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import prisma from "../lib/db.js";
import { deliverableWooCode } from "../providers/woo-coupon-normalization.js";
import { resolveDeploymentEnvironmentName } from "../runtime/deployment-environment.js";
import { readRecoveryExecutionPolicy } from "./platform-configuration/consumers.js";
import type { RecoveryExecutionPolicy } from "./platform-configuration/contracts.js";

const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

export type RecoveryPolicySnapshot = {
  recoveryDelayMinutes: number;
  recoveryOfferMode: RecoveryOfferMode;
  authorisedDiscountIds: string[];
  fixedDiscountId: string | null;
  followUpEnabled: boolean;
  followUpDelayMinutes: number | null;
  source: "MERCHANT" | "ADMIN_OVERRIDE";
  offerSnapshot: Record<string, unknown> | null;
};

export class RecoveryPolicyService {
  constructor(
    private readonly database = prisma,
    private readonly readExecutionPolicy?: () => Promise<RecoveryExecutionPolicy>,
  ) {}

  async resolve(
    shopId: string,
    now = new Date(),
  ): Promise<RecoveryPolicySnapshot> {
    const resolveDefault = async (): Promise<RecoveryPolicySnapshot> => ({
      recoveryDelayMinutes: this.readExecutionPolicy
        ? (await this.readExecutionPolicy()).recoveryDelayMinutes
        : 30,
      recoveryOfferMode: "NONE",
      authorisedDiscountIds: [],
      fixedDiscountId: null,
      followUpEnabled: false,
      followUpDelayMinutes: null,
      source: "MERCHANT",
      offerSnapshot: null,
    });
    if (
      !this.database.shopSettings ||
      !this.database.shopRecoveryPolicyOverride
    )
      return resolveDefault();

    const [settings, override] = await Promise.all([
      this.database.shopSettings.findUnique({ where: { shopId } }),
      this.database.shopRecoveryPolicyOverride.findUnique({
        where: { shopId },
        include: { fixedDiscount: { include: { catalogue: true } } },
      }),
    ]);
    const activeOverride =
      override && (!override.expiresAt || override.expiresAt > now)
        ? override
        : null;
    const source = activeOverride ?? settings;
    if (!source) return resolveDefault();

    const policy: RecoveryPolicySnapshot = {
      recoveryDelayMinutes: source.recoveryDelayMinutes,
      recoveryOfferMode: source.recoveryOfferMode,
      authorisedDiscountIds: [],
      fixedDiscountId: null,
      followUpEnabled: source.followUpEnabled,
      followUpDelayMinutes: source.followUpEnabled
        ? source.followUpDelayMinutes
        : null,
      source: activeOverride ? "ADMIN_OVERRIDE" : "MERCHANT",
      offerSnapshot: null,
    };
    if (policy.recoveryOfferMode !== "FIXED") return policy;

    const shop = await this.database.shop.findUnique({
      where: { id: shopId },
      select: { platform: true },
    });
    if (shop?.platform !== "WOOCOMMERCE" && shop?.platform !== "SHOPIFY")
      return policy;

    const woo = shop.platform === "WOOCOMMERCE";
    if (!activeOverride) {
      try {
        policy.authorisedDiscountIds = await this.readMerchantDiscountIds(
          shopId,
          woo,
          now,
        );
      } catch (error) {
        logger.warn("recovery_offer.selection_read_failed", {
          shopId,
          platform: shop.platform,
          errorType: error instanceof Error ? error.name : "unknown",
        });
      }
      return policy;
    }

    // Keep the single reference on override-sourced attempts for provenance.
    policy.fixedDiscountId = activeOverride.fixedDiscountId;
    const discount = activeOverride.fixedDiscount;
    if (
      discount &&
      discount.shopId === shopId &&
      discount.fixedSelectable &&
      discount.providerStatus === "ACTIVE" &&
      discount.unavailableAt === null &&
      discount.catalogue.status === "CURRENT" &&
      discount.lastSeenSyncGeneration === discount.catalogue.syncGeneration &&
      (discount.startsAt === null || discount.startsAt <= now) &&
      (discount.endsAt === null || discount.endsAt > now) &&
      (woo
        ? discount.shopifyDiscountNodeId.startsWith("woo:coupon:") &&
          discount.providerType === "WooCoupon:code" &&
          discount.method === "CODE" &&
          deliverableWooCode(discount.singleRedeemCode)
        : discount.shopifyDiscountNodeId.startsWith("gid://shopify/"))
    ) {
      policy.authorisedDiscountIds = [discount.id];
      policy.offerSnapshot = {
        id: discount.id,
        shopifyDiscountNodeId: discount.shopifyDiscountNodeId,
        method: discount.method,
        title: discount.title,
        summary: discount.summary,
        startsAt: discount.startsAt?.toISOString() ?? null,
        endsAt: discount.endsAt?.toISOString() ?? null,
        singleRedeemCode: discount.singleRedeemCode,
        providerSnapshot: discount.providerSnapshot,
      };
    }
    return policy;
  }

  private async readMerchantDiscountIds(
    shopId: string,
    woo: boolean,
    now: Date,
  ): Promise<string[]> {
    const catalogue = await this.database.shopifyDiscountCatalogue.findUnique({
      where: { shopId },
      select: { status: true, syncGeneration: true },
    });
    if (catalogue?.status !== "CURRENT") return [];

    const selected = await this.database.shopifyDiscount.findMany({
      where: {
        shopId,
        isAvailable: true,
        fixedSelectable: true,
        ...(woo
          ? { providerType: "WooCoupon:code" }
          : { shopifyDiscountNodeId: { startsWith: "gid://shopify/" } }),
        unavailableAt: null,
        providerStatus: "ACTIVE",
        lastSeenSyncGeneration: catalogue.syncGeneration,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: 50,
    });
    return selected.map((row) => row.id);
  }
}

export const recoveryPolicyService = new RecoveryPolicyService(
  prisma,
  readRecoveryExecutionPolicy,
);
