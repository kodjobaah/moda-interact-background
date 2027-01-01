import { describe, expect, it, vi } from "vitest";
import {
  resolveSenderInbound,
  type SenderInboundDatabase,
} from "../../../../src/services/recovery-sender-pool/inbound-authority.js";
import type { WhatsAppInboundEvent } from "../../../../src/integration/whatsapp/types.js";

const now = new Date("2026-12-29T18:28:00.000Z");
const sender = { providerAccountId: "91001", providerPhoneNumberId: "81001" };
const recipient = "447700909068";
const question: WhatsAppInboundEvent = {
  schemaVersion: 1,
  provider: "whatsapp",
  ...sender,
  providerMessageId: "question",
  customerPhone: recipient,
  contextMessageId: null,
  occurredAt: now.toISOString(),
  content: { type: "text", text: "Do you still have the items in stock?" },
};

const archivedOwner = {
  ...sender,
  canonicalRecipient: recipient,
  conversationId: "original-conversation",
  checkoutRecoveryId: "original-recovery",
  routeId: "original-route",
  threadId: "original-thread",
  shopId: "original-shop",
  status: "CANCELLED",
  contacted: true,
  initialAccepted: true,
};
const openOwner = {
  ...archivedOwner,
  conversationId: "shopify-conversation",
  checkoutRecoveryId: "shopify-recovery",
  routeId: "shopify-route",
  threadId: "open-thread",
  shopId: "shopify-shop",
  status: "MESSAGE_SENT",
  releasedAt: null,
  routeClosedAt: null,
  threadClosedAt: null,
  lastExternalActivityAt: now,
  isLatest: true,
  completedAt: null,
  expiredAt: null,
};

function archivedDatabase(
  owners: (typeof archivedOwner)[],
  lastExternalActivityAt: Date | null,
  openThread = false,
  openOwners: (typeof openOwner)[] = [],
) {
  const read = vi.fn(async (sql: string, ...params: unknown[]) => {
    if (sql.includes('"verifiedAt" FROM whatsapp."WhatsAppPoolSender"'))
      return [{ ...sender, verifiedAt: now }];
    if (sql.includes('a."releasedAt" IS NOT NULL')) return owners;
    if (sql.includes('a."releasedAt" IS NULL')) return openOwners;
    if (sql.includes('SELECT id FROM whatsapp."RecoverySenderThread"'))
      return openThread ? [{ id: openOwner.threadId }] : [];
    if (sql.includes('m.direction=\'OUTBOUND\'') && params[0] === "woo-reminder")
      return [{
        conversationId: archivedOwner.conversationId,
        recipient,
        account: sender.providerAccountId,
        phone: sender.providerPhoneNumberId,
      }];
    if (sql.includes("AND c.id=$1") && params[0] === archivedOwner.conversationId)
      return [archivedOwner];
    if (sql.includes('SELECT "checkoutRecoveryLifetimeDays"'))
      return [{ checkoutRecoveryLifetimeDays: 21 }];
    if (sql.includes('commerce."CheckoutRecoveryStatusHistory"'))
      return lastExternalActivityAt
        ? [{ lastExternalActivityAt, checkoutRecoveryLifetimeDays: 21 }]
        : [];
    return [];
  });
  const db = { $queryRawUnsafe: read } as unknown as SenderInboundDatabase;
  return { db, read };
}

describe("unquoted WooCommerce replies after checkout resumes", () => {
  it("routes a plain stock question to the single eligible archived sender", async () => {
    const { db, read } = archivedDatabase([archivedOwner], now);
    expect(await resolveSenderInbound(db, question, now)).toMatchObject({
      kind: "owned",
      mode: "active",
      evidence: { conversationId: archivedOwner.conversationId, ...sender },
    });
    expect(read).toHaveBeenCalledWith(
      expect.stringContaining('a."releasedAt" IS NOT NULL'),
      recipient,
      sender.providerPhoneNumberId,
      sender.providerAccountId,
    );
  });

  it("still routes to the original reminder when an unsent cycle has opened a thread", async () => {
    const { db } = archivedDatabase([archivedOwner], now, true);
    expect(await resolveSenderInbound(db, question, now)).toMatchObject({
      kind: "owned",
      mode: "active",
      evidence: { conversationId: archivedOwner.conversationId },
    });
  });

  it("ignores an ineligible, expired, or ambiguous same-shop archived conversation", async () => {
    const otherOwner = {
      ...archivedOwner,
      conversationId: "other-conversation",
      checkoutRecoveryId: "other-recovery",
    };
    for (const { db } of [
      archivedDatabase([archivedOwner], null),
      archivedDatabase([archivedOwner], new Date("2026-11-29T18:28:00.000Z")),
      archivedDatabase([archivedOwner, otherOwner], now),
    ]) {
      expect(await resolveSenderInbound(db, question, now)).toEqual({
        kind: "invalid",
      });
    }
  });

  it("requires a reminder reference when open Shopify and released WooCommerce both qualify", async () => {
    const { db } = archivedDatabase([archivedOwner], now, true, [openOwner]);
    expect(await resolveSenderInbound(db, question, now)).toEqual({ kind: "ambiguous" });
    expect(await resolveSenderInbound(db, {
      ...question,
      contextMessageId: "woo-reminder",
    }, now)).toMatchObject({
      kind: "owned",
      mode: "active",
      evidence: { conversationId: archivedOwner.conversationId },
    });
  });

  it("does not let a superseded released reminder interrupt a unique live route", async () => {
    const { db } = archivedDatabase([archivedOwner], null, true, [openOwner]);
    expect(await resolveSenderInbound(db, question, now)).toMatchObject({
      kind: "owned",
      evidence: { conversationId: openOwner.conversationId },
    });
  });

  it("requires a reminder reference when eligible released reminders span shops", async () => {
    const { db } = archivedDatabase([
      archivedOwner,
      { ...archivedOwner, shopId: "other-shop", conversationId: "other-conversation" },
    ], now);
    expect(await resolveSenderInbound(db, question, now)).toEqual({ kind: "ambiguous" });
  });
});
