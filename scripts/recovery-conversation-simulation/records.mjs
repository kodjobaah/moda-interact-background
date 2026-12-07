const messageFields = {
  id: true,
  conversationId: true,
  content: true,
  outboundPresentation: true,
  status: true,
  providerMessageId: true,
  dispatchProviderAccountId: true,
  dispatchProviderPhoneNumberId: true,
  deliveredAt: true,
  readAt: true,
  providerFailureCode: true,
  deliveryParts: {
    select: {
      state: true,
      providerMessageId: true,
      providerAccountId: true,
      providerPhoneNumberId: true,
      failureCode: true,
      statusReceipts: {
        where: { status: { in: ["DELIVERED", "READ"] } },
        select: {
          providerMessageId: true,
          providerAccountId: true,
          providerPhoneNumberId: true,
        },
      },
    },
  },
};

export async function findCheckout(
  db,
  { recoveryId, shopId, since, customer },
) {
  const recipient = { in: [customer, `+${customer}`] };
  const rows = await db.checkoutRecovery.findMany({
    where: recoveryId
      ? { id: recoveryId }
      : {
          shopId,
          detectedAt: { gte: since },
          outreachAttempts: { some: { sequence: 1, recipient } },
        },
    take: 2,
    select: {
      id: true,
      shopId: true,
      status: true,
      conversation: { select: { id: true, controlMode: true } },
      outreachAttempts: {
        where: { sequence: 1 },
        select: {
          recipient: true,
          outboundMessage: { select: messageFields },
        },
      },
    },
  });
  if (rows.length > 1)
    throw new Error(
      "Multiple checkouts matched. Use --recovery-id to select one.",
    );
  const checkout = rows[0];
  if (!checkout) return null;
  const outreach = checkout.outreachAttempts[0];
  if (outreach && !recipient.in.includes(outreach.recipient))
    throw new Error("The checkout outreach belongs to a different recipient.");
  if (["COMPLETED", "EXPIRED", "CANCELLED"].includes(checkout.status))
    throw new Error(`The checkout is ${checkout.status}.`);
  if (checkout.conversation && checkout.conversation.controlMode !== "AI")
    throw new Error("The checkout conversation is not under AI control.");
  if (!checkout.conversation || !outreach?.outboundMessage) return null;
  if (outreach.outboundMessage.conversationId !== checkout.conversation.id)
    throw new Error("Initial outreach belongs to a different conversation.");
  if (!isDelivered(outreach.outboundMessage)) return null;
  const anchor = outreach.outboundMessage;
  if (
    !/^wamid\.\S+$/.test(anchor.providerMessageId ?? "") ||
    !/^\d+$/.test(anchor.dispatchProviderAccountId ?? "") ||
    !/^\d+$/.test(anchor.dispatchProviderPhoneNumberId ?? "")
  )
    throw new Error(
      "Initial outreach does not have a recorded Meta message and sender identity.",
    );
  return {
    recoveryId: checkout.id,
    shopId: checkout.shopId,
    conversationId: checkout.conversation.id,
    anchorId: anchor.providerMessageId,
    wabaId: anchor.dispatchProviderAccountId,
    senderId: anchor.dispatchProviderPhoneNumberId,
  };
}

export function conversationState(db, conversationId) {
  return db.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: {
      inboundVersion: true,
      lastProcessedVersion: true,
      controlMode: true,
      controlRevision: true,
    },
  });
}

