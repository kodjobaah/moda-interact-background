import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import {
  recoveryRecipientAttemptsSelect,
  recoveryRecipientCandidateSql,
  recoveryRecipientCustomerSelect,
  resolveRecoveryRecipient,
} from "../../src/services/recovery-recipient-ownership.js";

const suite =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" &&
  process.env.TEST_DATABASE_URL
    ? describe
    : describe.skip;

suite("recovery recipient ownership", () => {
  const db = new PrismaClient({
    datasourceUrl: process.env.TEST_DATABASE_URL!,
  });
  afterAll(() => db.$disconnect());

  it("pins ownership to one active outreach recipient despite other registered phones", async () => {
    const recipient = "447400123456";
    const now = new Date();
    const shop = await db.shop.create({
      data: { domain: `${randomUUID()}.test` },
    });
    const customer = await db.customer.create({
      data: { shopId: shop.id, phone: `+${recipient}` },
    });
    for (const number of ["447400123457", "447400123458"]) {
      await db.customerPhone.create({
        data: {
          customerId: customer.id,
          phone: `+${number}`,
          whatsappCanonicalPhone: number,
        },
      });
    }
    const matching = await db.customerPhone.create({
      data: {
        customerId: customer.id,
        phone: `+${recipient}`,
        whatsappCanonicalPhone: recipient,
      },
    });
    const recovery = await db.checkoutRecovery.create({
      data: {
        shopId: shop.id,
        customerId: customer.id,
        checkoutToken: randomUUID(),
        status: "MESSAGE_SENT",
        lastExternalActivityAt: now,
      },
    });
    const conversation = await db.conversation.create({
      data: {
        shopId: shop.id,
        checkoutRecoveryId: recovery.id,
        type: "RECOVERY",
      },
    });
    const message = await db.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "READ",
        content: "reminder",
        providerMessageId: randomUUID(),
        sentAt: now,
        deliveredAt: now,
        readAt: now,
      },
    });
    await db.recoveryOutreachAttempt.create({
      data: {
        checkoutRecoveryId: recovery.id,
        sequence: 1,
        trigger: "INITIAL",
        status: "NO_RESPONSE",
        configuredOfferMode: "NONE",
        recipient,
        sentAt: now,
        outboundMessageId: message.id,
      },
    });

    async function assertOwnership(expected: boolean) {
      const owner = await db.checkoutRecovery.findUniqueOrThrow({
        where: { id: recovery.id },
        select: {
          shopId: true,
          shop: { select: { defaultCountryCode: true } },
          customer: { select: recoveryRecipientCustomerSelect },
          outreachAttempts: recoveryRecipientAttemptsSelect,
        },
      });
      expect(resolveRecoveryRecipient(owner, conversation.id)).toBe(
        expected ? `+${recipient}` : null,
      );
      const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT c.id FROM whatsapp."Conversation" c
        JOIN commerce."CheckoutRecovery" r ON r.id = c."checkoutRecoveryId"
        JOIN commerce."Customer" customer ON customer.id = r."customerId"
        WHERE c.id = ${conversation.id}
          AND ${recoveryRecipientCandidateSql(recipient)}
      `);
      expect(rows).toEqual(expected ? [{ id: conversation.id }] : []);
    }

    await assertOwnership(true);
    // A legacy row with no stored canonical number can still duplicate the
    // verified recipient. Its blocked state must not hide the ambiguity.
    const duplicate = await db.customerPhone.create({
      data: {
        customerId: customer.id,
        phone: `+${recipient}`,
        whatsappNoContact: true,
        whatsappNoContactReason: "CUSTOMER_STOP",
        whatsappNoContactAt: now,
        whatsappNoContactRevision: 1n,
      },
    });
    await assertOwnership(false);
    await db.customerPhone.update({
      where: { id: duplicate.id },
      data: { endedAt: now },
    });
    await assertOwnership(true);
    await db.customerPhone.update({
      where: { id: matching.id },
      data: {
        whatsappNoContact: true,
        whatsappNoContactReason: "CUSTOMER_STOP",
        whatsappNoContactAt: now,
        whatsappNoContactRevision: 1n,
      },
    });
    await assertOwnership(false);
    await db.customerPhone.update({
      where: { id: matching.id },
      data: { endedAt: now },
    });
    // The stale Customer.phone must not restore ownership after the matching
    // phone ends. Other active numbers cannot receive the conversation.
    await assertOwnership(false);
  });
});
