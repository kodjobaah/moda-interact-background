import { randomUUID } from "node:crypto";

import prisma from "../../../src/lib/db.js";

export type Arch056InboundFixture = {
  conversationId: string;
  recoveryId: string;
  shopId: string;
  suffix: string;
};

export async function createArch056RecoveryFixture(
  delayMinutes = 1,
  controlRevision = 3,
): Promise<Arch056InboundFixture> {
  const suffix = randomUUID();
  const shopId = `arch056-shop-${suffix}`;
  const recoveryId = `arch056-recovery-${suffix}`;
  const conversationId = `arch056-conversation-${suffix}`;

  await prisma.shop.create({
    data: {
      id: shopId,
      domain: `arch056-${suffix}.myshopify.com`,
      status: "ACTIVE",
      onboardingCompleted: true,
    },
  });
  try {
    await prisma.checkoutRecovery.create({
      data: {
        id: recoveryId,
        shopId,
        checkoutToken: `arch056-checkout-${suffix}`,
        status: "MESSAGE_SENT",
        lastExternalActivityAt: new Date(),
      },
    });
    await prisma.shopSettings.create({
      data: { shopId, aiResponseDelayMinutes: delayMinutes },
    });
    await prisma.conversation.create({
      data: {
        id: conversationId,
        type: "RECOVERY",
        checkoutRecoveryId: recoveryId,
        controlRevision,
        controlChangedAt:
          controlRevision === 0 ? null : new Date("2026-10-31T00:00:00.000Z"),
      },
    });
  } catch (error) {
    await cleanupArch056RecoveryFixture({
      conversationId,
      recoveryId,
      shopId,
      suffix,
    });
    throw error;
  }

  return { conversationId, recoveryId, shopId, suffix };
}

const senderId = (fixture: Arch056InboundFixture) =>
  BigInt(`0x${fixture.suffix.replace(/-/g, "")}`).toString();

/** Supply real, delivered initial-outreach evidence for pooled audio tests. */
export async function seedArch056AudioSender(fixture: Arch056InboundFixture) {
  const providerPhoneNumberId = senderId(fixture);
  const providerAccountId = "910056";
  const canonicalRecipient = "15551234567";
  const sentAt = new Date(Date.now() - 60_000);
  await prisma.$transaction(async (tx) => {
    await tx.whatsAppPoolSender.create({
      data: { providerPhoneNumberId, providerAccountId, verifiedAt: sentAt },
    });
    const thread = await tx.recoverySenderThread.create({
      data: { canonicalRecipient, providerPhoneNumberId, openedAt: sentAt },
    });
    const route = await tx.recoverySenderRoute.create({
      data: {
        shopId: fixture.shopId,
        threadId: thread.id,
        canonicalRecipient,
        providerPhoneNumberId,
        openedAt: sentAt,
      },
    });
    await tx.recoverySenderAssignment.create({
      data: {
        conversationId: fixture.conversationId,
        routeId: route.id,
        assignedAt: sentAt,
      },
    });
    const initial = await tx.conversationMessage.create({
      data: {
        conversationId: fixture.conversationId,
        providerMessageId: `arch056-initial-${fixture.suffix}`,
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "DELIVERED",
        content: "Initial recovery outreach fixture",
        createdAt: sentAt,
        sentAt,
        deliveredAt: sentAt,
        dispatchProviderAccountId: providerAccountId,
        dispatchProviderPhoneNumberId: providerPhoneNumberId,
      },
    });
    await tx.recoveryOutreachAttempt.create({
      data: {
        checkoutRecoveryId: fixture.recoveryId,
        recipient: canonicalRecipient,
        sequence: 1,
        trigger: "INITIAL",
        configuredOfferMode: "NONE",
        status: "WAITING_FOR_RESPONSE",
        sentAt,
        outboundMessageId: initial.id,
      },
    });
  });
  return { providerAccountId, providerPhoneNumberId };
}

export async function cleanupArch056RecoveryFixture(
  fixture: Arch056InboundFixture,
): Promise<void> {
  await prisma.recoveryOutreachAttempt.deleteMany({
    where: { checkoutRecoveryId: fixture.recoveryId },
  });
  await prisma.conversationMessage.deleteMany({
    where: { conversationId: fixture.conversationId },
  });
  await prisma.conversation.deleteMany({
    where: { id: fixture.conversationId },
  });
  await prisma.shopSettings.deleteMany({
    where: { shopId: fixture.shopId },
  });
  await prisma.checkoutRecovery.deleteMany({
    where: { id: fixture.recoveryId },
  });
  await prisma.shop.deleteMany({ where: { id: fixture.shopId } });
  await prisma.recoverySenderThread.deleteMany({
    where: { providerPhoneNumberId: senderId(fixture) },
  });
  await prisma.whatsAppPoolSender.deleteMany({
    where: { providerPhoneNumberId: senderId(fixture) },
  });
}
