import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { moderationConfig } from "../../conversation-moderation/moderation-policy.js";
import type { ScheduledFollowUpRetryScope } from "../follow-up-eligibility.js";
import type { ScheduledFollowUpRetryFundingService } from "../follow-up-funding.js";
import type { ScheduledFollowUpRetryOpeningService } from "../follow-up-opening.js";
import type { ScheduledFollowUpRetryReconciliationService } from "../follow-up-reconciliation.js";
import { readRecipientRetryWindow } from "../recipient-window.js";
import type { Ports } from "./ports.js";
import { readFollowUpRetryPreflight } from "./preflight.js";
import { dispatchFollowUpRetryTemplate } from "./provider-dispatch.js";
import { readOwner, type Recovery } from "./queries.js";
import {
  prepareFollowUpRetryTemplate,
  revalidateFollowUpRetryTemplate,
} from "./template.js";
import { held, type Db, type Result } from "./types.js";

/** Caller owns the recipient and checkout leases for the entire execution.
 * The final durable dispatch permit remains the only authority to send. */
export async function executeLockedFollowUpRetry(input: {
  db: Db;
  ports: Ports;
  log: StructuredLogger;
  clock: () => Date;
  opening: ScheduledFollowUpRetryOpeningService;
  funding: ScheduledFollowUpRetryFundingService;
  reconciliation: ScheduledFollowUpRetryReconciliationService;
  scope: ScheduledFollowUpRetryScope;
  initial: Recovery;
  recipient: string;
  attemptId: string;
  blockId: string;
  fields: Record<string, unknown>;
  setStage: (stage: string) => void;
}): Promise<Result> {
  const {
    db,
    ports,
    log,
    clock,
    opening,
    funding,
    reconciliation,
    scope,
    initial,
    recipient,
    attemptId,
    blockId,
    fields,
    setStage,
  } = input;
  const { intentId } = scope;
  const recovery = await readOwner(db, initial.id);
  if (
    !recovery?.conversation ||
    recovery.shopId !== scope.shopId ||
    recovery.checkoutToken !== initial.checkoutToken ||
    recovery.shop.platform !== initial.shop.platform ||
    recovery.conversation.id !== scope.conversationId
  )
    return held("owner-changed");
  setStage("reconcile_existing");
  const existing = await db.conversationAllowanceBlock.findUnique({
    where: { id: blockId },
    select: { id: true },
  });
  let preparedAlready = false;
  if (existing) {
    const progress = await reconciliation.reconcile(blockId);
    if (progress.kind !== "ready") return progress;
    preparedAlready =
      progress.reason === "prepared" ||
      progress.reason === "deferred-prepared" ||
      progress.reason === "deferred-unprepared";
  }
  setStage("recipient_coordination");
  const window = await readRecipientRetryWindow(db, {
    intentId,
    recipient,
    now: clock(),
  });
  if (window.kind === "held") {
    log.debug("recovery.delivery_retry.recipient_preflight_held", {
      ...fields,
      reason: window.reason,
      notBeforeAt: window.notBeforeAt,
    });
    return held(window.reason);
  }
  setStage("preflight");
  const first = await readFollowUpRetryPreflight(
    ports,
    clock,
    recovery,
    recipient,
  );
  if (first.kind === "held") return held(first.reason);
  const policy = await ports.policy.resolve(scope.shopId, clock());
  if (!policy.followUpEnabled) return held("follow-up-disabled");
  setStage("template");
  const template = await prepareFollowUpRetryTemplate(
    ports,
    scope,
    policy,
    recovery.conversation.languageTag,
    recipient,
  );
  if (template.kind === "held") return held(template.reason);
  const { registration, prepared } = template;
  const second = await readFollowUpRetryPreflight(
    ports,
    clock,
    recovery,
    recipient,
  );
  if (second.kind === "held" || second.revision !== first.revision)
    return held("preflight-changed");
  setStage("funding");
  if (!preparedAlready) {
    const funded = await funding.claimAndFund(scope);
    if (funded.kind === "held") return held(funded.reason);
    if (funded.attemptId !== attemptId || funded.blockId !== blockId)
      throw new Error("FOLLOW_UP_RETRY_FUNDING_IDENTITY_MISMATCH");
  }
  setStage("prepare_opening");
  const opener = await opening.prepare(scope, prepared.effectiveText);
  if (opener.kind === "held") return held(opener.reason);
  Object.assign(fields, { outboundMessageId: opener.messageId });
  setStage("moderation");
  const subject = {
    kind: "AUTOMATION_MESSAGE" as const,
    messageId: opener.messageId,
  };
  const policyVersion = moderationConfig().policyVersion;
  const decision = await ports.moderation.assessText({
    subject,
    shopId: scope.shopId,
    conversationId: scope.conversationId,
    effectiveText: prepared.effectiveText,
    inputKind: "TEXT",
    policyVersion,
    now: clock(),
  });
  if (decision.kind === "retry") return held("moderation-retry");
  if (decision.kind !== "allow") {
    await opening.refuse(scope, opener.messageId);
    return reconciliation.reconcile(blockId);
  }
  if (
    !(await ports.moderation.requireCurrentAllowance({
      subject,
      effectiveText: prepared.effectiveText,
      policyVersion,
    }))
  )
    return held("moderation-stale");
  setStage("final_preflight");
  const refreshed = await revalidateFollowUpRetryTemplate(
    ports,
    clock,
    scope,
    recovery.conversation.languageTag,
    recipient,
    template,
  );
  if (refreshed.kind === "held") return held(refreshed.reason);
  const final = await readFollowUpRetryPreflight(
    ports,
    clock,
    recovery,
    recipient,
  );
  if (final.kind === "held" || final.revision !== first.revision)
    return held("preflight-changed-before-permit");
  setStage("final_permit");
  const permit = await ports.fence.admitFinalSend({
    ...scope,
    senderType: "AUTOMATION",
    expectedControlRevision: first.revision,
    expectedInboundVersion: 0,
    messageId: opener.messageId,
    recipient,
    now: clock(),
    expectedContent: prepared.effectiveText,
    deliveryKind: "TEMPLATE",
    proactive: {
      verifiedCategory: "MARKETING",
      templateName: prepared.providerInput.templateName,
      languageCode: prepared.providerInput.languageCode,
      consent: final.consent,
      templateRegistration: registration,
      templateParameters: {
        header: prepared.providerInput.textHeader
          ? [prepared.providerInput.textHeader]
          : [],
        body: prepared.providerInput.bodyParameters ?? [],
      },
    },
    followUpRetry: {
      outreachAttemptId: attemptId,
      idempotencyKey: `recovery-outreach:${attemptId}`,
      recoveryCreditSourceKey: opener.sourceKey,
      expectedContent: prepared.effectiveText,
    },
  });
  if (permit.kind !== "admitted") {
    // A concurrent caller or a lost SQL acknowledgement might already
    // own this permit. Do not delete evidence or release its reservation.
    return held(`permit:${permit.reason}`);
  }
  setStage("provider_http");
  const receipt = await dispatchFollowUpRetryTemplate({
    provider: ports.provider,
    opening,
    reconciliation,
    scope,
    permit,
    attemptId,
    blockId,
    providerInput: prepared.providerInput,
  });
  setStage("receipt_persistence");
  if (!receipt.providerMessageId?.trim())
    throw new Error("FOLLOW_UP_RETRY_PROVIDER_RECEIPT_MISSING");
  await opening.record(scope, permit, {
    kind: "accepted",
    providerMessageId: receipt.providerMessageId,
  });
  log.info("recovery.delivery_retry.follow_up_provider_accepted", {
    ...fields,
    providerMessageId: receipt.providerMessageId,
    deliveryConfirmed: false,
  });
  setStage("settlement");
  return reconciliation.reconcile(blockId);
}
