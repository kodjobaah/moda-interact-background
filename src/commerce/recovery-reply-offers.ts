import { InitialOutreachCheckoutOfferSetSchema } from "@modainteract/moda-interact-shared/commerce";
import {
  RecoveryReplyOfferSchema,
  type RecoveryReplyOffer,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import {
  historyDelivery,
  historyDeliverySelect,
  type DeliveryHistoryRow,
} from "./history-delivery.js";

export const recoveryReplyOfferAttempts = {
  where: { trigger: "INITIAL" as const },
  orderBy: { sequence: "desc" as const },
  take: 1,
  select: {
    outboundMessage: {
      select: {
        ...historyDeliverySelect,
        id: true,
        direction: true,
        senderType: true,
        content: true,
      },
    },
  },
};

export function confirmedRecoveryReplyOffers(
  attempts: readonly { outboundMessage: DeliveryHistoryRow | null }[] | undefined,
  conversationId: string,
): RecoveryReplyOffer[] {
  const row = attempts?.[0]?.outboundMessage;
  if (!row || row.conversationId !== conversationId ||
      row.senderType !== "AUTOMATION" || !row.providerMessageId ||
      historyDelivery(row) !== "confirmed") return [];
  try {
    const receipt = JSON.parse(row.content);
    const promise = receipt?.recoveryPromise;
    if (receipt?.contract !== "moda.whatsapp.automated-template-parameters.v1" ||
        promise?.promotionTarget !== "CHECKOUT") return [];
    const codes: string[] = [];
    if (promise.kind === "CHECKOUT_DISCOUNT") {
      const set = InitialOutreachCheckoutOfferSetSchema.safeParse(promise.offerSet);
      if (!set.success) return [];
      for (const offer of set.data.offers)
        if (offer.method === "CODE" && offer.code) codes.push(offer.code);
    } else if (promise.kind === "CODE_OFFER" && typeof promise.code === "string") {
      codes.push(promise.code);
    }
    const details = RecoveryReplyOfferSchema.array().max(3).safeParse(promise.replyOffers);
    return [...new Set(codes)].flatMap((code) => {
      const projected = details.success
        ? details.data.find((offer) => offer.code === code)
        : undefined;
      const fallback = RecoveryReplyOfferSchema.safeParse({ code });
      return projected ? [projected] : fallback.success ? [fallback.data] : [];
    });
  } catch {
    return [];
  }
}
