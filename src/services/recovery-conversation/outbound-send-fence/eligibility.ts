import {
  first,
  lockRecoveryContext,
  readRecoveryWindowEvidence,
  terminalRecovery,
  type RecoveryContext,
  type SqlTransaction,
} from "../recovery-conversation.sql.js";
import {
  customerWindow,
  followUpDue,
} from "../recovery-follow-up-policy.service.js";
import { hasLocalNoContact } from "../../whatsapp-contact-opt-out/local-no-contact.js";
import { canReplyToResumedCheckout } from "../../recovery-sender-pool/resumed-checkout-reply.js";
import {
  logFinalTemplateDenial,
  type FinalTemplateEligibility,
} from "../../recovery-template-integration/final-template-registration.service.js";
import { failedChecks } from "../../recovery-template-integration/final-check-diagnostics.js";
import type {
  DispatchInput,
  FenceClock,
  LockedHumanCommand,
  SuppressedPermit,
} from "./types.js";

export function checkInputScope(input: DispatchInput): SuppressedPermit | null {
  if (
    (input.deliveryKind === "IMAGE" && !input.deliveryPlan) ||
    (input.deliveryPlan &&
      (input.deliveryKind !==
        (input.deliveryPlan.kind === "TEXT" ? "TEXT" : "IMAGE") ||
        (input.deliveryPlan.kind !== "BRAND_IMAGE" &&
          !(
            input.deliveryPlan.kind === "TEXT" &&
            input.recoveryShopHeader?.schemaVersion === 2
          ) &&
          input.senderType !== "AGENT" &&
          input.senderType !== "HUMAN")))
  )
    return { kind: "suppressed", reason: "invalid-presentation" };
  if (input.senderType === "HUMAN" && (!input.commandId || !input.leaseToken))
    return { kind: "suppressed", reason: "invalid-lease" };
  if (input.senderType !== "HUMAN" && !input.messageId)
    return { kind: "suppressed", reason: "missing-prepared-message" };
  if (
    input.initialOutreach &&
    (input.senderType !== "AUTOMATION" ||
      input.deliveryKind !== "TEMPLATE" ||
      !input.proactive ||
      input.initialOutreach.idempotencyKey !==
        `recovery-outreach:${input.initialOutreach.outreachAttemptId}`)
  )
    return { kind: "suppressed", reason: "invalid-initial-scope" };
  if (
    input.scheduledFollowUp &&
    (input.initialOutreach ||
      input.followUpRetry ||
      input.senderType !== "AUTOMATION" ||
      input.deliveryKind !== "TEMPLATE" ||
      !input.proactive?.templateRegistration?.purpose.startsWith(
        "FOLLOW_UP_",
      ) ||
      !input.expectedContent ||
      !input.scheduledFollowUp.attemptId ||
      !input.scheduledFollowUp.sourceKey ||
      input.recoveryId !== input.scheduledFollowUp.recoveryId ||
      input.multipartPartId ||
      input.deliveryPlan ||
      input.commandId ||
      input.leaseToken ||
      input.productContextUpdate)
  )
    return { kind: "suppressed", reason: "invalid-scheduled-follow-up-scope" };
  if (
    input.followUpRetry &&
    (input.initialOutreach ||
      input.senderType !== "AUTOMATION" ||
      input.deliveryKind !== "TEMPLATE" ||
      !input.proactive?.templateRegistration?.purpose.startsWith(
        "FOLLOW_UP_",
      ) ||
      input.expectedContent !== input.followUpRetry.expectedContent ||
      input.multipartPartId ||
      input.deliveryPlan ||
      input.commandId ||
      input.leaseToken ||
      input.productContextUpdate ||
      input.followUpRetry.idempotencyKey !==
        `recovery-outreach:${input.followUpRetry.outreachAttemptId}`)
  )
    return { kind: "suppressed", reason: "invalid-follow-up-retry-scope" };
  if (
    input.productContextUpdate &&
    (input.senderType !== "AGENT" ||
      !["TEXT", "IMAGE"].includes(input.deliveryKind ?? "") ||
      input.expectedInboundVersion === undefined ||
      !input.expectedContent)
  )
    return { kind: "suppressed", reason: "product-context-invalid-scope" };
  return null;
}

