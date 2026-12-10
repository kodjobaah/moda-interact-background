import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import {
  readPersistedConversationPlan,
  readFrozenRecoveryAgentReply,
  agentTextRecipientDigest,
  readFrozenCommonText,
  asMessageDeliveryReceipt,
  matchesConversationReceipt,
  sameConversationPlan,
  validConversationPlan,
} from "../../conversation-delivery-plan.js";
import { trustedHttpsUrl } from "../../conversation-wrappers/repository.js";
import {
  isCheckoutRecoveryWithinLifetime,
  parseCheckoutRecoveryLifetimeDays,
} from "../../recovery-lifetime/checkout-recovery-lifetime.js";
import { currentBrandPlanMatches } from "../../conversation-brand-media.js";
import { currentRecoveryShopHeaderMatches } from "../recovery-shop-header-verification.js";
import { parsePreparedEvidence } from "../human-prepared-command.service.js";
import {
  first,
  rows,
  type RecoveryContext,
  type SqlTransaction,
} from "../recovery-conversation.sql.js";
import type {
  DispatchInput,
  LockedHumanCommand,
  SuppressedPermit,
} from "./types.js";

export async function checkRecoveryShopHeader(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
): Promise<SuppressedPermit | null> {
  if (
    input.recoveryShopHeader &&
    (input.deliveryKind === "TEMPLATE" ||
      !context.shopId ||
      !(await currentRecoveryShopHeaderMatches(
        tx,
        input.recoveryShopHeader,
        input.expectedContent ?? null,
        context.shopId,
        input.conversationId,
      )))
  ) {
    return {
      kind: "suppressed",
      reason: "recovery-shop-header-stale",
    } as const;
  }
  return null;
}

export async function checkBrandImage(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  command: LockedHumanCommand | null,
): Promise<SuppressedPermit | null> {
  if (input.deliveryPlan?.kind === "BRAND_IMAGE") {
    const storedMedia =
      input.senderType === "HUMAN"
        ? parsePreparedEvidence(
            command!.preparedTextBody,
            command!.preparedWrapperEvidence,
            command!.preparedAt,
          )?.mediaPreparation
        : readPersistedConversationPlan(
            (
              await first<{ outboundPresentation: unknown }>(
                tx,
                `SELECT "outboundPresentation" FROM "whatsapp"."ConversationMessage" WHERE "id"=$1 AND "conversationId"=$2 FOR UPDATE`,
                input.messageId,
                context.id,
              )
            )?.outboundPresentation,
          )?.brand;
    if (
      !storedMedia ||
      !(await currentRecoveryShopHeaderMatches(
        tx,
        storedMedia.recoveryShopHeader,
        input.deliveryPlan.body,
        context.shopId,
        input.conversationId,
      )) ||
      !(await currentBrandPlanMatches(
        tx,
        input.deliveryPlan,
        context.shopId,
        storedMedia.policyRef,
        { usePreparedLogo: input.senderType !== "HUMAN" },
      ))
    )
      return {
        kind: "suppressed",
        reason: "brand-media-stale",
      } as const;
  }
  return null;
}

