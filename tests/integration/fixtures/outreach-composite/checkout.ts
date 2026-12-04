import { randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type {
  RecoveryStage,
  VerifiedOfferPresentation,
  RecoveryTemplatePreparationInput,
} from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";
import type { RecoveryOfferPromise } from "../../../../src/services/recovery-template-integration/prepared-template-send.js";
import { readyEvaluation } from "../../../unit/fixtures/initial-outreach-evaluation.js";
import { InitialOutreachEvaluationResultSchema } from "@modainteract/moda-interact-shared/commerce/outreach";
import type { Catalogue } from "./catalogue.js";
export const platforms = ["SHOPIFY", "WOOCOMMERCE"] as const;
export const recipient = "447400123456";
export const brandName = "Demo Store";
export const basketSummary = "2 × Coat (Blue)";
export async function seedCheckout(
  db: PrismaClient,
  catalogue: Catalogue,
  wabaId: string,
  platform: (typeof platforms)[number],
  stage: RecoveryStage,
  offer: VerifiedOfferPresentation,
) {
  const suffix = randomUUID().replaceAll("-", "").slice(0, 10);
  const host =
    platform === "SHOPIFY"
      ? `p6-${suffix}.myshopify.com`
      : `p6-${suffix}.example.com`;
  const website = `https://${host}`;
  const domain = platform === "SHOPIFY" ? host : website;
  const shop = await db.shop.create({
    data: { domain, platform, defaultLanguageTag: "en" },
  });
  try {
    if (platform === "WOOCOMMERCE")
      await db.wooCommerceInstallation.create({
        data: {
          shopId: shop.id,
          canonicalSiteUrl: domain,
          credentialDigest: randomBytes(32),
        },
      });
    await db.shopBrand.create({ data: { shopId: shop.id, brandName } });
    await catalogue.assign(shop.id);
    const productId = platform === "SHOPIFY" ? "gid://shopify/Product/9" : "9";
    const variantId =
      platform === "SHOPIFY" ? "gid://shopify/ProductVariant/10" : "10";
    const lineItems = [
      {
        productId,
        variantId,
        title: "Coat",
        variantTitle: "Blue",
        quantity: 2,
        price: "12.00",
        selectedOptions: [{ name: "Colour", value: "Blue" }],
      },
    ];
    const checkoutUrl = `${website}/checkout/recovery-${suffix}`;
    const recovery = await db.checkoutRecovery.create({
      data: {
        shopId: shop.id,
        checkoutToken: suffix,
        generation: 1,
        status: stage === "INITIAL" ? "DETECTED" : "MESSAGE_SENT",
        currency: "GBP",
        totalPrice: "24.00",
        checkoutUrl,
        lineItems,
        lastExternalActivityAt: new Date(Date.now() - 60000),
      },
    });
    const conversation = await db.conversation.create({
      data: {
        type: "RECOVERY",
        shopId: shop.id,
        checkoutRecoveryId: recovery.id,
      },
    });
    const attempt = await db.recoveryOutreachAttempt.create({
      data: {
        checkoutRecoveryId: recovery.id,
        recipient,
        sequence: stage === "INITIAL" ? 1 : 2,
        trigger: stage === "INITIAL" ? "INITIAL" : "NO_RESPONSE_FOLLOW_UP",
        // Initial outreach is unclaimed; scheduled follow-ups carry the full
        // durable claim tuple required by RecoveryOutreachAttempt.
        ...(stage === "FOLLOW_UP"
          ? {
              initiatedBy: "AUTOMATION" as const,
              initiationKey: `scheduled-no-response:${recovery.id}`,
              claimedAt: new Date(),
            }
          : {}),
        configuredOfferMode:
          offer === "NO_OFFER" ? "NONE" : "AI_BEST_APPLICABLE",
        status: "PENDING",
      },
    });
    const now = new Date();
    const discount =
      offer === "NO_OFFER"
        ? null
        : { kind: offer, code: "SAVE10", description: "Verified discount" };
    const base = readyEvaluation(shop.id, attempt.id, lineItems, discount);
    const evaluation = InitialOutreachEvaluationResultSchema.parse({
      ...base,
      evaluatedAt: now.toISOString(),
      currentMerchandiseSubtotal: { amountDecimal: "24.00", currency: "GBP" },
      lines: base.lines.map((line) => ({
        ...line,
        productId,
        variantId,
        currentProduct: {
          ...line.currentProduct,
          productId,
          variantId,
          observedAt: now.toISOString(),
        },
      })),
    });
    if (evaluation.kind !== "ready")
      throw new Error("Invalid synthetic evaluation fixture");
    const request: RecoveryTemplatePreparationInput = {
      shopId: shop.id,
      senderWabaId: wabaId,
      stage,
      offerPresentation: offer,
      promotionTarget: "CHECKOUT",
      conversationLanguageTag: "en",
      merchantLanguageTag: "en",
      shopName: { shopId: shop.id, value: brandName },
      checkoutItems: { shopId: shop.id, lineItems },
      checkout: {
        shopId: shop.id,
        url: checkoutUrl,
        approvedHosts: [host],
        lastExternalActivityAt: recovery.lastExternalActivityAt,
        expiresAt: null,
        checkoutRecoveryLifetimeDays:
          catalogue.runtime.checkoutRecoveryLifetimeDays,
      },
      ...(discount
        ? {
            verifiedOffer: {
              shopId: shop.id,
              kind: offer,
              verified: true,
              verifiedAt: now,
              expiresAt: null,
              code: "SAVE10",
              description: discount.description,
            },
          }
        : {}),
      outreachEvaluation: evaluation,
      productImage: {
        shopId: shop.id,
        checkoutRecoveryId: recovery.id,
        outreachAttemptId: attempt.id,
        generation: 1,
        productId,
        variantId,
        stage,
      },
    };
    const promise: RecoveryOfferPromise =
      offer === "NO_OFFER"
        ? { kind: "NO_OFFER" }
        : offer === "CODE_OFFER"
          ? {
              kind: offer,
              promotionTarget: "CHECKOUT",
              providerDiscountId: "provider-1",
              code: "SAVE10",
            }
          : {
              kind: offer,
              promotionTarget: "CHECKOUT",
              providerDiscountId: "provider-1",
            };
    return {
      shop,
      recovery,
      conversation,
      attempt,
      request,
      promise,
      website,
      checkoutUrl,
      lineItems,
      async close() {
        await db.shop.delete({ where: { id: shop.id } });
      },
    };
  } catch (error) {
    await db.shop.delete({ where: { id: shop.id } });
    throw error;
  }
}