export async function lockEligibleRecoveryContext(
  tx: SqlTransaction,
  input: DispatchInput,
  readClock: FenceClock,
) {
  // Linearization point: the commit of this short transaction. Shop row
  // serializes initial restriction INSERT (restriction row may be absent).
  const context = await lockRecoveryContext(tx, input.conversationId);
  if (!context)
    return {
      kind: "suppressed",
      reason: "not-recovery-linked",
    } as const;
  // Sample after waiting for the Shop/Conversation lock, not when a queued
  // worker began preflight. An expired window cannot pass a delayed permit.
  const now = readClock();
  if (!Number.isFinite(now.getTime()))
    return { kind: "suppressed", reason: "invalid-clock" } as const;
  if (
    context.shopId !== input.shopId ||
    context.recoveryId !== input.recoveryId
  )
    return { kind: "suppressed", reason: "shop-mismatch" } as const;
  const resumedCheckoutReply =
    context.recoveryStatus === "CANCELLED" &&
    input.senderType === "AGENT" &&
    input.expectedInboundVersion !== undefined &&
    (!!input.turnLease ||
      (!!input.multipartPartId &&
        !!input.expectedSender &&
        !!input.expectedContent)) &&
    input.deliveryKind !== "TEMPLATE" &&
    !input.proactive &&
    !input.initialOutreach &&
    !input.scheduledFollowUp &&
    !input.followUpRetry &&
    (await canReplyToResumedCheckout(tx, context.recoveryId, now));
  if (terminalRecovery(context.recoveryStatus) && !resumedCheckoutReply)
    return { kind: "suppressed", reason: "terminal-recovery" } as const;
  if (context.revision !== input.expectedControlRevision)
    return {
      kind: "suppressed",
      reason: "stale-control-revision",
    } as const;
  if (context.mode !== (input.senderType === "HUMAN" ? "HUMAN" : "AI"))
    return {
      kind: "suppressed",
      reason:
        input.senderType === "HUMAN" ? "human-inactive" : "human-controlled",
    } as const;
  const shop = await first<{ status: string; platform: string }>(
    tx,
    `SELECT "status"::text,"platform"::text FROM "commerce"."Shop" WHERE "id"=$1`,
    context.shopId,
  );
  if (shop?.status !== "ACTIVE")
    return { kind: "suppressed", reason: "shop-inactive" } as const;
  const restriction = await first<{ status: string; revision: number }>(
    tx,
    `
        SELECT "status"::text,"revision" FROM "commerce"."ShopHumanMessagingRestriction"
        WHERE "shopId"=$1`,
    context.shopId,
  );
  if (input.senderType === "HUMAN" && restriction?.status === "SUSPENDED")
    return {
      kind: "suppressed",
      reason: "human_messaging_suspended",
    } as const;
  // STOP/merchant blocks apply to all outbound actors, even during the
  // customer-service window. Shop locking serialises this negative check
  // with committed STOP updates; no external I/O in the transaction.
  if (
    await hasLocalNoContact(tx, {
      shopId: context.shopId,
      recipient: input.recipient,
    })
  )
    return { kind: "suppressed", reason: "local-no-contact" } as const;
  const recipient = await first<{ suppressUntil: Date | null }>(
    tx,
    `
        SELECT "suppressUntil" FROM "whatsapp"."WhatsAppRecipientReachability"
        WHERE "shopId"=$1 AND "recipient"=$2`,
    context.shopId,
    input.recipient,
  );
  if (recipient?.suppressUntil && recipient.suppressUntil > now)
    return {
      kind: "suppressed",
      reason: "recipient-suppressed",
    } as const;
  return {
    kind: "ready",
    context,
    now,
    shop,
    restriction,
    resumedCheckoutReply,
  } as const;
}

