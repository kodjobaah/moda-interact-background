import type { Prisma } from "@prisma/client";

export async function purgeCustomerRows(
  tx: Prisma.TransactionClient,
  recovery: { shopId: string; customerId: string },
  conversation: Prisma.ConversationWhereInput,
): Promise<void> {
  const conversations = await tx.conversation.findMany({
    where: conversation,
    select: { id: true },
  });
  const conversationIds = conversations.map(({ id }) => id);
  const assignments = await tx.recoverySenderAssignment.findMany({
    where: {
      conversationId: { in: conversationIds },
      route: { shopId: recovery.shopId },
    },
    select: { route: { select: { id: true, threadId: true } } },
  });
  const routeIds = assignments.map(({ route }) => route.id);
  await tx.$executeRaw`
    DELETE FROM whatsapp."ConversationDeliveryStatusReceipt" AS receipt
    USING whatsapp."ConversationDeliveryPart" AS part, whatsapp."ConversationMessage" AS message
    WHERE receipt."partId" IS NULL
      AND (receipt."providerAccountId", receipt."providerPhoneNumberId", receipt."providerMessageId")
        = (part."providerAccountId", part."providerPhoneNumberId", part."providerMessageId")
      AND part."messageId" = message.id
      AND message."conversationId" = ANY(${conversationIds}::text[])
  `;
  const exclusiveRoutes = await tx.recoverySenderRoute.findMany({
    where: {
      id: { in: routeIds },
      shopId: recovery.shopId,
      assignments: { every: { conversationId: { in: conversationIds } } },
    },
    select: { id: true, threadId: true },
  });
  const exclusiveIds = exclusiveRoutes.map(({ id }) => id);
  await tx.recoveryBasketRoutingTurn.deleteMany({
    where: {
      OR: [
        { selectedConversationId: { in: conversationIds } },
        { routeId: { in: exclusiveIds } },
        { promptScopeRouteId: { in: exclusiveIds } },
      ],
    },
  });
  await tx.merchantConversationSendCommand.deleteMany({
    where: { conversation },
  });
  await tx.recoveryOutreachAttempt.deleteMany({
    where: { checkoutRecovery: recovery },
  });
  await tx.conversation.deleteMany({ where: conversation });
  await tx.recoverySenderRoute.deleteMany({
    where: {
      id: { in: exclusiveIds },
      shopId: recovery.shopId,
      assignments: { none: {} },
    },
  });
  await tx.recoverySenderThread.deleteMany({
    where: {
      id: { in: exclusiveRoutes.map(({ threadId }) => threadId) },
      routes: { none: {} },
    },
  });
  await tx.$executeRaw`
    DELETE FROM whatsapp."WhatsAppRecipientReachability" AS reachability
    WHERE reachability."shopId" = ${recovery.shopId}
      AND EXISTS (
        SELECT 1 FROM commerce."CustomerPhone" p
        WHERE p."customerId" = ${recovery.customerId}
          AND p."whatsappCanonicalPhone" = reachability.recipient
      )
      AND NOT EXISTS (
        SELECT 1 FROM commerce."CustomerPhone" p
        JOIN commerce."Customer" c ON c.id = p."customerId"
        WHERE c."shopId" = reachability."shopId" AND c.id <> ${recovery.customerId}
          AND p."whatsappCanonicalPhone" = reachability.recipient
      )
  `;
  await tx.$executeRaw`
    DELETE FROM support."MerchantTranslationReconciliationRequest" AS request
    USING support."MerchantMessageTranslation" AS translation,
      support."MerchantSupportMessage" AS message, commerce."CheckoutRecovery" AS recovery
    WHERE request."translationId" = translation.id
      AND translation."messageId" = message.id
      AND message."checkoutRecoveryId" = recovery.id
      AND recovery."shopId" = ${recovery.shopId}
      AND recovery."customerId" = ${recovery.customerId}
  `;
  await tx.merchantSupportMessage.deleteMany({
    where: { checkoutRecovery: recovery, thread: { shopId: recovery.shopId } },
  });
  await tx.checkoutRecovery.deleteMany({ where: recovery });
  await tx.customer.deleteMany({
    where: { id: recovery.customerId, shopId: recovery.shopId },
  });
}
