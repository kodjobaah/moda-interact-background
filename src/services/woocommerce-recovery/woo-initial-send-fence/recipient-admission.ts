import type { Prisma } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import { releasePreparedInitialFunding } from "../../recovery-billing/deferred-initial-funding.js";
import { checkInitialRetryPermit } from "../../recovery-delivery-retry/initial-permit.js";
import { lockRecipientRetryWindow } from "../../recovery-delivery-retry/recipient-window.js";
import {
  checkDispatchSender,
  type DispatchSenderSnapshot,
} from "../../recovery-sender-pool/dispatch-sender.js";
import type { FinalTemplateIdentity } from "../../recovery-template-integration/final-template-registration.service.js";
import type {
  WooInitialFinalPermitInput,
  WooInitialSuppression,
} from "./types.js";

type RecipientAdmission =
  { kind: "ready"; sender: WhatsAppSenderIdentity } | WooInitialSuppression;

/** Check retry and sender evidence, then lock the existing recipient-wide window. */
export async function checkWooInitialRecipient(
  tx: Prisma.TransactionClient,
  input: WooInitialFinalPermitInput,
  retry: boolean,
  senderSnapshot: DispatchSenderSnapshot,
  registration: FinalTemplateIdentity,
  logger: StructuredLogger,
  clock: () => Date,
): Promise<RecipientAdmission> {
  let retrySender: WhatsAppSenderIdentity | undefined;
  if (retry) {
    const gate = await checkInitialRetryPermit(
      tx,
      {
        shopId: input.shopId,
        recoveryId: input.recoveryId,
        conversationId: input.conversationId,
        attemptId: input.attemptId,
        recipient: input.recipient,
        now: clock(),
      },
      logger,
    );
    if (gate.kind === "held")
      return { kind: "suppressed", reason: gate.reason };
    retrySender = gate.sender;
  }
  const sender = await checkDispatchSender(tx, {
    snapshot: senderSnapshot,
    conversationId: input.conversationId,
    recipient: input.recipient,
    recovery: true,
    ...(retrySender ? { expectedSender: retrySender } : {}),
  });
  if (!sender || sender.providerAccountId !== registration.senderWabaId)
    return {
      kind: "suppressed",
      reason: "sender-assignment-unavailable",
    };
  {
    const window = await lockRecipientRetryWindow(tx, {
      intentId: retry ? input.attemptId.slice("retry_".length) : null,
      recipient: input.recipient,
      now: clock(),
    });
    if (window.kind === "held") {
      if (window.reason === "recipient-retry-cooldown") {
        await releasePreparedInitialFunding(
          tx,
          {
            shopId: input.shopId,
            recoveryId: input.recoveryId,
            outreachAttemptId: input.attemptId,
            outboundMessageId: input.messageId,
          },
          input.recoveryCreditSourceKey,
          clock(),
        );
      }
      logger.debug("recovery.delivery_retry.recipient_permit_held", {
        shopId: input.shopId,
        checkoutRecoveryId: input.recoveryId,
        outreachAttemptId: input.attemptId,
        outboundMessageId: input.messageId,
        reason: window.reason,
        notBeforeAt: window.notBeforeAt,
      });
      return { kind: "suppressed", reason: window.reason };
    }
  }
  return { kind: "ready", sender };
}
