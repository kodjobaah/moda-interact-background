import { readRecoveryDispatchSender } from "../../recovery-sender-pool/dispatch-sender.js";
import { prepareFrozenCommonReply } from "../../recovery-multipart/preparation.js";
import { readCommonLayoutReceipt } from "../../recovery-multipart/common-layout.js";
import {
  messageBrandReceipt,
  matchesConversationReceipt,
} from "../../conversation-delivery-plan.js";
import type { OutboundAdmissionResult } from "../outbound-whatsapp-admission.types.js";
import type { PreparedConversationInput } from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";
import { hasCompletedPreparation } from "./message-preparation.js";
import { approvePreparedOutbound } from "./moderation.js";
import { suppressed } from "./delivery-outcome.js";
import { revalidateBeforeProvider } from "./final-admission.js";

type MultipartInput = {
  [
    Key in
      | "compositeReceipt"
      | "commonLayout"
      | "multipartPlan"
      | "brandMediaPolicy"
      | "messageId"
      | "shopId"
      | "conversationId"
      | "terminal"
      | "executionScope"
      | "to"
      | "text"
      | "expectedControlRevision"
      | "expectedInboundVersion"
      | "turnLease"
      | "productContextUpdate"
      | "presentationReceipt"
      | "prepareRecoveryFooter"
  ]: PreparedConversationInput[Key];
};

export async function sendMultipartConversation(
  ctx: Pick<
    DeliveryContext,
    | "database"
    | "executionEligibility"
    | "failPrepared"
    | "moderation"
    | "multipart"
    | "ownership"
  >,
  {
    compositeReceipt,
    commonLayout,
    multipartPlan,
    brandMediaPolicy,
    messageId,
    shopId,
    conversationId,
    terminal,
    executionScope = "general",
    to,
    text,
    expectedControlRevision,
    expectedInboundVersion,
    turnLease,
    productContextUpdate,
    presentationReceipt,
    prepareRecoveryFooter,
  }: MultipartInput,
): Promise<OutboundAdmissionResult> {
  const common = readCommonLayoutReceipt(commonLayout, conversationId);
  const owner = await ctx.ownership.readTurnOwnership(conversationId);
  if (
    !common ||
    !multipartPlan ||
    terminal ||
    prepareRecoveryFooter ||
    !owner ||
    owner.mode !== "AI" ||
    owner.shopId !== shopId ||
    owner.revision !== expectedControlRevision ||
    !matchesConversationReceipt(presentationReceipt, {
      shopId,
      conversationId,
      messageId,
      ...(expectedInboundVersion === undefined
        ? {}
        : { expectedInboundVersion }),
      ...(expectedControlRevision === undefined
        ? {}
        : { expectedControlRevision }),
    }) ||
    common.shopId !== shopId ||
    common.boundaries.header +
      common.boundaries.body +
      common.boundaries.footer !==
      text
  ) {
    await ctx.failPrepared(messageId, {
      shopId,
      conversationId,
      unpreparedOnly: true,
    });
    return suppressed(
      "conversation-invalid",
      "MULTIPART_SCOPE_INVALID",
      "multipart",
    );
  }
  const engine =
    ctx.multipart ??
    (await import("../../recovery-multipart/runtime.js"))
      .recoveryMultipartEngine;
  // Replays are resumed by the engine/repair from immutable stored source;
  // never recompose a prepared group or acquire a newer ownership snapshot.
  if (await hasCompletedPreparation(ctx, messageId))
    return {
      kind: "admitted",
      shopId,
      messageId,
      conversationId,
      terminal,
      executionScope,
      deliveryState: "pending",
    };
  const suppression = await revalidateBeforeProvider(ctx, {
    kind: "admitted",
    shopId,
    messageId,
    conversationId,
    terminal,
    executionScope,
  });
  if (suppression) return suppression;
  const source = prepareFrozenCommonReply({
    preparation: {
      plan: multipartPlan,
      policyRef: brandMediaPolicy ?? null,
      receipt: messageBrandReceipt(presentationReceipt!),
      ...(compositeReceipt ? { compositeReceipt } : {}),
    },
    common,
    messageId,
    recoveryId: owner.recoveryId,
    recipient: to,
    sender: await readRecoveryDispatchSender(
      conversationId,
      to,
      turnLease ? owner.recoveryId : undefined,
    ),
    command: null,
    now: new Date(),
    ...(productContextUpdate ? { productContextUpdate } : {}),
  });
  if (turnLease) await engine.freeze(source, turnLease);
  else await engine.freeze(source);
  const moderationRefusal = await approvePreparedOutbound(ctx, {
    shopId,
    conversationId,
    messageId,
    outboundText: text,
  });
  if (moderationRefusal) return moderationRefusal;
  const outcome = turnLease
    ? await engine.continue(messageId, turnLease)
    : await engine.continue(messageId);
  if (outcome === "turn-lease-lost")
    return suppressed(outcome, outcome, "multipart");
  return outcome === "failed" || outcome === "cancelled"
    ? suppressed(
        "conversation-invalid",
        outcome === "failed"
          ? "MULTIPART_OUTCOME_FAILED"
          : "MULTIPART_OUTCOME_CANCELLED",
        "multipart",
      )
    : {
        kind: "admitted",
        shopId,
        messageId,
        conversationId,
        terminal,
        executionScope,
        deliveryState: "pending",
      };
}
