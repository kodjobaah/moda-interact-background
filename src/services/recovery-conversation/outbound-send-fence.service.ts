import { lockTurnLease } from "../conversation-turn-lease.js";
import { createHash, randomUUID } from "node:crypto";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { ProductContextAdmissionError } from "../../commerce/product-context-repository.js";
import { transactionFailureDetails } from "../recovery-delivery-retry/transaction-resilience.js";
import { initialOutreachDiagnostic } from "../outbound-whatsapp-admission/outbound-provider-failure.service.js";
import {
  checkDispatchSender,
  readDispatchSenderSnapshot,
} from "../recovery-sender-pool/dispatch-sender.js";
import { admitMultipartPart } from "../recovery-multipart/fence.js";
import {
  checkFinalTemplateRegistration,
  type FinalTemplateEligibility,
} from "../recovery-template-integration/final-template-registration.service.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import {
  recoveryDatabase,
  type RecoveryDatabase,
} from "./recovery-conversation.sql.js";
import {
  checkInputScope,
  lockEligibleRecoveryContext,
  checkMarketingTemplate,
  checkDispatchWindow,
} from "./outbound-send-fence/eligibility.js";
import {
  lockHumanCommand,
  checkHumanTextEvidence,
} from "./outbound-send-fence/human-command.js";
import {
  checkInitialAttempt,
  checkFollowUpRetry,
  checkPreparedScheduledFollowUpPermit,
} from "./outbound-send-fence/attempt-permits.js";
import { checkAllowanceFunding } from "./outbound-send-fence/funding.js";
import {
  checkRecoveryShopHeader,
  checkBrandImage,
  checkPreparedPresentation,
} from "./outbound-send-fence/presentation.js";
import { checkRecipientMarketingPermit } from "./outbound-send-fence/recipient-cooldown.js";
import {
  admitHumanMessage,
  admitPreparedMessage,
} from "./outbound-send-fence/message-permits.js";
import type {
  DispatchInput,
  DispatchPermit,
  DurableEligibility,
  ReadyFollowUpPermit,
} from "./outbound-send-fence/types.js";

// Keep the existing public import paths for all consumers, including WooCommerce.
export type {
  DispatchActor,
  DispatchInput,
  DispatchPermit,
  DurableEligibility,
  RecoveryMarketingPermit,
} from "./outbound-send-fence/types.js";
export {
  hasExactInitialCredit,
  hasDeferredOrExpiredInitialCredit,
} from "./outbound-send-fence/funding.js";

const logger = createLogger({
  serviceName: "moda-background-runtime",
  environment: resolveDeploymentEnvironmentName(),
});

