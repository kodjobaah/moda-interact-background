import type { WhatsAppSenderIdentity } from "../integration/whatsapp/types.js";
import type { WhatsAppService } from "./whatsapp.service.js";

type SendPort = Pick<WhatsAppService, "sendWhatsAppText" | "sendWhatsAppImage">;

export function sendConversationPayload(
  provider: SendPort,
  input: {
    to: string;
    outboundText: string;
    plan?:
      | { kind: "TEXT" }
      | { kind: string; body: string; image: { publicUrl: string } }
      | undefined;
    sender?: WhatsAppSenderIdentity;
    previewUrl?: boolean | undefined;
    replyToProviderMessageId?: string | undefined;
  },
) {
  const {
    to,
    outboundText,
    plan,
    sender,
    previewUrl,
    replyToProviderMessageId,
  } = input;
  const recipient = {
    to,
    ...(sender ? { expectedSender: sender } : {}),
    ...(replyToProviderMessageId ? { replyToProviderMessageId } : {}),
  };
  return plan && "image" in plan
    ? provider.sendWhatsAppImage({
        ...recipient,
        link: plan.image.publicUrl,
        caption: plan.body,
      })
    : provider.sendWhatsAppText({
        ...recipient,
        text: outboundText,
        ...(previewUrl !== undefined ? { previewUrl } : {}),
      });
}
