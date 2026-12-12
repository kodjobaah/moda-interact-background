import type { Prisma } from "@prisma/client";
import { ShopPurgeBlocked } from "./contracts.js";
import { deleteShopKnowledgeRows } from "./knowledge-cleanup.js";
import type { ShopPurgeScope } from "./purge-shop-generation.js";

export function ownedConversations(
  shopId: string,
): Prisma.ConversationWhereInput {
  return {
    OR: [
      { shopId },
      { checkoutRecovery: { shopId } },
      { customer: { shopId } },
    ],
  };
}

export async function purgeShopChildren(
  tx: Prisma.TransactionClient,
  scope: ShopPurgeScope,
): Promise<void> {
  const { shopId } = scope;
  const where = { shopId };
  const conversation = ownedConversations(shopId);

  await tx.$executeRaw`
    DELETE FROM support."MerchantTranslationReconciliationRequest" AS request
    USING support."MerchantMessageTranslation" AS translation,
      support."MerchantSupportMessage" AS message,
      support."MerchantSupportThread" AS thread
    WHERE request."translationId" = translation.id
      AND translation."messageId" = message.id
      AND message."threadId" = thread.id
      AND thread."shopId" = ${shopId}
  `;
  await tx.$executeRaw`
    DELETE FROM whatsapp."ConversationDeliveryStatusReceipt" AS receipt
    USING whatsapp."ConversationDeliveryPart" AS part,
      whatsapp."ConversationMessage" AS message,
      whatsapp."Conversation" AS conversation
    WHERE receipt."partId" IS NULL
      AND (receipt."providerAccountId", receipt."providerPhoneNumberId", receipt."providerMessageId")
        = (part."providerAccountId", part."providerPhoneNumberId", part."providerMessageId")
      AND part."messageId" = message.id
      AND message."conversationId" = conversation.id
      AND (
        conversation."shopId" = ${shopId}
        OR EXISTS (SELECT 1 FROM commerce."CheckoutRecovery" AS recovery
          WHERE recovery.id = conversation."checkoutRecoveryId" AND recovery."shopId" = ${shopId})
        OR EXISTS (SELECT 1 FROM commerce."Customer" AS customer
          WHERE customer.id = conversation."customerId" AND customer."shopId" = ${shopId})
      )
  `;

  const routes = await tx.recoverySenderRoute.findMany({
    where,
    select: { id: true, threadId: true },
  });
  const routeIds = routes.map(({ id }) => id);
  await tx.recoveryBasketRoutingTurn.deleteMany({
    where: {
      OR: [
        { routeId: { in: routeIds } },
        { promptScopeRouteId: { in: routeIds } },
        { selectedConversation: conversation },
      ],
    },
  });
  await tx.merchantConversationSendCommand.deleteMany({
    where: { conversation },
  });
  await tx.recoveryOutreachAttempt.deleteMany({
    where: { checkoutRecovery: where },
  });
  await tx.conversation.deleteMany({ where: conversation });
  await tx.recoverySenderRoute.deleteMany({ where });
  await tx.recoverySenderThread.deleteMany({
    where: {
      id: { in: routes.map(({ threadId }) => threadId) },
      routes: { none: {} },
    },
  });
  await tx.checkoutRecovery.deleteMany({ where });
  await tx.customer.deleteMany({ where });
  await tx.shopBrand.deleteMany({ where });
  await tx.merchantSupportThread.deleteMany({ where });
  await deleteShopKnowledgeRows(tx, scope);

  await tx.wooCommerceBillingWebhookReceipt.deleteMany({
    where: { billingOperation: { shopId } },
  });
  await tx.billingAuditEvent.deleteMany({ where });
  await tx.operationalIncident.deleteMany({ where });
  await tx.commerceExternalCredential.deleteMany({ where });
  await tx.commerceStudioMerchantAccess.deleteMany({ where });
  await tx.commerceShopProfile.deleteMany({ where });
  await tx.commerceAgentConfiguration.deleteMany({ where });
  await tx.commerceModelCatalogueEntry.deleteMany({
    where: { availability: { shopId } },
  });
  await tx.commerceModelAvailability.deleteMany({ where });
  await tx.commerceModelPolicy.deleteMany({ where });
  await tx.merchantPromotionSelection.deleteMany({ where });
  await tx.usageReservation.deleteMany({ where });
  await tx.promotionalCreditGrant.deleteMany({ where });
  await tx.promotionCampaignEvent.deleteMany({
    where: { campaign: { targetShopId: shopId } },
  });
  await tx.promotionCampaign.deleteMany({ where: { targetShopId: shopId } });
  await tx.recoveryCreditRefund.deleteMany({ where });
  await tx.recoveryCreditPurchase.deleteMany({ where });
  await tx.billingPeriod.deleteMany({ where });
  await tx.whatsAppTemplatePublicationTarget.deleteMany({ where });
  await tx.shopifyCustomerDataRequest.deleteMany({ where });
}

export async function verifyShopChildrenAbsent(
  tx: Prisma.TransactionClient,
  { shopId }: ShopPurgeScope,
): Promise<void> {
  const where = { shopId };
  const counts = await Promise.all([
    tx.conversation.count({ where: ownedConversations(shopId) }),
    tx.checkoutRecovery.count({ where }),
    tx.customer.count({ where }),
    tx.recoverySenderRoute.count({ where }),
    tx.shopBrand.count({ where }),
    tx.merchantSupportThread.count({ where }),
    tx.merchantKnowledgeSource.count({ where }),
    tx.merchantKnowledgeUploadedAsset.count({ where }),
    tx.usageReservation.count({ where }),
    tx.billingAuditEvent.count({ where }),
    tx.operationalIncident.count({ where }),
    tx.shopifyCustomerDataRequest.count({ where }),
  ]);
  if (counts.some((count) => count !== 0)) {
    throw new ShopPurgeBlocked("PURGE_SHOP_SCOPE_UNVERIFIED");
  }
}