export async function findInboundVersion(
  db,
  context,
  providerMessageId,
  question,
  previousState,
) {
  return db.$transaction(
    async (tx) => {
      const inbound = await tx.conversationMessage.findUnique({
        where: { providerMessageId },
        select: {
          conversationId: true,
          direction: true,
          senderType: true,
          content: true,
          inReplyToProviderId: true,
          processableAt: true,
        },
      });
      const state = await conversationState(tx, context.conversationId);
      const expectedVersion = previousState.inboundVersion + 1;
      if (
        state.controlMode !== "AI" ||
        state.controlRevision !== previousState.controlRevision
      )
        throw new Error(
          "Conversation control changed during the simulated turn.",
        );
      if (
        state.inboundVersion > expectedVersion ||
        (!inbound && state.inboundVersion === expectedVersion)
      )
        throw new Error(
          "Another inbound message entered this conversation during the simulation.",
        );
      if (!inbound) return null;
      if (
        inbound.conversationId !== context.conversationId ||
        inbound.direction !== "INBOUND" ||
        inbound.senderType !== "CUSTOMER" ||
        inbound.content !== question ||
        inbound.inReplyToProviderId !== context.anchorId
      )
        throw new Error(
          "The simulated question did not reach the expected checkout conversation.",
        );
      if (!inbound.processableAt || state.inboundVersion !== expectedVersion)
        return null;
      return expectedVersion;
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function findReply(db, context, version, controlRevision) {
  return db.$transaction(
    async (tx) => {
      const state = await conversationState(tx, context.conversationId);
      if (
        state.inboundVersion !== version ||
        state.controlMode !== "AI" ||
        state.controlRevision !== controlRevision
      )
        throw new Error(
          "The active conversation turn changed while waiting for the reply.",
        );
      const usage = await tx.usageEvent.findUnique({
        where: { idempotencyKey: `agent:${context.conversationId}:${version}` },
        select: {
          shopId: true,
          sourceId: true,
          sourceType: true,
          metric: true,
        },
      });
      if (!usage) {
        if (state.lastProcessedVersion >= version)
          throw new Error("Background completed the turn without an AI reply.");
        return null;
      }
      if (
        !usage.sourceId ||
        usage.shopId !== context.shopId ||
        usage.metric !== "OUTBOUND_AUTOMATED_MESSAGE" ||
        !["OUTBOUND_AUTOMATED_MESSAGE", "OUTBOUND_AUTOMATED_TERMINAL"].includes(
          usage.sourceType,
        )
      )
        throw new Error("The recorded AI turn does not match the checkout.");

      const message = await tx.conversationMessage.findFirst({
        where: {
          id: usage.sourceId,
          conversationId: context.conversationId,
          direction: "OUTBOUND",
          senderType: "AGENT",
          contentType: "TEXT",
        },
        select: messageFields,
      });
      if (!message)
        throw new Error(
          "The recorded AI turn has no matching outbound message.",
        );
      return { message, processed: state.lastProcessedVersion >= version };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export function isDelivered(message) {
  if (message.status === "FAILED") {
    const code = message.providerFailureCode;
    throw new Error(
      code ? `Meta delivery failed (${code}).` : "Outbound delivery failed.",
    );
  }
  if (message.deliveryParts.length === 0) {
    return Boolean(
      message.providerMessageId &&
      ((message.status === "DELIVERED" && message.deliveredAt) ||
        (message.status === "READ" && message.readAt)),
    );
  }
  return message.deliveryParts.every(
    (part) =>
      ["DELIVERED", "READ"].includes(part.state) &&
      part.providerMessageId &&
      part.statusReceipts.some(
        (receipt) =>
          receipt.providerMessageId === part.providerMessageId &&
          receipt.providerAccountId === part.providerAccountId &&
          receipt.providerPhoneNumberId === part.providerPhoneNumberId,
      ),
  );
}

export function responseText(message) {
  if (
    !message.content.trim() ||
    message.content === "[Pending automated WhatsApp message]"
  )
    return null;
  const frozen = message.outboundPresentation;
  if (
    frozen?.kind === "RECOVERY_MULTIPART_PREPARATION" &&
    frozen.actor === "AGENT" &&
    frozen.messageId === message.id &&
    frozen.body === message.content &&
    typeof frozen.recoveryShopHeader?.boundaries?.body === "string" &&
    frozen.recoveryShopHeader.boundaries.body.trim()
  )
    return frozen.recoveryShopHeader.boundaries.body;
  return message.content;
}
