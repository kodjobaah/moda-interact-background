import type { Prisma } from "@prisma/client";
import {
  agentTextRecipientDigest,
  readFrozenAgentText,
  readFrozenRecoveryAgentReply,
} from "../conversation-delivery-plan.js";
import type { AgentTurnIdentity } from "./agent-turn-receipt.js";

export type PreparedAgentTurnIdentity = AgentTurnIdentity & {
  expectedControlRevision: number;
  claimedAt: Date;
  checkoutRecoveryId: string | null;
  to: string;
};

/** A read-only proof for the original owned turn. The existing final permit
 * still serializes provider admission and revalidates all current restrictions. */
export async function inspectPreparedAgentText(
  tx: Prisma.TransactionClient,
  input: PreparedAgentTurnIdentity,
) {
  if (
    !input.shopId ||
    !input.conversationId ||
    !input.to ||
    !Number.isSafeInteger(input.observedVersion) ||
    input.observedVersion <= 0 ||
    !Number.isSafeInteger(input.expectedControlRevision) ||
    input.expectedControlRevision < 0 ||
    !Number.isFinite(input.claimedAt.getTime())
  )
    return null;
  const conversation = await tx.conversation.findFirst({
    where: {
      id: input.conversationId,
      checkoutRecoveryId: input.checkoutRecoveryId,
      controlMode: "AI",
      controlRevision: input.expectedControlRevision,
      inboundVersion: input.observedVersion,
      lastProcessedVersion: { lt: input.observedVersion },
      pendingTurnStartedAt: { not: null },
      processingInboundVersion: input.observedVersion,
      processingStartedAt: input.claimedAt,
      ...(input.checkoutRecoveryId === null
        ? { shopId: input.shopId, type: { not: "RECOVERY" } }
        : {
            type: "RECOVERY",
            OR: [{ shopId: input.shopId }, { shopId: null }],
            checkoutRecovery: { is: { shopId: input.shopId } },
          }),
    },
    select: {
      shopId: true,
      checkoutRecovery: { select: { shopId: true, status: true } },
    },
  });
  if (!conversation) return null;
  const usage = await tx.usageEvent.findUnique({
    where: {
      idempotencyKey: `agent:${input.conversationId}:${input.observedVersion}`,
    },
    select: {
      id: true,
      shopId: true,
      sourceId: true,
      sourceType: true,
      metric: true,
      quantity: true,
      billingPeriodId: true,
      correctionOfUsageEventId: true,
      _count: { select: { corrections: true } },
    },
  });
  if (
    !usage?.sourceId ||
    usage.shopId !== input.shopId ||
    usage.metric !== "OUTBOUND_AUTOMATED_MESSAGE" ||
    usage.sourceType !== "OUTBOUND_AUTOMATED_MESSAGE" ||
    Number(usage.quantity) !== 1 ||
    usage.correctionOfUsageEventId !== null ||
    usage._count.corrections !== 0
  )
    return null;
  const message = await tx.conversationMessage.findFirst({
    where: {
      id: usage.sourceId,
      conversationId: input.conversationId,
      direction: "OUTBOUND",
      senderType: "AGENT",
      status: "PENDING",
      contentType: "TEXT",
      providerMessageId: null,
      providerDispatchKey: null,
      providerDispatchAdmittedAt: null,
      providerDispatchControlRevision: null,
      dispatchProviderAccountId: null,
      dispatchProviderPhoneNumberId: null,
      sentAt: null,
      deliveredAt: null,
      readAt: null,
      failedAt: null,
      providerFailureCode: null,
      inReplyToProviderId: null,
      providerMediaId: null,
      deliveryParts: { none: {} },
      merchantSendCommand: null,
      recoveryOutreachAttempt: null,
      deliveryRetryIntent: null,
      marketingRestrictionClearance: null,
      allowanceBlockId:
        input.checkoutRecoveryId === null ? null : { not: null },
    },
    select: { id: true, content: true, outboundPresentation: true },
  });
  if (!message) return null;
  // One exact usage event owns the original message; never replay compensated
  // or multiply-owned content under a different logical response key.
  if (
    (await tx.usageEvent.count({
      where: {
        sourceId: message.id,
        metric: "OUTBOUND_AUTOMATED_MESSAGE",
        id: { not: usage.id },
      },
    })) !== 0
  )
    return null;
  const frozen =
    input.checkoutRecoveryId === null
      ? readFrozenAgentText(message.outboundPresentation)
      : readFrozenRecoveryAgentReply(message.outboundPresentation);
  if (!frozen || frozen.plan.body !== message.content) return null;
  const { receipt, recoveryId, recipientDigest } = frozen.agentText;
  if (
    recoveryId !== input.checkoutRecoveryId ||
    receipt.shopId !== input.shopId ||
    receipt.conversationId !== input.conversationId ||
    receipt.messageId !== message.id ||
    receipt.inboundVersion !== input.observedVersion ||
    receipt.controlRevision !== input.expectedControlRevision ||
    recipientDigest !== agentTextRecipientDigest(input.to)
  )
    return null;
  return {
    conversation,
    messageId: message.id,
    frozen,
    billingPeriodId: usage.billingPeriodId,
  };
}
