import { Prisma, type PrismaClient } from "@prisma/client";

export type AgentTurnIdentity = Readonly<{
  shopId: string;
  conversationId: string;
  observedVersion: number;
  purpose?: "clarification";
}>;

/** This is a read-only receipt proof, never authority to resume a send.
 * Incomplete multipart roots, uncertain dispatches and mismatched usage are
 * held for their existing owners; a duplicate key alone is not a receipt. */
export async function hasConfirmedAgentTurnReceipt(
  database: Pick<PrismaClient, "$transaction">,
  input: AgentTurnIdentity,
): Promise<boolean> {
  return database.$transaction(
    async (tx) => {
      const usage = await tx.usageEvent.findUnique({
        where: {
          idempotencyKey: `${input.purpose ?? "agent"}:${input.conversationId}:${input.observedVersion}`,
        },
        select: {
          shopId: true,
          metric: true,
          quantity: true,
          sourceType: true,
          sourceId: true,
        },
      });
      if (
        !usage?.sourceId ||
        usage.shopId !== input.shopId ||
        usage.metric !== "OUTBOUND_AUTOMATED_MESSAGE" ||
        Number(usage.quantity) !== 1 ||
        (usage.sourceType !== "OUTBOUND_AUTOMATED_MESSAGE" &&
          usage.sourceType !== "OUTBOUND_AUTOMATED_TERMINAL")
      )
        return false;
      const receipt = await tx.conversationMessage.findFirst({
        where: {
          id: usage.sourceId,
          conversationId: input.conversationId,
          direction: "OUTBOUND",
          senderType: "AGENT",
          status: { in: ["SENT", "DELIVERED", "READ"] },
          sentAt: { not: null },
          failedAt: null,
          providerFailureCode: null,
          providerDispatchKey: { not: null },
          providerDispatchAdmittedAt: { not: null },
          providerDispatchControlRevision: { not: null },
          merchantSendCommand: null,
          recoveryOutreachAttempt: null,
          OR: [
            { providerMessageId: { not: null }, deliveryParts: { none: {} } },
            {
              providerMessageId: null,
              deliveryParts: {
                some: {},
                every: {
                  state: { in: ["ACKNOWLEDGED", "DELIVERED", "READ"] },
                  providerMessageId: { not: null },
                  providerDispatchKey: { not: null },
                  providerDispatchAdmittedAt: { not: null },
                  acknowledgedAt: { not: null },
                  failedAt: null,
                  unknownAt: null,
                  cancelledAt: null,
                },
              },
            },
          ],
          conversation: {
            is: {
              OR: [
                { shopId: input.shopId, checkoutRecovery: null },
                {
                  checkoutRecovery: { is: { shopId: input.shopId } },
                  OR: [{ shopId: null }, { shopId: input.shopId }],
                },
              ],
            },
          },
        },
        select: { id: true },
      });
      return receipt !== null;
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}