function multipartAdmissionTimeoutMs(): number {
  const configured = Number(
    process.env.RECOVERY_MULTIPART_ADMISSION_TRANSACTION_TIMEOUT_MS,
  );
  return Number.isSafeInteger(configured) &&
    configured >= 5_000 &&
    configured <= 30_000
    ? configured
    : 10_000;
}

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
    const inputDenial = checkInputScope(input);
    if (inputDenial) return inputDenial;
    const durableEligibility = this.durableEligibility;
    if (!durableEligibility)
      return { kind: "suppressed", reason: "durable-eligibility-unavailable" };
    const senderSnapshot = await readDispatchSenderSnapshot();
    const timeout = input.multipartPartId
      ? multipartAdmissionTimeoutMs()
      : undefined;
    try {
      return await this.database.$transaction(
        async (tx) => {
          // All helpers use this same transaction. Do not reorder admission,
          // owner locks, fresh clock reads, funding checks or permit writes.
          const readClock = () => this.clock();
          const locked = await lockEligibleRecoveryContext(
            tx,
            input,
            readClock,
          );
          if (locked.kind === "suppressed") return locked;
          const { context, now, shop, restriction, resumedCheckoutReply } =
            locked;
          if (
            input.turnLease &&
            (input.turnLease.conversationId !== context.id ||
              !(await lockTurnLease(tx, input.turnLease)))
          )
            return { kind: "suppressed", reason: "turn-lease-lost" } as const;
          const human = await lockHumanCommand(tx, input, context, now, logger);
          if (human.kind === "suppressed") return human;
          const { command } = human;
          const templateDenial = await checkMarketingTemplate(
            tx,
            input,
            context,
            now,
            (...args) => this.checkTemplate(...args),
            command,
          );
          if (templateDenial) return templateDenial;
          const furtherDenial = await durableEligibility(tx, input, context);
          if (furtherDenial)
            return { kind: "suppressed", reason: furtherDenial } as const;

          const initial = input.initialOutreach;
          const followUpRetry = input.followUpRetry;
          let followUpPermit: ReadyFollowUpPermit | undefined;
          const initialPermit = await checkInitialAttempt(
            tx,
            input,
            context,
            shop,
            readClock,
            this.clock,
          );
          if (initialPermit.kind === "suppressed") return initialPermit;
          const { retry } = initialPermit;
          let { retrySender } = initialPermit;
          const window = await checkDispatchWindow(
            tx,
            input,
            context,
            command,
            readClock,
          );
          if (window.kind === "suppressed") return window;
          const { permitNow } = window;
          const headerDenial = await checkRecoveryShopHeader(
            tx,
            input,
            context,
          );
          if (headerDenial) return headerDenial;
          const humanTextDenial = await checkHumanTextEvidence(
            tx,
            input,
            context,
            command,
          );
          if (humanTextDenial) return humanTextDenial;

          if (
            input.expectedInboundVersion !== undefined &&
            context.inboundVersion !== input.expectedInboundVersion
          )
            return {
              kind: "suppressed",
              reason: "stale-inbound-version",
            } as const;

          if (followUpRetry) {
            const gate = await checkFollowUpRetry(
              tx,
              input,
              context,
              followUpRetry,
              readClock,
              this.clock,
            );
            if (gate.kind === "suppressed") return gate;
            followUpPermit = gate;
            retrySender = gate.sender;
          }
          if (input.scheduledFollowUp) {
            const gate = await checkPreparedScheduledFollowUpPermit(
              tx,
              input,
              context,
              readClock,
            );
            if (gate.kind === "suppressed") return gate;
          }
          const sender = await checkDispatchSender(tx, {
            snapshot: senderSnapshot,
            conversationId: context.id,
            recipient: input.recipient,
            recovery: true,
            expectedSender: retrySender ?? input.expectedSender,
            ...(resumedCheckoutReply ? { allowReleasedReply: true } : {}),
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
          const allowance = await checkAllowanceFunding(
            tx,
            input,
            context,
            command,
            followUpPermit,
            this.clock,
          );
          if (allowance.kind === "suppressed") return allowance;
          const { followUpBlockId } = allowance;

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
            return admitMultipartPart(
              tx,
              input,
              context,
              permitNow,
              sender,
              readClock,
            );
          }
          const brandDenial = await checkBrandImage(
            tx,
            input,
            context,
            command,
          );
          if (brandDenial) return brandDenial;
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
            return admitHumanMessage(
              tx,
              input,
              context,
              command,
              restriction,
              followUpBlockId,
              messageId,
              dispatchKey,
              permitNow,
              sender,
            );
          }
          const presentationDenial = await checkPreparedPresentation(
            tx,
            input,
            context,
            messageId,
          );
          if (presentationDenial) return presentationDenial;
          const cooldownDenial = await checkRecipientMarketingPermit(
            tx,
            input,
            messageId,
            retry,
            followUpPermit,
            readClock,
            logger,
          );
          if (cooldownDenial) return cooldownDenial;
          return admitPreparedMessage(
            tx,
            input,
            context,
            messageId,
            dispatchKey,
            permitNow,
            sender,
            followUpPermit,
          );
        },
        { isolationLevel: "ReadCommitted", ...(timeout && { timeout }) },
      );
    } catch (error) {
      // The transaction has rolled back both permit and context before suppression.
      if (error instanceof ProductContextAdmissionError)
        return { kind: "suppressed", reason: "product-context-conflict" };
      if (input.multipartPartId) {
        const details = transactionFailureDetails(error);
        if (details.transactionFailureKind === "expired")
          logger.warn("recovery.multipart.sql_permit_expired", {
            conversationId: input.conversationId,
            messageId: input.messageId,
            multipartPartId: input.multipartPartId,
            ...details,
          });
      }
      if (input.scheduledFollowUp)
        logger.error("recovery.follow_up.prepared_sql_permit_failed", {
          recoveryId: input.recoveryId,
          attemptId: input.scheduledFollowUp.attemptId,
          messageId: input.messageId,
          sourceError: initialOutreachDiagnostic(error),
        });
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
