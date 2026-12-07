import { createHmac } from "node:crypto";

export function buildInboundText({
  customer,
  wabaId,
  senderId,
  messageId,
  text,
  replyTo,
}) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: wabaId,
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: senderId },
              contacts: [{ wa_id: customer }],
              messages: [
                {
                  from: customer,
                  id: messageId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body: text },
                  ...(replyTo ? { context: { id: replyTo } } : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export function postInboundText(payload, { webhookUrl, appSecret, signal }) {
  const body = JSON.stringify(payload);
  const signature = createHmac("sha256", appSecret).update(body).digest("hex");
  return fetch(webhookUrl, {
    method: "POST",
    redirect: "error",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000),
    headers: {
      "Content-Type": "application/json",
      "X-Hub-Signature-256": `sha256=${signature}`,
    },
    body,
  });
}
