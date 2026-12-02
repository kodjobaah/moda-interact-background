import { createHash } from "node:crypto";
import {
  first,
  type RecoveryContext,
  type SqlTransaction,
} from "../recovery-conversation.sql.js";
import { FollowUpClaimKeyIntegrityError } from "../merchant-send-command.service.js";
import {
  currentHumanWrapperMatches,
  parsePreparedEvidence,
} from "../human-prepared-command.service.js";
import { moderationConfig } from "../../conversation-moderation/moderation-policy.js";
import type {
  DispatchInput,
  FenceLogger,
  LockedHumanCommand,
  SuppressedPermit,
} from "./types.js";

export async function lockHumanCommand(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  now: Date,
  logger: FenceLogger,
) {
  let command: LockedHumanCommand | null = null;
  if (input.senderType === "HUMAN") {
    command = await first(
      tx,
      `
          SELECT "state"::text, "leaseToken", "leaseExpiresAt", "expectedControlRevision",
            "kind"::text, "recipientSnapshot", "textBody", "preparedTextBody",
            "preparedWrapperEvidence", "preparedAt", "templateName", "templateLanguageCode",
            "followUpClaimKey", "recoveryOutreachAttemptId", "providerDispatchKey", "outboundMessageId"
          FROM "whatsapp"."MerchantConversationSendCommand"
          WHERE "id"=$1 AND "conversationId"=$2 AND "shopId"=$3 FOR UPDATE`,
      input.commandId,
      context.id,
      context.shopId,
    );
    const multipartContinuation =
      !!input.multipartPartId &&
      command?.state === "DISPATCH_ADMITTED" &&
      command.outboundMessageId === input.messageId &&
      command.leaseToken === input.leaseToken &&
      !!command.providerDispatchKey;
    if (
      !multipartContinuation &&
      (!command ||
        command.state !== "CLAIMED" ||
        command.leaseToken !== input.leaseToken ||
        !command.leaseExpiresAt ||
        command.leaseExpiresAt <= now ||
        command.providerDispatchKey)
    )
      return { kind: "suppressed", reason: "invalid-lease" } as const;
    if (!command)
      return { kind: "suppressed", reason: "invalid-lease" } as const;
    if (command.expectedControlRevision !== context.revision)
      return {
        kind: "suppressed",
        reason: "stale-control-revision",
      } as const;
    if (command.recipientSnapshot !== input.recipient)
      return {
        kind: "suppressed",
        reason: "recipient-mismatch",
      } as const;
    if (
      command.kind !== "HUMAN_TEXT" &&
      command.kind !== "RECOVERY_FOLLOW_UP_TEMPLATE"
    )
      return {
        kind: "suppressed",
        reason: "unsupported-human-command",
      } as const;
    if (command.kind === "RECOVERY_FOLLOW_UP_TEMPLATE") {
      if (
        typeof command.followUpClaimKey !== "string" ||
        !command.followUpClaimKey.trim()
      ) {
        const integrityError = new FollowUpClaimKeyIntegrityError(
          input.commandId ?? "unknown",
        );
        logger.error("arch055.follow_up_claim_key_integrity_failed", {
          commandId: input.commandId,
          shopId: input.shopId,
          errorType: integrityError.name,
          errorMessage: integrityError.message,
          error: integrityError,
          reasonCode: "persisted_claim_key_missing",
          source: "outbound_send_fence",
        });
        return {
          kind: "suppressed",
          reason: "follow-up-claim-key-integrity-failure",
        } as const;
      }
      if (
        !input.proactive ||
        input.proactive.verifiedCategory !== "MARKETING" ||
        input.proactive.templateName !== command.templateName ||
        input.proactive.languageCode !== command.templateLanguageCode ||
        // BG007 makes the locked BG006 registration recheck mandatory for
        // HUMAN follow-ups, rather than optional metadata.
        !input.proactive.templateRegistration ||
        !input.proactive.templateRegistration.purpose.startsWith("FOLLOW_UP_")
      )
        return {
          kind: "suppressed",
          reason: "marketing-template-unverified",
        } as const;
      const attempt = await first<{
        initiatedBy: string | null;
        initiationKey: string | null;
        outboundMessageId: string | null;
        sentAt: Date | null;
        status: string;
      }>(
        tx,
        `
            SELECT "initiatedBy"::text,"initiationKey","outboundMessageId","sentAt","status"::text
            FROM "commerce"."RecoveryOutreachAttempt"
            WHERE "id"=$1 AND "checkoutRecoveryId"=$2 AND "sequence"=2 FOR UPDATE`,
        command.recoveryOutreachAttemptId,
        context.recoveryId,
      );
      if (
        !attempt ||
        attempt.initiatedBy !== "HUMAN" ||
        attempt.initiationKey !== command.followUpClaimKey ||
        attempt.outboundMessageId ||
        attempt.sentAt ||
        attempt.status !== "PENDING"
      )
        return {
          kind: "suppressed",
          reason: "follow-up-already-used",
        } as const;
    }
  }
  return { kind: "ready", command } as const;
}

export async function checkHumanTextEvidence(
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
  command: LockedHumanCommand | null,
): Promise<SuppressedPermit | null> {
  // BG009: the immutable complete body is the sole moderation/send identity.
  // Read the current wrapper slot and ALLOW record while inside this same
  // permit transaction; a stale/retired wrapper must never reach Meta.
  if (command?.kind === "HUMAN_TEXT") {
    if (
      !parsePreparedEvidence(
        command.preparedTextBody,
        command.preparedWrapperEvidence,
        command.preparedAt,
      ) ||
      !(await currentHumanWrapperMatches(
        tx,
        command.preparedTextBody,
        command.preparedWrapperEvidence,
        command.preparedAt,
        {
          conversationId: context.id,
          commandId: input.commandId!,
          textBody: command.textBody,
          shopId: context.shopId,
        },
      ))
    ) {
      return {
        kind: "suppressed",
        reason: "human_wrapper_stale",
      } as const;
    }
    const hash = createHash("sha256")
      .update(command.preparedTextBody!, "utf8")
      .digest("hex");
    const assessment = await first<{ id: string }>(
      tx,
      `
          SELECT "id" FROM "whatsapp"."ConversationModerationAssessment"
          WHERE "merchantSendCommandId"=$1 AND "subject"='HUMAN_COMMAND'
            AND "inputKind"='TEXT' AND "decision"='ALLOW'
            AND "contentSha256"=$2 AND "policyVersion"=$3
          LIMIT 1`,
      input.commandId,
      hash,
      moderationConfig().policyVersion,
    );
    if (!assessment)
      return {
        kind: "suppressed",
        reason: "moderation_content_stale",
      } as const;
  }
  return null;
}