export async function checkPreparedPresentation(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  messageId: string,
): Promise<SuppressedPermit | null> {
  if (
    input.deliveryPlan?.kind === "TEXT" &&
    input.recoveryShopHeader?.schemaVersion === 2
  ) {
    const stored = await first<{ outboundPresentation: unknown }>(
      tx,
      `SELECT "outboundPresentation" FROM "whatsapp"."ConversationMessage" WHERE "id"=$1 AND "conversationId"=$2 FOR UPDATE`,
      messageId,
      context.id,
    );
    const common = readFrozenCommonText(stored?.outboundPresentation);
    if (
      !common ||
      canonicalJson(common.recoveryShopHeader) !==
        canonicalJson(input.recoveryShopHeader) ||
      canonicalJson(asMessageDeliveryReceipt(common.receipt)) !==
        canonicalJson(input.presentationReceipt)
    )
      return {
        kind: "suppressed",
        reason: "invalid-presentation",
      } as const;
  }
  if (input.deliveryPlan) {
    const stored = await rows<{
      content: string;
      outboundPresentation: unknown;
    }>(
      tx,
      `
          SELECT "content","outboundPresentation" FROM "whatsapp"."ConversationMessage"
          WHERE "id"=$1 AND "conversationId"=$2 AND "direction"='OUTBOUND' AND "senderType"=$3::"whatsapp"."MessageSenderType" FOR UPDATE`,
      messageId,
      context.id,
      input.senderType,
    );
    const frozenBrand = stored[0]
      ? readPersistedConversationPlan(stored[0].outboundPresentation)?.brand
      : null;
    if (
      input.deliveryPlan.kind === "BRAND_IMAGE" &&
      (!frozenBrand ||
        canonicalJson(asMessageDeliveryReceipt(frozenBrand.receipt)) !==
          canonicalJson(input.presentationReceipt))
    )
      return {
        kind: "suppressed",
        reason: "invalid-presentation",
      } as const;
    if (
      !matchesConversationReceipt(input.presentationReceipt, {
        ...input,
        messageId,
      }) ||
      stored.length !== 1 ||
      !sameConversationPlan(
        stored[0]!.outboundPresentation,
        input.deliveryPlan,
      ) ||
      !validConversationPlan(
        input.deliveryPlan,
        stored[0]!.content,
        context.shopId,
        input.presentationReceipt,
      ) ||
      input.expectedContent !== stored[0]!.content
    )
      return {
        kind: "suppressed",
        reason: "invalid-presentation",
      } as const;
    if (input.agentTextReplay) {
      const prepared = readFrozenRecoveryAgentReply(
        stored[0]!.outboundPresentation,
      );
      const evidence = prepared?.agentText.evidence;
      if (
        !prepared ||
        !evidence ||
        input.senderType !== "AGENT" ||
        prepared.agentText.recoveryId !== context.recoveryId ||
        prepared.agentText.recipientDigest !==
          agentTextRecipientDigest(input.recipient) ||
        canonicalJson(prepared.agentText) !==
          canonicalJson(input.agentTextReplay) ||
        canonicalJson(prepared.agentText.receipt) !==
          canonicalJson(input.presentationReceipt) ||
        canonicalJson(evidence.header) !==
          canonicalJson(input.recoveryShopHeader) ||
        canonicalJson(evidence.productContextUpdate) !==
          canonicalJson(input.productContextUpdate ?? null)
      )
        return { kind: "suppressed", reason: "invalid-presentation" } as const;
      if (
        evidence.checkoutUrl &&
        !(await currentPreparedCheckoutUrlMatches(
          tx,
          context,
          evidence.checkoutUrl,
        ))
      )
        return {
          kind: "suppressed",
          reason: "prepared-checkout-url-stale",
        } as const;
    }
  }
  return null;
}

async function currentPreparedCheckoutUrlMatches(
  tx: SqlTransaction,
  context: RecoveryContext,
  checkoutUrl: string,
): Promise<boolean> {
  const recovery = await first<{
    domain: string;
    checkoutUrl: string | null;
    expiredAt: Date | null;
    lastExternalActivityAt: Date;
    checkoutRecoveryLifetimeDays: number;
  }>(
    tx,
    `SELECT s."domain",r."checkoutUrl",r."expiredAt",r."lastExternalActivityAt",p."checkoutRecoveryLifetimeDays"
      FROM "commerce"."CheckoutRecovery" r
      JOIN "commerce"."Shop" s ON s."id"=r."shopId"
      JOIN "public"."BackgroundRuntimeConfig" p ON p."id"='default'
      WHERE r."id"=$1 AND r."shopId"=$2 AND r."status" IN ('DETECTED','MESSAGE_SENT','ENGAGED')
      FOR SHARE OF r,p`,
    context.recoveryId,
    context.shopId,
  );
  if (
    !recovery ||
    trustedHttpsUrl(recovery.checkoutUrl, recovery.domain) !== checkoutUrl
  )
    return false;
  const now = new Date();
  let lifetime: number;
  try {
    lifetime = parseCheckoutRecoveryLifetimeDays(
      recovery.checkoutRecoveryLifetimeDays,
    );
  } catch {
    return false;
  }
  return (
    (!recovery.expiredAt || recovery.expiredAt > now) &&
    isCheckoutRecoveryWithinLifetime({
      lastExternalActivityAt: recovery.lastExternalActivityAt,
      now,
      checkoutRecoveryLifetimeDays: lifetime,
    })
  );
}
