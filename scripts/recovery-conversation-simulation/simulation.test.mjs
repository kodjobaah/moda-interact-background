import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
  findCheckout,
  findInboundVersion,
  findReply,
  isDelivered,
  responseText,
} from "./records.mjs";
import { buildInboundText, postInboundText } from "./webhook.mjs";

const identity = {
  id: "reply",
  conversationId: "conversation",
  providerMessageId: "wamid.reply",
  dispatchProviderAccountId: "123",
  dispatchProviderPhoneNumberId: "456",
};
const delivered = {
  ...identity,
  status: "DELIVERED",
  deliveredAt: new Date(),
  deliveryParts: [],
};

test("waits for delivery rather than accepting a provider send acknowledgement", () => {
  assert.equal(
    isDelivered({ ...delivered, status: "SENT", deliveredAt: null }),
    false,
  );
  assert.equal(isDelivered(delivered), true);
  assert.equal(
    isDelivered({ ...delivered, status: "READ", readAt: new Date() }),
    true,
  );
  assert.throws(
    () =>
      isDelivered({
        ...delivered,
        status: "FAILED",
        providerFailureCode: "131049",
      }),
    /131049/,
  );
});

test("requires a matching Meta delivery receipt for every physical part", () => {
  const receipt = {
    providerMessageId: "wamid.part",
    providerAccountId: "123",
    providerPhoneNumberId: "456",
  };
  const part = { ...receipt, state: "READ", statusReceipts: [receipt] };
  assert.equal(isDelivered({ ...delivered, deliveryParts: [part] }), true);
  assert.equal(
    isDelivered({
      ...delivered,
      deliveryParts: [part, { ...part, state: "ACKNOWLEDGED" }],
    }),
    false,
  );
  assert.equal(
    isDelivered({
      ...delivered,
      deliveryParts: [{ ...part, providerPhoneNumberId: "999" }],
    }),
    false,
  );
});

test("extracts the stored reply text without the common multipart header or footer", () => {
  const message = {
    ...delivered,
    content: "Shop header\nThis is in stock.\nCheckout footer",
    outboundPresentation: {
      kind: "RECOVERY_MULTIPART_PREPARATION",
      actor: "AGENT",
      messageId: identity.id,
      body: "Shop header\nThis is in stock.\nCheckout footer",
      recoveryShopHeader: { boundaries: { body: "This is in stock." } },
    },
  };
  assert.equal(responseText(message), "This is in stock.");
  assert.equal(
    responseText({ ...message, outboundPresentation: null }),
    message.content,
  );
  assert.equal(
    responseText({
      ...message,
      content: "[Pending automated WhatsApp message]",
    }),
    null,
  );
});

test("pins the simulation to the delivered checkout for the configured phone", async () => {
  const options = {
    shopId: "shop",
    since: new Date(),
    customer: "447700900000",
  };
  const row = {
    id: "checkout",
    shopId: "shop",
    status: "MESSAGE_SENT",
    conversation: { id: "conversation", controlMode: "AI" },
    outreachAttempts: [
      { recipient: "+447700900000", outboundMessage: delivered },
    ],
  };
  const db = {
    checkoutRecovery: {
      findMany: async (request) => {
        assert.deepEqual(request.where.outreachAttempts.some.recipient.in, [
          "447700900000",
          "+447700900000",
        ]);
        return [row];
      },
    },
  };
  const match = await findCheckout(db, options);
  assert.deepEqual(match, {
    recoveryId: "checkout",
    shopId: "shop",
    conversationId: "conversation",
    anchorId: "wamid.reply",
    wabaId: "123",
    senderId: "456",
  });
  db.checkoutRecovery.findMany = async () => [row, row];
  await assert.rejects(findCheckout(db, options), /Multiple checkouts matched/);
});

test("correlates the exact simulated inbound and its Background usage event", async () => {
  const context = {
    shopId: "shop",
    conversationId: "conversation",
    anchorId: "wamid.initial",
  };
  const state = {
    inboundVersion: 7,
    lastProcessedVersion: 6,
    controlMode: "AI",
    controlRevision: 3,
  };
  const tx = {
    conversation: { findUniqueOrThrow: async () => state },
    conversationMessage: {
      findUnique: async ({ where }) => {
        assert.equal(where.providerMessageId, "wamid.simulated");
        return {
          conversationId: "conversation",
          direction: "INBOUND",
          senderType: "CUSTOMER",
          content: "Is it in stock?",
          inReplyToProviderId: "wamid.initial",
          processableAt: new Date(),
        };
      },
      findFirst: async ({ where }) => {
        assert.equal(where.id, "reply");
        assert.equal(where.senderType, "AGENT");
        return delivered;
      },
    },
    usageEvent: {
      findUnique: async ({ where }) => {
        assert.equal(where.idempotencyKey, "agent:conversation:7");
        return {
          shopId: "shop",
          sourceId: "reply",
          sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
          metric: "OUTBOUND_AUTOMATED_MESSAGE",
        };
      },
    },
  };
  const db = { $transaction: (read) => read(tx) };
  const version = await findInboundVersion(
    db,
    context,
    "wamid.simulated",
    "Is it in stock?",
    { ...state, inboundVersion: 6 },
  );
  assert.equal(version, 7);
  assert.deepEqual(await findReply(db, context, version, 3), {
    message: delivered,
    processed: false,
  });
  state.inboundVersion = 8;
  await assert.rejects(findReply(db, context, version, 3), /turn changed/);
});

test("posts the signed WhatsApp question with the generated message id and initial outreach quote", async (t) => {
  const payload = buildInboundText({
    customer: "447700900000",
    wabaId: "123",
    senderId: "456",
    messageId: "wamid.simulated",
    text: "Is it in stock?",
    replyTo: "wamid.original",
  });
  const send = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://example.test/webhook");
    assert.equal(
      options.headers["X-Hub-Signature-256"],
      `sha256=${createHmac("sha256", "test-secret").update(options.body).digest("hex")}`,
    );
    const value = JSON.parse(options.body).entry[0].changes[0].value;
    assert.equal(value.metadata.phone_number_id, "456");
    assert.equal(value.messages[0].id, "wamid.simulated");
    assert.equal(value.messages[0].context.id, "wamid.original");
    return new Response(null, { status: 200 });
  });
  assert.equal(
    (
      await postInboundText(payload, {
        webhookUrl: "https://example.test/webhook",
        appSecret: "test-secret",
      })
    ).status,
    200,
  );
  assert.equal(send.mock.callCount(), 1);
});
