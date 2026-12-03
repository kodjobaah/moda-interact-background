import { describe, expect, it } from "vitest";
import {
  evaluateRecoveryRecipientOwnership,
  recoveryRecipientCustomerSelect,
  resolveRecoveryRecipient,
} from "../../../src/services/recovery-recipient-ownership.js";

type Owner = Parameters<typeof resolveRecoveryRecipient>[0];
type Phone = NonNullable<NonNullable<Owner["customer"]>["phones"]>[number];
const recipient = "447400123456";
const conversationId = "conversation-1";
const now = new Date("2026-12-03T05:11:00Z");
const phone = (
  canonical = recipient,
  overrides: Partial<Phone> = {},
): Phone => ({
  phone: `+${canonical}`,
  whatsappCanonicalPhone: canonical,
  whatsappNoContact: false,
  whatsappNoContactReason: null,
  ...overrides,
});

function fixture(phones: Phone[] = [phone()]): Owner {
  return {
    shopId: "shop-1",
    shop: { defaultCountryCode: "GB" },
    customer: {
      shopId: "shop-1",
      phone: `+${recipient}`,
      phones,
      _count: { phones: phones.length },
    },
    outreachAttempts: [
      {
        recipient,
        sentAt: now,
        outboundMessage: {
          providerMessageId: "outbound-1",
          sentAt: now,
          conversationId,
          direction: "OUTBOUND",
        },
      },
    ],
  };
}

function assertRejected(owner: Owner, reason: string) {
  expect(evaluateRecoveryRecipientOwnership(owner, conversationId)).toEqual({
    recipient: null,
    reason,
  });
  expect(resolveRecoveryRecipient(owner, conversationId)).toBeNull();
}

describe("recovery recipient ownership", () => {
  it("loads all active phones and counts historical records", () => {
    expect(recoveryRecipientCustomerSelect.phones.where).toEqual({
      endedAt: null,
    });
    expect(recoveryRecipientCustomerSelect.phones).not.toHaveProperty("take");
    expect(recoveryRecipientCustomerSelect._count).toEqual({
      select: { phones: true },
    });
  });

  it.each(
    [
      [phone()],
      [phone("447400123457"), phone()],
      [phone("447400123457"), phone("447400123458"), phone()],
      [phone(), phone("447400123457", { whatsappNoContact: true })],
    ].map((phones) => ({ phones })),
  )(
    "selects only the verified outreach recipient from $phones",
    ({ phones }) => {
      expect(resolveRecoveryRecipient(fixture(phones), conversationId)).toBe(
        `+${recipient}`,
      );
    },
  );

  it("uses verified country context for legacy national phone formatting", () => {
    const owner = fixture([
      phone("447400123457"),
      phone(recipient, { phone: "07400 123456", whatsappCanonicalPhone: null }),
    ]);
    expect(resolveRecoveryRecipient(owner, conversationId)).toBe(
      `+${recipient}`,
    );
  });

  it("does not transfer ownership to another current number or the legacy phone", () => {
    assertRejected(
      fixture([phone("447400123457")]),
      "NO_ACTIVE_RECIPIENT_MATCH",
    );
    const ended = fixture([]);
    ended.customer!._count = { phones: 2 };
    assertRejected(ended, "NO_ACTIVE_RECIPIENT_MATCH");
  });

  it.each([
    { whatsappNoContact: true },
    { whatsappNoContactReason: "CUSTOMER_STOP" },
    { whatsappNoContactReason: "MERCHANT_OPT_OUT" },
  ])(
    "rejects a blocked matching number despite other usable phones: %j",
    (overrides) => {
      assertRejected(
        fixture([phone(recipient, overrides), phone("447400123457")]),
        "RECIPIENT_NO_CONTACT",
      );
    },
  );

  it.each([false, true])(
    "rejects duplicate matches before contact filtering (blocked=%s)",
    (blocked) => {
      assertRejected(
        fixture([
          phone(),
          phone(recipient, {
            phone: `+${recipient}`,
            whatsappCanonicalPhone: null,
            whatsappNoContact: blocked,
          }),
        ]),
        "AMBIGUOUS_RECIPIENT_MATCH",
      );
    },
  );

  it("rejects a customer belonging to a different merchant", () => {
    const owner = fixture();
    owner.customer!.shopId = "other-shop";
    assertRejected(owner, "CUSTOMER_SHOP_MISMATCH");
  });

  it.each([
    "no attempt",
    "no attempt sent time",
    "no message",
    "no message sent time",
    "no provider ID",
    "inbound message",
    "different conversation",
    "invalid recipient",
  ])("rejects unverified initial evidence: %s", (scenario) => {
    const owner = fixture([phone("447400123457"), phone()]);
    const attempt = owner.outreachAttempts![0]!;
    const message = attempt.outboundMessage!;
    switch (scenario) {
      case "no attempt":
        owner.outreachAttempts = [];
        break;
      case "no attempt sent time":
        attempt.sentAt = null;
        break;
      case "no message":
        attempt.outboundMessage = null;
        break;
      case "no message sent time":
        message.sentAt = null;
        break;
      case "no provider ID":
        message.providerMessageId = null;
        break;
      case "inbound message":
        message.direction = "INBOUND";
        break;
      case "different conversation":
        message.conversationId = "other";
        break;
      case "invalid recipient":
        attempt.recipient = "invalid";
        break;
    }
    assertRejected(owner, "INITIAL_OUTREACH_UNVERIFIED");
  });

  it("preserves the pre-CustomerPhone compatibility path only without history", () => {
    const owner = fixture([]);
    expect(resolveRecoveryRecipient(owner, conversationId)).toBe(
      `+${recipient}`,
    );
    owner.outreachAttempts = [];
    expect(resolveRecoveryRecipient(owner, conversationId)).toBe(
      `+${recipient}`,
    );
    owner.customer!._count = { phones: 1 };
    assertRejected(owner, "INITIAL_OUTREACH_UNVERIFIED");
  });

  it("rejects inconsistent legacy initial evidence", () => {
    const owner = fixture([]);
    owner.outreachAttempts![0]!.recipient = "447400123457";
    assertRejected(owner, "LEGACY_RECIPIENT_MISMATCH");
  });
});
