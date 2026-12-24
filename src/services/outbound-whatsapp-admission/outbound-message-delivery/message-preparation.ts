import {
  lockTurnLease,
  TurnLeaseLostError,
  type ConversationTurnLease,
} from "../../conversation-turn-lease.js";
import {
  freezeCommonText,
  freezeAgentText,
  type AgentTextReplayIdentity,
  freezeBrandMedia,
  readPersistedConversationPlan,
  messageBrandReceipt,
  asMessageDeliveryReceipt,
  sameConversationPlan,
  matchesConversationReceipt,
  type ConversationDeliveryReceipt,
} from "../../conversation-delivery-plan.js";
import type { RecoveryLayoutReceipt } from "../../recovery-multipart/common-layout.js";
import { createHash } from "node:crypto";
import { Prisma, MessageStatus } from "@prisma/client";
import type { ConversationMediaDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import type { AdmittedOutbound } from "./contracts.js";
import type { DeliveryContext } from "./dependencies.js";

/** A persisted plan or assessed complete body is frozen even before the provider permit. */
export async function frozenPending(
  ctx: Pick<DeliveryContext, "database">,
  admission: Pick<AdmittedOutbound, "shopId" | "conversationId" | "messageId">,
): Promise<
  | {
      body: string;
      plan?: ConversationMediaDeliveryPlan;
      receipt?: ConversationDeliveryReceipt;
      agentText?: AgentTextReplayIdentity;
      header?: RecoveryLayoutReceipt;
      policy?: import("../../conversation-brand-media.js").BrandMediaPolicyRef;
    }
  | "INVALID"
  | null
> {
  if (typeof ctx.database.$queryRawUnsafe !== "function") return null;
  const rows = await ctx.database.$queryRawUnsafe<
    Array<{
      content: string;
      outboundPresentation: unknown;
      contentSha256: string | null;
    }>
  >(
    `
      SELECT m."content",m."outboundPresentation",a."contentSha256"
      FROM "whatsapp"."ConversationMessage" m
      LEFT JOIN "whatsapp"."ConversationModerationAssessment" a ON a."conversationMessageId"=m."id" AND a."inputKind"='TEXT'
      JOIN "whatsapp"."Conversation" c ON c."id"=m."conversationId"
      LEFT JOIN "commerce"."CheckoutRecovery" r ON r."id"=c."checkoutRecoveryId"
      WHERE m."id"=$1 AND m."conversationId"=$2 AND m."direction"='OUTBOUND'
        AND m."senderType" IN ('AGENT','AUTOMATION') AND COALESCE(r."shopId",c."shopId")=$3`,
    admission.messageId,
    admission.conversationId,
    admission.shopId,
  );
  const row = rows?.[0];
  if (!row) return null;
  if (row.outboundPresentation != null) {
    const parsed = readPersistedConversationPlan(row.outboundPresentation);
    if (!parsed || parsed.plan.body !== row.content) return "INVALID";
    const persisted = parsed.brand ?? parsed.common;
    const receipt = persisted
      ? asMessageDeliveryReceipt(persisted.receipt)
      : (parsed.agentText?.receipt ?? null);
    if (
      (persisted || parsed.agentText) &&
      (!receipt ||
        receipt.shopId !== admission.shopId ||
        receipt.conversationId !== admission.conversationId ||
        receipt.messageId !== admission.messageId)
    )
      return "INVALID";
    return {
      body: row.content,
      plan: parsed.plan,
      ...(receipt ? { receipt } : {}),
      ...(parsed.agentText ? { agentText: parsed.agentText } : {}),
      ...(parsed.agentText?.recoveryId
        ? { header: parsed.agentText.evidence.header }
        : {}),
      ...(persisted
        ? {
            header: persisted.recoveryShopHeader,
            ...(parsed.brand ? { policy: parsed.brand.policyRef } : {}),
          }
        : {}),
    };
  }
  const hash = createHash("sha256").update(row.content, "utf8").digest("hex");
  return rows.some((value) => value.contentSha256 === hash)
    ? { body: row.content }
    : null;
}

/** A read avoids cleanup or moderation side effects on a replay; the guarded
 * write below is the definitive protection against an admission racing it.
 */
export async function hasCompletedPreparation(
  ctx: Pick<DeliveryContext, "database">,
  messageId: string,
): Promise<boolean> {
  const message = await ctx.database.conversationMessage.findUnique({
    where: { id: messageId },
    select: {
      status: true,
      providerDispatchKey: true,
      providerDispatchAdmittedAt: true,
    },
  });
  return (
    !message ||
    message.status !== MessageStatus.PENDING ||
    message.providerDispatchKey !== null ||
    message.providerDispatchAdmittedAt !== null
  );
}

/** Never change persisted content once any sender has acquired a dispatch
 * permit. The unique id plus AND predicates form an atomic compare-and-set.
 * Nullable unique fields belong in a nested WhereInput, not at the top level
 * of Prisma's WhereUniqueInput (which rejects null for providerDispatchKey).
 */
export async function prepareUnadmittedContent(
  ctx: Pick<DeliveryContext, "database">,
  messageId: string,
  content: string,
  plan?: ConversationMediaDeliveryPlan,
  scope?: { shopId: string; conversationId: string },
  receipt?: ConversationDeliveryReceipt,
  recoveryShopHeader?: RecoveryLayoutReceipt,
  policy?: import("../../conversation-brand-media.js").BrandMediaPolicyRef,
  agentTextReplay?: AgentTextReplayIdentity,
  turnLease?: ConversationTurnLease,
): Promise<boolean> {
  if (
    plan?.kind === "BRAND_IMAGE" &&
    (!receipt ||
      !policy ||
      !recoveryShopHeader ||
      !scope ||
      !matchesConversationReceipt(receipt, {
        shopId: scope.shopId,
        conversationId: scope.conversationId,
        messageId,
        expectedInboundVersion: receipt.inboundVersion,
        expectedControlRevision: receipt.controlRevision,
      }))
  )
    return false;
  if (plan || turnLease)
    return ctx.database.$transaction(async (tx) => {
      if (
        turnLease &&
        (scope?.conversationId !== turnLease.conversationId ||
          !(await lockTurnLease(tx, turnLease)))
      )
        throw new TurnLeaseLostError();
      if (!plan)
        return writePlainContent(
          tx,
          messageId,
          content,
          turnLease?.conversationId,
        );
      const rows = await tx.$queryRawUnsafe<
        {
          content: string;
          outboundPresentation: unknown;
          senderType: string;
          status: string;
          providerDispatchKey: string | null;
          providerDispatchAdmittedAt: Date | null;
        }[]
      >(
        `
        SELECT "content","outboundPresentation","senderType"::text,"status"::text,"providerDispatchKey","providerDispatchAdmittedAt"
        FROM "whatsapp"."ConversationMessage" m
        WHERE m."id"=$1 AND m."conversationId"=$2 AND m."direction"='OUTBOUND'
          AND EXISTS (SELECT 1 FROM "whatsapp"."Conversation" c
            LEFT JOIN "commerce"."CheckoutRecovery" r ON r."id"=c."checkoutRecoveryId"
            WHERE c."id"=m."conversationId" AND COALESCE(r."shopId",c."shopId")=$3
              AND (c."shopId" IS NULL OR c."shopId"=$3)) FOR UPDATE`,
        messageId,
        scope?.conversationId,
        scope?.shopId,
      );
      const row = rows[0];
      if (
        !row ||
        (row.senderType !== "AGENT" &&
          !(
            (plan.kind === "BRAND_IMAGE" ||
              recoveryShopHeader?.schemaVersion === 2) &&
            row.senderType === "AUTOMATION"
          )) ||
        row.status !== "PENDING" ||
        row.providerDispatchKey ||
        row.providerDispatchAdmittedAt
      )
        return false;
      if (
        row.outboundPresentation !== null &&
        (!sameConversationPlan(row.outboundPresentation, plan) ||
          row.content !== content)
      )
        return false;
      const existingReplay = readPersistedConversationPlan(
        row.outboundPresentation,
      )?.agentText;
      if (
        existingReplay &&
        canonicalJson(existingReplay) !== canonicalJson(agentTextReplay ?? null)
      )
        return false;
      if (
        agentTextReplay &&
        (row.senderType !== "AGENT" ||
          (agentTextReplay.recoveryId === null && plan.kind !== "TEXT") ||
          !receipt ||
          canonicalJson(receipt) !== canonicalJson(agentTextReplay.receipt) ||
          !scope ||
          receipt.shopId !== scope.shopId ||
          receipt.conversationId !== scope.conversationId ||
          receipt.messageId !== messageId ||
          (row.outboundPresentation !== null && !existingReplay))
      )
        return false;
      const persisted =
        plan.kind === "BRAND_IMAGE"
          ? freezeBrandMedia(
              plan,
              messageBrandReceipt(receipt!),
              recoveryShopHeader!,
              policy!,
            )
          : plan.kind === "TEXT" && recoveryShopHeader?.schemaVersion === 2
            ? freezeCommonText(
                plan,
                messageBrandReceipt(receipt!),
                recoveryShopHeader,
              )
            : plan;
      if (
        (plan.kind === "BRAND_IMAGE" ||
          recoveryShopHeader?.schemaVersion === 2) &&
        row.outboundPresentation !== null &&
        canonicalStoredReceipt(row.outboundPresentation) !==
          canonicalJson(receipt)
      )
        return false;
      await tx.conversationMessage.update({
        where: { id: messageId },
        data: {
          content,
          outboundPresentation: (agentTextReplay
            ? freezeAgentText(agentTextReplay, persisted)
            : persisted) as unknown as Prisma.InputJsonValue,
        },
      });
      return true;
    });
  return writePlainContent(ctx.database, messageId, content);
}

async function writePlainContent(
  database: Pick<Prisma.TransactionClient, "conversationMessage">,
  messageId: string,
  content: string,
  conversationId?: string,
): Promise<boolean> {
  try {
    await database.conversationMessage.update({
      where: {
        id: messageId,
        AND: {
          ...(conversationId ? { conversationId } : {}),
          status: MessageStatus.PENDING,
          outboundPresentation: { equals: Prisma.DbNull },
          providerDispatchKey: null,
          providerDispatchAdmittedAt: null,
        },
      },
      data: { content },
    });
    return true;
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "P2025"
    )
      return false;
    throw error;
  }
}

function canonicalStoredReceipt(raw: unknown): string | undefined {
  const parsed = readPersistedConversationPlan(raw);
  const persisted = parsed?.brand ?? parsed?.common;
  const receipt = persisted
    ? asMessageDeliveryReceipt(persisted.receipt)
    : null;
  return receipt ? canonicalJson(receipt) : undefined;
}
