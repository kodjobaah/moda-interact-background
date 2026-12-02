import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import type {
  WooInitialFinalPermitInput,
  WooInitialFinalPermit,
  WooInitialSuppression,
} from "./types.js";

export async function checkWooInitialDispatchKey(
  tx: Prisma.TransactionClient,
  input: WooInitialFinalPermitInput,
): Promise<{ kind: "ready"; key: string } | WooInitialSuppression> {
  const key = `arch046-woo-initial-${createHash("sha256")
    .update(input.shopId)
    .update("\0")
    .update(input.attemptId)
    .digest("hex")}`;
  // The unique provider-dispatch key outlives an accidentally deleted
  // UsageEvent: still refuse a second provider call for this attempt.
  const priorPermit = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `
        SELECT "id" FROM "whatsapp"."ConversationMessage"
        WHERE "providerDispatchKey"=$1 LIMIT 1`,
    key,
  );
  if (priorPermit.length)
    return { kind: "suppressed", reason: "already-admitted-or-sent" };
  return { kind: "ready", key };
}

/** The final conditional write is the sole durable provider dispatch permit. */
export async function persistWooInitialPermit(
  tx: Prisma.TransactionClient,
  input: WooInitialFinalPermitInput,
  key: string,
  controlRevision: number,
  sender: WhatsAppSenderIdentity,
): Promise<WooInitialFinalPermit> {
  const permitted = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `
        UPDATE "whatsapp"."ConversationMessage"
        SET "providerDispatchKey"=$2,
          "providerDispatchAdmittedAt"=statement_timestamp(),
          "providerDispatchControlRevision"=$3,"dispatchProviderAccountId"=$6,"dispatchProviderPhoneNumberId"=$7
        WHERE "id"=$1 AND "conversationId"=$4
          AND "direction"='OUTBOUND' AND "senderType"='AUTOMATION'
          AND "status"='PENDING' AND "providerDispatchKey" IS NULL
          AND "providerDispatchAdmittedAt" IS NULL AND "providerDispatchControlRevision" IS NULL
          AND "providerMessageId" IS NULL AND "sentAt" IS NULL AND "deliveredAt" IS NULL
          AND "readAt" IS NULL AND "failedAt" IS NULL AND "content"=$5
        RETURNING "id"`,
    input.messageId,
    key,
    controlRevision,
    input.conversationId,
    input.expectedContent,
    sender.providerAccountId,
    sender.providerPhoneNumberId,
  );
  return permitted.length === 1
    ? { kind: "admitted", sender }
    : { kind: "suppressed", reason: "already-admitted-or-sent" };
}
