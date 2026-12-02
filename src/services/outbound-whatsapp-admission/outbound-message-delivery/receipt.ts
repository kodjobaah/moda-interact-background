import { recoveryAllowanceService } from "../../recovery-allowance/renewal.service.js";
import { MessageStatus } from "@prisma/client";
import type { DeliveryContext } from "./dependencies.js";

export async function markSent(
  ctx: Pick<DeliveryContext, "database">,
  conversationId: string,
  messageId: string,
  providerMessageId: string,
): Promise<void> {
  const receivedAt = new Date();
  const allowanceBlockId = await ctx.database.$transaction(
    async (transaction) => {
      // Lock the parent first, matching the final permit transaction.
      // A failed receipt update rolls back the parent timestamp as well.
      await transaction.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: receivedAt },
      });
      const sent = await transaction.conversationMessage.update({
        where: {
          id: messageId,
          AND: {
            conversationId,
            direction: "OUTBOUND",
            senderType: { in: ["AUTOMATION", "AGENT"] },
            status: MessageStatus.PENDING,
            providerDispatchKey: { not: null },
            providerDispatchAdmittedAt: { not: null },
            providerDispatchControlRevision: { not: null },
            providerMessageId: null,
            sentAt: null,
            deliveredAt: null,
            readAt: null,
            failedAt: null,
          },
        },
        data: {
          providerMessageId,
          status: MessageStatus.SENT,
          sentAt: receivedAt,
        },
      });
      return sent.allowanceBlockId;
    },
  );
  if (allowanceBlockId)
    await recoveryAllowanceService.reconcileConversation(conversationId);
}