export async function checkMarketingTemplate(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  now: Date,
  checkTemplate: FinalTemplateEligibility,
  command?: LockedHumanCommand | null,
): Promise<SuppressedPermit | null> {
  // AUTOMATION recovery outreach must carry provider-verified Marketing
  // metadata; HUMAN_TEXT and customer-initiated AGENT replies are service
  // messages and need only the common STOP/control checks above.
  if (input.senderType === "AUTOMATION" && !input.proactive)
    return {
      kind: "suppressed",
      reason: "marketing-template-unverified",
    } as const;
  if (
    input.proactive &&
    (input.proactive.verifiedCategory !== "MARKETING" ||
      !input.proactive.templateName ||
      !input.proactive.languageCode)
  )
    return {
      kind: "suppressed",
      reason: "marketing-template-unverified",
    } as const;
  if (input.proactive?.templateRegistration) {
    const reg = input.proactive.templateRegistration;
    const identityFailures = failedChecks({
      dispatchShopMismatch: reg.shopId !== context.shopId,
      dispatchTemplateNameMismatch:
        reg.providerTemplateName !== input.proactive.templateName,
      dispatchTemplateLanguageMismatch:
        reg.providerLanguageCode !== input.proactive.languageCode,
    });
    if (identityFailures.length) {
      return {
        kind: "suppressed",
        reason: logFinalTemplateDenial(
          "TEMPLATE_REGISTRATION_UNAVAILABLE",
          identityFailures,
          reg,
          { recoveryId: context.recoveryId, conversationId: context.id },
        ),
      } as const;
    }
    const templateDenial = await checkTemplate(
      tx,
      reg,
      now,
      ...(reg.commonLayout || reg.purpose.startsWith("FOLLOW_UP_")
        ? [
            {
              conversationId: context.id,
              recoveryId: context.recoveryId,
              ...(reg.outreachComposite
                ? {
                    recipient: input.recipient,
                    actor: input.senderType,
                    ...((input.initialOutreach?.outreachAttemptId ??
                    input.scheduledFollowUp?.attemptId ??
                    command?.recoveryOutreachAttemptId)
                      ? {
                          attemptId: (input.initialOutreach
                            ?.outreachAttemptId ??
                            input.scheduledFollowUp?.attemptId ??
                            command?.recoveryOutreachAttemptId)!,
                        }
                      : {}),
                  }
                : {}),
              ...(input.proactive.templateParameters
                ? { parameters: input.proactive.templateParameters }
                : {}),
            },
          ]
        : []),
    );
    if (templateDenial)
      return { kind: "suppressed", reason: templateDenial } as const;
  }
  return null;
}

export async function checkDispatchWindow(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  command: LockedHumanCommand | null,
  readClock: FenceClock,
) {
  // This is the last reversible policy decision before the irreversible
  // provider permit. Sample time after all potentially blocking row locks
  // and eligibility work; the queue's earlier input.now is only a hint.
  const permitNow = readClock();
  if (!Number.isFinite(permitNow.getTime()))
    return { kind: "suppressed", reason: "invalid-clock" } as const;
  if (
    command?.state === "CLAIMED" &&
    command.leaseExpiresAt &&
    command.leaseExpiresAt <= permitNow
  )
    return { kind: "suppressed", reason: "invalid-lease" } as const;
  const freeText =
    input.senderType === "AGENT" ||
    (input.senderType === "AUTOMATION" && input.deliveryKind !== "TEMPLATE") ||
    command?.kind === "HUMAN_TEXT";
  if (freeText || command?.kind === "RECOVERY_FOLLOW_UP_TEMPLATE") {
    const evidence = await readRecoveryWindowEvidence(tx, {
      recoveryId: context.recoveryId,
      conversationId: context.id,
      now: permitNow,
    });
    if (!evidence?.initialSentAt || evidence.initialSentAt > permitNow)
      return {
        kind: "suppressed",
        reason: "no-initial-outreach",
      } as const;
    const open = customerWindow(evidence.verifiedInboundAt, permitNow).open;
    if (freeText && !open)
      return {
        kind: "suppressed",
        reason: "customer-window-closed",
      } as const;
    if (command?.kind === "RECOVERY_FOLLOW_UP_TEMPLATE") {
      if (open)
        return {
          kind: "suppressed",
          reason: "customer-window-open",
        } as const;
      if (!followUpDue(evidence, permitNow))
        return {
          kind: "suppressed",
          reason: "follow-up-not-due",
        } as const;
      if (evidence.recipient !== input.recipient)
        return {
          kind: "suppressed",
          reason: "recipient-mismatch",
        } as const;
    }
  }
  return { kind: "ready", permitNow } as const;
}
