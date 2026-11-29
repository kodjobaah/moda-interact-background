import {
  releasePreparedInitialFunding,
  releaseUnusedDeferredFunding,
} from "../recovery-billing/deferred-initial-funding.js";
import { findExactRecoveryReservationSource } from "../recovery-delivery-compensation/lineage.js";
import { requireLineage } from "../recovery-delivery-compensation/types.js";
import { isProvisionalInitialUsage } from "../../domain/terminal-initial-funding.js";
import { lockRecipientRetryWindow } from "../recovery-delivery-retry/recipient-window.js";
import { isFollowUpRetryBlock } from "../../domain/recovery-follow-up-retry-allowance.js";
import {
  checkScheduledFollowUpRetryPermit,
  type FollowUpRetryPermitCheck,
} from "../recovery-delivery-retry/follow-up-permit.js";
import { isInitialRetryId } from "../../domain/recovery-outreach-identity.js";
import { checkInitialRetryPermit } from "../recovery-delivery-retry/initial-permit.js";
import {
  checkDispatchSender,
  readDispatchSenderSnapshot,
} from "../recovery-sender-pool/dispatch-sender.js";
import type { WhatsAppSenderIdentity } from "../../integration/whatsapp/types.js";
import { cancelReopenedContinuation } from "../recovery-allowance/storage.js";
import type { Prisma } from "@prisma/client";
import { readFrozenCommonText } from "../conversation-delivery-plan.js";
import { admitMultipartPart } from "../recovery-multipart/fence.js";
import {
  readFrozenBrandMedia,
  asMessageDeliveryReceipt,
} from "../conversation-delivery-plan.js";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import { currentBrandPlanMatches } from "../conversation-brand-media.js";
import { currentRecoveryShopHeaderMatches } from "./recovery-shop-header-verification.js";
import {
  sameConversationPlan,
  validConversationPlan,
  matchesConversationReceipt,
  type ConversationDeliveryReceipt,
} from "../conversation-delivery-plan.js";
import type { ConversationMediaDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import {
  commitAdmittedProductContext,
  ProductContextAdmissionError,
} from "../../commerce/product-context-repository.js";
import type { CommerceConversationProductContext } from "@modainteract/moda-interact-shared/commerce";
import { initialOutreachDiagnostic } from "../outbound-whatsapp-admission/outbound-provider-failure.service.js";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { createHash, randomUUID } from "node:crypto";
import { FollowUpClaimKeyIntegrityError } from "./merchant-send-command.service.js";
import {
  first,
  rows,
  lockRecoveryContext,
  readRecoveryWindowEvidence,
  recoveryDatabase,
  terminalRecovery,
  type RecoveryContext,
  type RecoveryDatabase,
  type SqlTransaction,
} from "./recovery-conversation.sql.js";
import {
  customerWindow,
  followUpDue,
} from "./recovery-follow-up-policy.service.js";
import { hasLocalNoContact } from "../whatsapp-contact-opt-out/local-no-contact.js";
import type { StoredRecoveryConsentSnapshot } from "./recovery-stored-consent.service.js";
import {
  checkFinalTemplateRegistration,
  type FinalTemplateEligibility,
  type FinalTemplateIdentity,
} from "../recovery-template-integration/final-template-registration.service.js";
import {
  currentHumanWrapperMatches,
  parsePreparedEvidence,
} from "./human-prepared-command.service.js";
import { moderationConfig } from "../conversation-moderation/moderation-policy.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";

const logger = createLogger({
  serviceName: "moda-background-runtime",
  environment: resolveDeploymentEnvironmentName(),
});

export type DispatchActor = "HUMAN" | "AGENT" | "AUTOMATION";
export type DispatchPermit =
  | {
      kind: "admitted";
      messageId: string;
      dispatchKey: string;
      admittedAt: Date;
      sender: WhatsAppSenderIdentity;
      messageContent?: string;
      deliveryPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").RecoveryCompositeMultipartDeliveryPlanV2["parts"][number]["plan"];
    }
  | { kind: "suppressed"; reason: string };
export type RecoveryMarketingPermit = {
  consent: StoredRecoveryConsentSnapshot | null;
  verifiedCategory: "MARKETING";
  templateName: string;
  languageCode: string;
  templateRegistration?: FinalTemplateIdentity;
  templateParameters?: { header: readonly string[]; body: readonly string[] };
};
export type DispatchInput = {
  /** Server-only persisted child identity; never a model payload. */
  expectedSender?: WhatsAppSenderIdentity;
  multipartPartId?: string;
  multipartConsent?: StoredRecoveryConsentSnapshot | null;
  recoveryShopHeader?: import("../recovery-multipart/common-layout.js").RecoveryLayoutReceipt;
  senderType: DispatchActor;
  conversationId: string;
  shopId: string;
  recoveryId: string;
  expectedControlRevision: number;
  expectedInboundVersion?: number;
  productContextUpdate?: CommerceConversationProductContext;
  expectedContent?: string;
  commandId?: string;
  leaseToken?: string;
  messageId?: string;
  recipient: string;
  now: Date;
  /** Provider-verified BEFORE this SQL transaction, never fetched inside it. */
  proactive?: RecoveryMarketingPermit;
  /** Explicitly distinguish approved Meta templates from automated free text. */
  deliveryKind?: "TEXT" | "IMAGE" | "TEMPLATE";
  deliveryPlan?: ConversationMediaDeliveryPlan;
  presentationReceipt?: ConversationDeliveryReceipt;
  /** Server-only scope for a funded physical follow-up retry. Legacy
   * automated and merchant follow-ups continue to use their sequence-two path. */
  followUpRetry?: {
    outreachAttemptId: string;
    idempotencyKey: string;
    recoveryCreditSourceKey: string;
    expectedContent: string;
  };
  initialOutreach?: {
    outreachAttemptId: string;
    idempotencyKey: string;
    recoveryCreditSourceKey: string;
    expectedContent: string;
  };
};

/** BG002 injects synchronous, database-only checks for shop entitlement, recovery
 * capacity and billing admission. It MUST NOT perform HTTP/Redis/provider I/O.
 * Without the checker this service fails closed; preflight alone is insufficient.
 */
export type DurableEligibility = (
  tx: SqlTransaction,
  input: DispatchInput,
  context: RecoveryContext,
) => Promise<null | string>;

export class OutboundSendFenceService {
  constructor(
    private readonly database: RecoveryDatabase = recoveryDatabase,
    private readonly durableEligibility?: DurableEligibility,
    private readonly clock: () => Date = () => new Date(),
    private readonly checkTemplate: FinalTemplateEligibility = checkFinalTemplateRegistration,
  ) {}

  async admitProviderDispatch(input: DispatchInput): Promise<DispatchPermit> {
    return this.admitFinalSend(input);
  }

  async admitFinalSend(input: DispatchInput): Promise<DispatchPermit> {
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
    const durableEligibility = this.durableEligibility;
    if (!durableEligibility)
      return { kind: "suppressed", reason: "durable-eligibility-unavailable" };
    const senderSnapshot = await readDispatchSenderSnapshot();
    try {
      return await this.database.$transaction(
        async (tx) => {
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
          const now = this.clock();
          if (!Number.isFinite(now.getTime()))
            return { kind: "suppressed", reason: "invalid-clock" } as const;
          if (
            context.shopId !== input.shopId ||
            context.recoveryId !== input.recoveryId
          )
            return { kind: "suppressed", reason: "shop-mismatch" } as const;
          if (terminalRecovery(context.recoveryStatus))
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
                input.senderType === "HUMAN"
                  ? "human-inactive"
                  : "human-controlled",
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
          if (
            input.senderType === "HUMAN" &&
            restriction?.status === "SUSPENDED"
          )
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
          let command: {
            state: string;
            leaseToken: string | null;
            leaseExpiresAt: Date | null;
            expectedControlRevision: number;
            kind: string;
            recipientSnapshot: string;
            textBody: string | null;
            preparedTextBody: string | null;
            preparedWrapperEvidence: unknown;
            preparedAt: Date | null;
            templateName: string | null;
            templateLanguageCode: string | null;
            followUpClaimKey: string | null;
            recoveryOutreachAttemptId: string | null;
            providerDispatchKey: string | null;
            outboundMessageId: string | null;
          } | null = null;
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
                !input.proactive.templateRegistration.purpose.startsWith(
                  "FOLLOW_UP_",
                )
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
            if (
              reg.shopId !== context.shopId ||
              reg.providerTemplateName !== input.proactive.templateName ||
              reg.providerLanguageCode !== input.proactive.languageCode
            ) {
              return {
                kind: "suppressed",
                reason: "TEMPLATE_REGISTRATION_UNAVAILABLE",
              } as const;
            }
            const templateDenial = await this.checkTemplate(
              tx,
              reg,
              now,
              ...(reg.commonLayout
                ? [
                    {
                      conversationId: context.id,
                      recoveryId: context.recoveryId,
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
          const furtherDenial = await durableEligibility(tx, input, context);
          if (furtherDenial)
            return { kind: "suppressed", reason: furtherDenial } as const;

          const initial = input.initialOutreach;
          const followUpRetry = input.followUpRetry;
          let followUpPermit:
            Extract<FollowUpRetryPermitCheck, { kind: "ready" }> | undefined;
          const retry =
            !!initial && isInitialRetryId(initial.outreachAttemptId);
          let retrySender: WhatsAppSenderIdentity | undefined;
          if (initial) {
            if (shop.platform !== "SHOPIFY")
              return {
                kind: "suppressed",
                reason: "invalid-initial-platform",
              } as const;
            const attempt = await first<{ id: string }>(
              tx,
              `
          SELECT "id" FROM "commerce"."RecoveryOutreachAttempt"
          WHERE "id"=$1 AND "checkoutRecoveryId"=$2 AND ${retry ? `"sequence">=3` : `"sequence"=1`}
            AND "trigger"='INITIAL' AND "recipient"=$3 AND "status" IN ('PENDING','CAPACITY_BLOCKED')
            AND "sentAt" IS NULL AND "outboundMessageId" IS NULL AND "followUpDueAt" IS NULL
          FOR UPDATE`,
              initial.outreachAttemptId,
              input.recoveryId,
              input.recipient,
            );
            if (
              !attempt ||
              (context.recoveryStatus !== "DETECTED" &&
                !(retry && context.recoveryStatus === "MESSAGE_SENT"))
            )
              return {
                kind: "suppressed",
                reason: "initial-attempt-unavailable",
              } as const;
            const message = await first<{ id: string }>(
              tx,
              `
          SELECT "id" FROM "whatsapp"."ConversationMessage"
          WHERE "id"=$1 AND "conversationId"=$2 AND "direction"='OUTBOUND' AND "senderType"='AUTOMATION'
            AND "status"='PENDING' AND "content"=$3 AND "providerDispatchKey" IS NULL
            AND "providerDispatchAdmittedAt" IS NULL AND "providerDispatchControlRevision" IS NULL
            AND "providerMessageId" IS NULL AND "sentAt" IS NULL AND "deliveredAt" IS NULL
            AND "readAt" IS NULL AND "failedAt" IS NULL
            AND NOT EXISTS (SELECT 1 FROM "whatsapp"."MerchantConversationSendCommand" cmd WHERE cmd."outboundMessageId"=$1)
            AND NOT EXISTS (SELECT 1 FROM "commerce"."RecoveryOutreachAttempt" other WHERE other."outboundMessageId"=$1)
          FOR UPDATE`,
              input.messageId!,
              context.id,
              initial.expectedContent,
            );
            if (!message)
              return {
                kind: "suppressed",
                reason: "already-admitted-or-sent",
              } as const;
            const usage = await first<{ id: string }>(
              tx,
              `
          SELECT "id" FROM "billing"."UsageEvent"
          WHERE "idempotencyKey"=$1 AND "shopId"=$2 AND "sourceId"=$3 AND "quantity"=1
            AND "sourceType"='OUTBOUND_AUTOMATED_MESSAGE' AND "metric"='OUTBOUND_AUTOMATED_MESSAGE'`,
              initial.idempotencyKey,
              input.shopId,
              message.id,
            );
            if (!usage)
              return {
                kind: "suppressed",
                reason: "initial-credit-unavailable",
              } as const;
            if (
              !(await hasExactInitialCredit(tx, {
                shopId: input.shopId,
                idempotencyKey: initial.idempotencyKey,
                sourceKey: initial.recoveryCreditSourceKey,
                allowPaid: true,
                clock: this.clock,
              }))
            ) {
              const deferred = await hasDeferredOrExpiredInitialCredit(tx, {
                shopId: input.shopId,
                idempotencyKey: initial.idempotencyKey,
                sourceKey: initial.recoveryCreditSourceKey,
                now: this.clock(),
              });
              return {
                kind: "suppressed",
                reason: deferred
                  ? "initial-funding-deferred"
                  : "initial-credit-unavailable",
              } as const;
            }
            if (retry) {
              const gate = await checkInitialRetryPermit(
                tx as Prisma.TransactionClient,
                {
                  shopId: input.shopId,
                  recoveryId: input.recoveryId,
                  conversationId: context.id,
                  attemptId: initial.outreachAttemptId,
                  recipient: input.recipient,
                  now: this.clock(),
                },
              );
              if (gate.kind === "held")
                return { kind: "suppressed", reason: gate.reason } as const;
              retrySender = gate.sender;
              // Stable per physical retry, not per message. A lost UsageEvent must
              // not allow a second provider permit on a different message.
              const key = `recovery-retry-${createHash("sha256").update(initial.outreachAttemptId).digest("hex")}`;
              if (
                await first(
                  tx,
                  `SELECT id FROM whatsapp."ConversationMessage" WHERE "providerDispatchKey"=$1`,
                  key,
                )
              )
                return {
                  kind: "suppressed",
                  reason: "already-admitted-or-sent",
                } as const;
            }
          }

          // This is the last reversible policy decision before the irreversible
          // provider permit. Sample time after all potentially blocking row locks
          // and eligibility work; the queue's earlier input.now is only a hint.
          const permitNow = this.clock();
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
            (input.senderType === "AUTOMATION" &&
              input.deliveryKind !== "TEMPLATE") ||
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
            const open = customerWindow(
              evidence.verifiedInboundAt,
              permitNow,
            ).open;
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

          if (
            input.expectedInboundVersion !== undefined &&
            context.inboundVersion !== input.expectedInboundVersion
          )
            return {
              kind: "suppressed",
              reason: "stale-inbound-version",
            } as const;

          if (followUpRetry) {
            const gate = await checkScheduledFollowUpRetryPermit(
              tx as Prisma.TransactionClient,
              context,
              {
                shopId: context.shopId,
                recoveryId: context.recoveryId,
                conversationId: context.id,
                attemptId: followUpRetry.outreachAttemptId,
                messageId: input.messageId!,
                recipient: input.recipient,
                expectedContent: followUpRetry.expectedContent,
                sourceKey: followUpRetry.recoveryCreditSourceKey,
                now: this.clock(),
              },
            );
            if (gate.kind === "held")
              return { kind: "suppressed", reason: gate.reason } as const;
            if (
              !(await hasExactInitialCredit(tx, {
                shopId: context.shopId,
                idempotencyKey: followUpRetry.idempotencyKey,
                sourceKey: followUpRetry.recoveryCreditSourceKey,
                allowPaid: true,
                clock: this.clock,
              }))
            )
              return {
                kind: "suppressed",
                reason: "allowance-opening-unavailable",
              } as const;
            const assessment = await first<{ id: string }>(
              tx,
              `
          SELECT "id" FROM "whatsapp"."ConversationModerationAssessment"
          WHERE "conversationMessageId"=$1 AND "conversationId"=$2 AND "shopId"=$3
            AND "subject"='AUTOMATION_MESSAGE' AND "inputKind"='TEXT' AND "decision"='ALLOW'
            AND "contentSha256"=$4 AND "policyVersion"=$5 LIMIT 1`,
              input.messageId,
              context.id,
              context.shopId,
              createHash("sha256")
                .update(followUpRetry.expectedContent, "utf8")
                .digest("hex"),
              moderationConfig().policyVersion,
            );
            if (!assessment)
              return {
                kind: "suppressed",
                reason: "moderation_content_stale",
              } as const;
            followUpPermit = gate;
            retrySender = gate.sender;
          }
          const sender = await checkDispatchSender(tx, {
            snapshot: senderSnapshot,
            conversationId: context.id,
            recipient: input.recipient,
            recovery: true,
            expectedSender: retrySender ?? input.expectedSender,
          });
          if (
            !sender ||
            (retrySender &&
              input.expectedSender &&
              (input.expectedSender.providerAccountId !==
                sender.providerAccountId ||
                input.expectedSender.providerPhoneNumberId !==
                  sender.providerPhoneNumberId)) ||
            (input.proactive?.templateRegistration &&
              input.proactive.templateRegistration.senderWabaId !==
                sender.providerAccountId)
          )
            return {
              kind: "suppressed",
              reason: "sender-assignment-unavailable",
            } as const;
          // Every newly admitted recovery action is pinned to its immutable funded
          // block. Historical initial messages are deliberately not rewritten.
          let followUpBlockId: string | null = null;
          if (!initial && !followUpPermit) {
            const block =
              command?.kind === "RECOVERY_FOLLOW_UP_TEMPLATE"
                ? await first<{
                    id: string;
                    state: string;
                    fundingKind: string;
                    sourceKey: string;
                    creditReservationId: string;
                    logicalSource: string;
                    reservationStatus: string;
                    compensated: string | null;
                  }>(
                    tx,
                    `
            SELECT b."id",b."state"::text,b."fundingKind"::text,r."sourceKey",r."status"::text AS "reservationStatus",r."compensationUsageEventId" AS "compensated",b."creditReservationId", $3::text AS "logicalSource"
            FROM "billing"."ConversationAllowanceBlock" b JOIN "billing"."UsageReservation" r ON r."id"=b."creditReservationId"
            WHERE b."conversationId"=$1 AND b."shopId"=$2 AND b."state"='PENDING' AND b."fundingKind"='FOLLOW_UP'`,
                    context.id,
                    context.shopId,
                    `recovery-outreach:${command.recoveryOutreachAttemptId}`,
                  )
                : input.senderType === "HUMAN"
                  ? null
                  : await first<{
                      id: string;
                      state: string;
                      fundingKind: string;
                      sourceKey: string;
                      creditReservationId: string;
                      logicalSource: string;
                      reservationStatus: string;
                      compensated: string | null;
                    }>(
                      tx,
                      `
            SELECT b."id",b."state"::text,b."fundingKind"::text,r."sourceKey",r."status"::text AS "reservationStatus",r."compensationUsageEventId" AS "compensated",b."creditReservationId",
              CASE WHEN b."fundingKind"='CONTINUATION' THEN 'recovery-continuation:'||b."id" WHEN b."fundingKind"='FOLLOW_UP' THEN 'recovery-outreach:'||(SELECT a."id" FROM "commerce"."RecoveryOutreachAttempt" a WHERE a."checkoutRecoveryId"=$4 AND a."sequence"=2) ELSE NULL END AS "logicalSource"
            FROM "whatsapp"."ConversationMessage" m JOIN "billing"."ConversationAllowanceBlock" b ON b."id"=m."allowanceBlockId"
            JOIN "billing"."UsageReservation" r ON r."id"=b."creditReservationId"
            WHERE m."id"=$1 AND b."conversationId"=$2 AND b."shopId"=$3`,
                      input.messageId,
                      context.id,
                      context.shopId,
                      context.recoveryId,
                    );
            if (
              input.senderType !== "HUMAN" ||
              command?.kind === "RECOVERY_FOLLOW_UP_TEMPLATE"
            ) {
              if (
                !block ||
                block.compensated ||
                !["PENDING", "ACTIVE", "EXHAUSTED"].includes(block.state) ||
                (block.state !== "PENDING" &&
                  block.reservationStatus !== "COMMITTED")
              )
                return {
                  kind: "suppressed",
                  reason: "allowance-funding-unavailable",
                } as const;
              if (block.state === "PENDING") {
                if (isFollowUpRetryBlock(block.id))
                  return {
                    kind: "suppressed",
                    reason: "follow-up-retry-owner-required",
                  } as const;
                if (
                  input.messageId &&
                  (await cancelReopenedContinuation(
                    tx as Prisma.TransactionClient,
                    block.id,
                    input.messageId,
                  ))
                )
                  return {
                    kind: "suppressed",
                    reason: "allowance-capacity-reopened",
                  } as const;
                const other = await first<{ id: string }>(
                  tx,
                  `SELECT "id" FROM "whatsapp"."ConversationMessage"
              WHERE "allowanceBlockId"=$1 AND "id"<>$2 LIMIT 1`,
                  block.id,
                  input.messageId ?? "",
                );
                if (
                  other ||
                  !block.logicalSource ||
                  !(await hasExactInitialCredit(tx, {
                    shopId: context.shopId,
                    idempotencyKey: block.logicalSource,
                    sourceKey: block.sourceKey,
                    allowPaid: true,
                    clock: this.clock,
                  }))
                )
                  return {
                    kind: "suppressed",
                    reason: "allowance-opening-unavailable",
                  } as const;
              }
              followUpBlockId =
                command?.kind === "RECOVERY_FOLLOW_UP_TEMPLATE"
                  ? block.id
                  : null;
            }
          }

          if (input.multipartPartId) {
            if (
              !input.messageId ||
              input.initialOutreach ||
              input.proactive ||
              input.deliveryKind === "TEMPLATE" ||
              input.senderType === "AUTOMATION"
            )
              return {
                kind: "suppressed",
                reason: "multipart-invalid-scope",
              } as const;
            return admitMultipartPart(tx, input, context, permitNow, sender);
          }
          if (input.deliveryPlan?.kind === "BRAND_IMAGE") {
            const storedMedia =
              input.senderType === "HUMAN"
                ? parsePreparedEvidence(
                    command!.preparedTextBody,
                    command!.preparedWrapperEvidence,
                    command!.preparedAt,
                  )?.mediaPreparation
                : readFrozenBrandMedia(
                    (
                      await first<{ outboundPresentation: unknown }>(
                        tx,
                        `SELECT "outboundPresentation" FROM "whatsapp"."ConversationMessage" WHERE "id"=$1 AND "conversationId"=$2 FOR UPDATE`,
                        input.messageId,
                        context.id,
                      )
                    )?.outboundPresentation,
                  );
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
              ))
            )
              return {
                kind: "suppressed",
                reason: "brand-media-stale",
              } as const;
          }
          const dispatchKey =
            input.senderType === "HUMAN"
              ? `arch040-human-${createHash("sha256").update(input.commandId!).digest("hex")}`
              : followUpPermit
                ? followUpPermit.dispatchKey
                : retry
                  ? `recovery-retry-${createHash("sha256").update(initial!.outreachAttemptId).digest("hex")}`
                  : `arch040-auto-${createHash("sha256").update(input.messageId!).digest("hex")}`;
          const messageId =
            input.senderType === "HUMAN" ? randomUUID() : input.messageId!;
          if (input.senderType === "HUMAN") {
            // Exactly one canonical HUMAN message, at the durable admission point.
            // Provider HTTP MUST occur after commit and never inside this callback.
            const content =
              command!.kind === "HUMAN_TEXT"
                ? command!.preparedTextBody!
                : `[Recovery template: ${command!.templateName ?? "unknown"}]`;
            const evidence =
              command!.kind === "HUMAN_TEXT"
                ? parsePreparedEvidence(
                    command!.preparedTextBody,
                    command!.preparedWrapperEvidence,
                    command!.preparedAt,
                  )
                : null;
            if (
              evidence?.mediaPreparation &&
              (evidence.mediaPreparation.receipt.sourceKind !==
                "HUMAN_COMMAND" ||
                evidence.mediaPreparation.receipt.sourceId !==
                  input.commandId ||
                evidence.mediaPreparation.receipt.shopId !== context.shopId ||
                evidence.mediaPreparation.receipt.conversationId !==
                  context.id ||
                evidence.mediaPreparation.receipt.controlRevision !==
                  context.revision)
            )
              return {
                kind: "suppressed",
                reason: "invalid-presentation",
              } as const;
            if (
              canonicalJson(evidence?.mediaPreparation?.plan ?? null) !==
                canonicalJson(input.deliveryPlan ?? null) ||
              (input.expectedContent !== undefined &&
                input.expectedContent !== content)
            )
              return {
                kind: "suppressed",
                reason: "invalid-presentation",
              } as const;
            const admittedMessage = await rows<{
              content: string;
              outboundPresentation: unknown;
            }>(
              tx,
              `
          INSERT INTO "whatsapp"."ConversationMessage"
            ("id","conversationId","direction","senderType","status","content",
              "providerDispatchKey","providerDispatchAdmittedAt","providerDispatchControlRevision","outboundPresentation","dispatchProviderAccountId","dispatchProviderPhoneNumberId","allowanceBlockId")
          VALUES ($1,$2,'OUTBOUND','HUMAN','PENDING',$3,$4,statement_timestamp(),$5,$6::jsonb,$7,$8,$9)
          RETURNING "content","outboundPresentation"`,
              messageId,
              context.id,
              content,
              dispatchKey,
              context.revision,
              JSON.stringify(evidence?.mediaPreparation ?? null),
              sender.providerAccountId,
              sender.providerPhoneNumberId,
              followUpBlockId,
            );
            if (
              admittedMessage.length !== 1 ||
              admittedMessage[0]?.content !== content ||
              canonicalJson(
                admittedMessage[0]?.outboundPresentation ?? null,
              ) !== canonicalJson(evidence?.mediaPreparation ?? null)
            ) {
              throw new Error("ARCH047 admitted content mismatch");
            }
            if (followUpBlockId) {
              await rows(
                tx,
                `INSERT INTO "billing"."UsageEvent"
            ("id","shopId","metric","quantity","sourceType","sourceId","idempotencyKey","occurredAt","createdAt")
            VALUES ($1,$2,'OUTBOUND_AUTOMATED_MESSAGE',1,'OUTBOUND_AUTOMATED_MESSAGE',$3,$4,$5,$5)`,
                randomUUID(),
                context.shopId,
                messageId,
                `recovery-outreach:${command!.recoveryOutreachAttemptId}`,
                permitNow,
              );
            }
            const cmd = await rows<{ providerDispatchAdmittedAt: Date }>(
              tx,
              `
          UPDATE "whatsapp"."MerchantConversationSendCommand"
          SET "state"='DISPATCH_ADMITTED',"outboundMessageId"=$3,
            "providerDispatchKey"=$4,"providerDispatchAdmittedAt"=statement_timestamp(),
            "providerDispatchControlRevision"=$5,
            "providerDispatchRestrictionRevision"=$6,"updatedAt"=statement_timestamp()
          WHERE "id"=$1 AND "leaseToken"=$2 AND "state"='CLAIMED'
          RETURNING "providerDispatchAdmittedAt"`,
              input.commandId,
              input.leaseToken,
              messageId,
              dispatchKey,
              context.revision,
              restriction?.revision ?? 0,
            );
            if (!cmd.length)
              throw new Error("ARCH040 provider permit lost its lease");
            if (command!.recoveryOutreachAttemptId) {
              await rows(
                tx,
                `
            UPDATE "commerce"."RecoveryOutreachAttempt"
            SET "outboundMessageId"=$2,"updatedAt"=statement_timestamp()
            WHERE "id"=$1 AND "outboundMessageId" IS NULL`,
                command!.recoveryOutreachAttemptId,
                messageId,
              );
            }
            return {
              kind: "admitted",
              messageId,
              dispatchKey,
              sender,
              admittedAt: cmd[0]!.providerDispatchAdmittedAt,
              ...(command!.kind === "HUMAN_TEXT"
                ? { messageContent: admittedMessage[0]!.content }
                : {}),
              ...(evidence?.mediaPreparation?.plan
                ? {
                    deliveryPlan: readFrozenBrandMedia(
                      admittedMessage[0]!.outboundPresentation,
                    )!.plan,
                  }
                : {}),
            } as const;
          }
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
              ? readFrozenBrandMedia(stored[0].outboundPresentation)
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
          }
          if (initial || followUpRetry) {
            const attemptId =
              followUpRetry?.outreachAttemptId ?? initial!.outreachAttemptId;
            const window = await lockRecipientRetryWindow(tx, {
              intentId:
                retry || followUpRetry
                  ? attemptId.slice("retry_".length)
                  : null,
              recipient: input.recipient,
              now: this.clock(),
            });
            if (window.kind === "held") {
              if (initial && window.reason === "recipient-retry-cooldown") {
                await releasePreparedInitialFunding(
                  tx as Prisma.TransactionClient,
                  {
                    shopId: input.shopId,
                    recoveryId: input.recoveryId,
                    outreachAttemptId: attemptId,
                    outboundMessageId: messageId,
                  },
                  initial.recoveryCreditSourceKey,
                  this.clock(),
                );
              }
              if (
                followUpRetry &&
                followUpPermit &&
                window.reason === "recipient-retry-cooldown"
              ) {
                // The exact follow-up permit gate above proved the pending claim,
                // block, immutable opener and absence of provider dispatch. The
                // owner locks are still held. Never release on unknown outcomes.
                const db = tx as Prisma.TransactionClient;
                const source = await findExactRecoveryReservationSource(
                  db,
                  input.shopId,
                  attemptId,
                );
                const block = await db.conversationAllowanceBlock.findUnique({
                  where: { id: followUpPermit.blockId },
                });
                const usage = await db.usageEvent.findUnique({
                  where: { idempotencyKey: followUpRetry.idempotencyKey },
                  include: {
                    committedReservation: { select: { id: true } },
                    compensatedReservation: { select: { id: true } },
                    _count: { select: { corrections: true } },
                  },
                });
                requireLineage(
                  source &&
                    source.reservation.status === "RESERVED" &&
                    source.reservation.sourceKey ===
                      followUpRetry.recoveryCreditSourceKey &&
                    block?.creditReservationId === source.reservation.id &&
                    usage &&
                    usage.sourceId === messageId &&
                    isProvisionalInitialUsage(usage, input.shopId) &&
                    !(await db.recoveryOutreachRetryIntent.count({
                      where: { fundingReservationId: source.reservation.id },
                    })),
                  "follow-up marketing deferral funding identity changed",
                );
                await releaseUnusedDeferredFunding(db, source, this.clock());
              }
              logger.debug("recovery.delivery_retry.recipient_permit_held", {
                shopId: input.shopId,
                checkoutRecoveryId: input.recoveryId,
                outreachAttemptId: attemptId,
                outboundMessageId: messageId,
                reason: window.reason,
                notBeforeAt: window.notBeforeAt,
              });
              return { kind: "suppressed", reason: window.reason } as const;
            }
          }
          const message = await rows<{ providerDispatchAdmittedAt: Date }>(
            tx,
            `
        UPDATE "whatsapp"."ConversationMessage"
        SET "providerDispatchKey"=$2,"providerDispatchAdmittedAt"=statement_timestamp(),
          "providerDispatchControlRevision"=$3,"dispatchProviderAccountId"=$7,"dispatchProviderPhoneNumberId"=$8
        WHERE "id"=$1 AND "conversationId"=$4 AND "direction"='OUTBOUND'
          AND "senderType"=$5::"whatsapp"."MessageSenderType"
          AND "providerDispatchKey" IS NULL AND "status"='PENDING'
          ${
            initial || followUpPermit
              ? `AND "content"=$6 AND "providerDispatchAdmittedAt" IS NULL
            AND "providerDispatchControlRevision" IS NULL AND "providerMessageId" IS NULL
            AND "sentAt" IS NULL AND "deliveredAt" IS NULL AND "readAt" IS NULL AND "failedAt" IS NULL`
              : `AND ($6::text IS NULL OR "content"=$6)`
          }
          ${
            followUpPermit
              ? `AND "allowanceBlockId"=$9 AND "providerFailureCode" IS NULL
            AND "dispatchProviderAccountId" IS NULL AND "dispatchProviderPhoneNumberId" IS NULL
            AND EXISTS (SELECT 1 FROM billing."ConversationAllowanceBlock" b
              WHERE b.id=$9 AND b."conversationId"=$4 AND b.state='PENDING'
                AND COALESCE(b."resumedFundingRepairDeadlineAt",b."repairDeadlineAt")>statement_timestamp() AND b."repairAt" IS NOT NULL
                AND b."repairLeaseToken" IS NULL AND b."repairLeaseUntil" IS NULL)`
              : ""
          }
        RETURNING "providerDispatchAdmittedAt"`,
            messageId,
            dispatchKey,
            context.revision,
            context.id,
            input.senderType,
            initial
              ? initial.expectedContent
              : followUpRetry
                ? followUpRetry.expectedContent
                : (input.expectedContent ?? null),
            sender.providerAccountId,
            sender.providerPhoneNumberId,
            ...(followUpPermit ? [followUpPermit.blockId] : []),
          );
          if (!message.length)
            return {
              kind: "suppressed",
              reason: "already-admitted-or-sent",
            } as const;
          if (input.productContextUpdate) {
            await commitAdmittedProductContext(tx, {
              shopId: input.shopId,
              conversationId: input.conversationId,
              now: permitNow,
              expectedInboundVersion: input.expectedInboundVersion!,
              context: input.productContextUpdate,
              messageId,
              body: input.expectedContent!,
              dispatchKey,
            });
          }
          return {
            kind: "admitted",
            messageId,
            dispatchKey,
            sender,
            admittedAt: message[0]!.providerDispatchAdmittedAt,
          } as const;
        },
        { isolationLevel: "ReadCommitted" },
      );
    } catch (error) {
      // The transaction has rolled back both permit and context before suppression.
      if (error instanceof ProductContextAdmissionError)
        return { kind: "suppressed", reason: "product-context-conflict" };
      if (input.followUpRetry)
        logger.error("recovery.delivery_retry.follow_up_sql_permit_failed", {
          shopId: input.shopId,
          recoveryId: input.recoveryId,
          conversationId: input.conversationId,
          attemptId: input.followUpRetry.outreachAttemptId,
          messageId: input.messageId,
          stage: "final_permit",
          sourceError: initialOutreachDiagnostic(error),
        });
      if (input.initialOutreach)
        logger.error("recovery.initial_outreach.sql_permit.failed", {
          shopId: input.shopId,
          recoveryId: input.recoveryId,
          conversationId: input.conversationId,
          attemptId: input.initialOutreach.outreachAttemptId,
          messageId: input.messageId,
          stage: "final_permit",
          sourceError: initialOutreachDiagnostic(error),
        });
      throw error;
    }
  }
}

// Database-only source eligibility after owner/prepared-message locking.
// Initial outreach, genuine follow-up and continuation openings share this proof.
export async function hasExactInitialCredit(
  tx: SqlTransaction,
  input: {
    shopId: string;
    idempotencyKey: string;
    sourceKey: string;
    allowPaid: boolean;
    clock: () => Date;
  },
): Promise<boolean> {
  const logical = createRecoveryIdempotencyKey(
    input.shopId,
    input.idempotencyKey,
  );
  const candidates = await rows<{ id: string; sourceKey: string }>(
    tx,
    `
    SELECT "id","sourceKey" FROM "billing"."UsageReservation"
    WHERE "sourceKey"=$1 OR (
      "shopId"=$2 AND "sourceKey" LIKE 'paid-included:%' AND right("sourceKey", length($1::text)+1)=':'||$1
    )
    ORDER BY "id" LIMIT 2 FOR SHARE`,
    logical,
    input.shopId,
  );
  if (candidates.length !== 1 || candidates[0]?.sourceKey !== input.sourceKey)
    return false;
  const now = input.clock();
  if (!Number.isFinite(now.getTime())) return false;
  const valid = await first<{ id: string }>(
    tx,
    `
    SELECT r."id" FROM "billing"."UsageReservation" r
    LEFT JOIN "billing"."ShopEntitlementCounter" c ON c."id"=r."counterId"
    LEFT JOIN "billing"."RecoveryCreditPurchase" l ON l."id"=r."purchasedCreditPurchaseId"
    LEFT JOIN "billing"."BillingPeriodEntitlementCounter" pc ON pc."id"=r."billingPeriodEntitlementCounterId"
    LEFT JOIN "billing"."BillingPeriod" p ON p."id"=pc."billingPeriodId"
    LEFT JOIN "billing"."Subscription" sub ON sub."shopId"=r."shopId"
    LEFT JOIN "billing"."PromotionalCreditGrant" g ON g."id"=r."promotionalCreditGrantId"
    LEFT JOIN "billing"."PromotionCampaign" campaign ON campaign."id"=g."campaignId"
    LEFT JOIN "billing"."MerchantPromotionSelection" sel ON sel."shopId"=r."shopId"
    WHERE r."id"=$1 AND r."shopId"=$2 AND r."status"='RESERVED' AND r."quantity"=1
      AND r."committedUsageEventId" IS NULL AND r."compensationUsageEventId" IS NULL
      AND r."compensationReason" IS NULL AND r."compensationDisposition" IS NULL AND r."compensatedAt" IS NULL
      AND r."marketingDeferredAt" IS NULL AND (r."expiresAt" IS NULL OR r."expiresAt">$3)
      AND (
        (r."sourceKey"=$4 AND (
          (r."billingPeriodEntitlementCounterId" IS NULL AND r."promotionalCreditGrantId" IS NULL
            AND c."shopId"=$2 AND (
              (c."counter"='LIFETIME_FREE_RECOVERY_CREDITS' AND r."purchasedCreditPurchaseId" IS NULL)
              OR (c."counter"='PURCHASED_RECOVERY_CREDITS' AND l."shopId"=$2 AND l."status"='ACTIVE')
            ))
          OR (r."counterId" IS NULL AND r."purchasedCreditPurchaseId" IS NULL
            AND r."billingPeriodEntitlementCounterId" IS NULL AND g."shopId"=$2
            AND sel."promotionalCreditGrantId"=g."id" AND campaign."status"='ACTIVE'
            AND campaign."startsAt"<=$3 AND campaign."expiresAt">$3
            AND ((campaign."scope"='SHOP' AND campaign."targetShopId"=$2)
              OR (campaign."scope"='PLAN' AND campaign."targetPlanId"=sub."planId")
              OR (campaign."scope"='GLOBAL' AND campaign."targetShopId" IS NULL AND campaign."targetPlanId" IS NULL)))
        ))
        OR ($5 AND r."counterId" IS NULL AND r."purchasedCreditPurchaseId" IS NULL
          AND r."promotionalCreditGrantId" IS NULL AND pc."shopId"=$2
          AND pc."counter"='INCLUDED_RECOVERY_CREDITS' AND p."shopId"=$2
          AND p."subscriptionId"=sub."id" AND sub."billingPeriodId"=p."id"
          AND p."status"='OPEN' AND p."periodStart"<=$3 AND p."periodEnd">$3
          AND r."sourceKey"='paid-included:'||p."id"||':'||$4)
      )`,
    candidates[0].id,
    input.shopId,
    now,
    logical,
    input.allowPaid,
  );
  return valid !== null;
}

/** A scheduling hint only. The complete prepared-message/credit proof is
 * performed under owner locks before any reactivation. A stale invocation
 * cannot turn another worker's funding deferral into a terminal send. */
export async function hasDeferredOrExpiredInitialCredit(
  tx: SqlTransaction,
  input: {
    shopId: string;
    idempotencyKey: string;
    sourceKey: string;
    now: Date;
  },
): Promise<boolean> {
  const logical = createRecoveryIdempotencyKey(
    input.shopId,
    input.idempotencyKey,
  );
  if (
    input.sourceKey !== logical &&
    !(
      input.sourceKey.startsWith("paid-included:") &&
      input.sourceKey.endsWith(`:${logical}`)
    )
  )
    return false;
  const row = await first<{ deferred: boolean }>(
    tx,
    `
    SELECT TRUE AS deferred FROM billing."UsageReservation" r
    WHERE r."shopId"=$1 AND r.quantity=1 AND r."releaseReason" IS NULL
      AND r."committedUsageEventId" IS NULL AND r."compensationUsageEventId" IS NULL
      AND r."compensationReason" IS NULL AND r."compensationDisposition" IS NULL AND r."compensatedAt" IS NULL
      AND (r."sourceKey"=$2 AND ((r.status='RELEASED' AND r."marketingDeferredAt" IS NOT NULL)
        OR (r.status='RESERVED' AND r."expiresAt"<=$3))
        OR (r."sourceKey"<>$2 AND r.status IN ('RESERVED','RELEASED')
          AND (r."sourceKey"=$4 OR (r."sourceKey" LIKE 'paid-included:%' AND right(r."sourceKey", length($4::text)+1)=':'||$4))
          AND EXISTS (SELECT 1 FROM billing."DeferredRecoveryFundingReplacement" e
            WHERE e."reservationId"=r.id AND e."shopId"=r."shopId" AND e."previousSourceKey"=$2)))`,
    input.shopId,
    input.sourceKey,
    input.now,
    logical,
  );
  return row?.deferred === true;
}
