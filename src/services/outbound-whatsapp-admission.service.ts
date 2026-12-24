import type { ConversationTurnLease } from "./conversation-turn-lease.js";
import {
  hasConfirmedAgentTurnReceipt,
  type AgentTurnIdentity,
} from "./outbound-whatsapp-admission/agent-turn-receipt.js";
import type { PreparedAgentTurnIdentity } from "./outbound-whatsapp-admission/prepared-agent-text.js";
import type { PreparedTemplateInput } from "./outbound-whatsapp-admission/outbound-message-delivery/contracts.js";
import { inspectPreparedScheduledFollowUp } from "./recovery-allowance/prepared-scheduled-follow-up.js";
import { suppressed } from "./outbound-whatsapp-admission/outbound-message-delivery/delivery-outcome.js";
import type { RecoveryShopHeaderReceipt } from "./conversation-wrappers/recovery-shop-header.js";
import type { CommerceConversationProductContext } from "@modainteract/moda-interact-shared/commerce";
import { Prisma } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";

import prisma from "../lib/db.js";
import { EffectiveBillingPolicyResolver } from "./effective-billing-policy.service.js";
import type { BillingPolicyClient } from "./effective-billing-policy.service.js";
import { PostContractRecoveryPolicyResolver } from "./post-contract-recovery-policy.service.js";
import { shopExecutionEligibilityService } from "./shop-execution-eligibility.service.js";
import type { ShopExecutionEligibilityService } from "./shop-execution-eligibility.service.js";
import { whatsAppService } from "./whatsapp.service.js";
import type {
  SendTemplateInput,
  SendTextInput,
} from "../integration/whatsapp/types.js";
import {
  moderationAssessmentService,
  type ModerationAssessmentService,
} from "./conversation-moderation/moderation-assessment.service.js";
import { AiTurnOwnershipService } from "./recovery-conversation/ai-turn-ownership.service.js";
import { OutboundSendFenceService } from "./recovery-conversation/outbound-send-fence.service.js";
import { recoveryRuntimeEligibility } from "./recovery-conversation/recovery-runtime-eligibility.service.js";
import { OutboundAdmissionReservationService } from "./outbound-whatsapp-admission/outbound-admission-reservation.service.js";
import {
  OutboundMessageDeliveryService,
  TERMINAL_MESSAGE,
  OutboundPreparationRetryError,
} from "./outbound-whatsapp-admission/outbound-message-delivery.service.js";
import type {
  InitialOutreachAdmissionScope,
  OutboundAdmissionInput,
  OutboundAdmissionResult,
} from "./outbound-whatsapp-admission/outbound-whatsapp-admission.types.js";
export type {
  InitialOutreachAdmissionScope,
  InitialOutreachMessageEvidence,
  InitialOutreachAdmissionLookup,
  OutboundAdmissionInput,
  OutboundAdmissionResult,
  OutboundSuppressionReason,
} from "./outbound-whatsapp-admission/outbound-whatsapp-admission.types.js";

import {
  recoveryStoredConsentService,
  type StoredRecoveryConsentReader,
} from "./recovery-conversation/recovery-stored-consent.service.js";

const MAX_TRANSACTION_RETRIES = 3;
type AdmissionDatabase = Pick<
  PrismaClient,
  | "$transaction"
  | "$queryRawUnsafe"
  | "conversation"
  | "conversationMessage"
  | "usageEvent"
  | "usageReservation"
  | "recoveryOutreachAttempt"
>;
type PolicyResolverFactory = (
  client: BillingPolicyClient,
) => Pick<EffectiveBillingPolicyResolver, "resolve">;

export class OutboundWhatsAppAdmissionService {
  private readonly reservation: OutboundAdmissionReservationService;
  private readonly delivery: OutboundMessageDeliveryService;

  constructor(
    private readonly database: AdmissionDatabase = prisma,
    createPolicyResolver: PolicyResolverFactory = (client) =>
      new EffectiveBillingPolicyResolver(client),
    provider = whatsAppService,
    maxRetries = MAX_TRANSACTION_RETRIES,
    executionEligibility: Pick<
      ShopExecutionEligibilityService,
      "evaluate"
    > = shopExecutionEligibilityService,
    createPostContractPolicyResolver = (client: Prisma.TransactionClient) =>
      new PostContractRecoveryPolicyResolver(client),
    moderation: ModerationAssessmentService = moderationAssessmentService,
    ownership = new AiTurnOwnershipService(),
    recoveryFence = new OutboundSendFenceService(
      undefined,
      recoveryRuntimeEligibility,
    ),
    recoveryConsent: StoredRecoveryConsentReader = recoveryStoredConsentService,
  ) {
    this.reservation = new OutboundAdmissionReservationService(
      database,
      createPolicyResolver,
      maxRetries,
      createPostContractPolicyResolver,
    );
    this.delivery = new OutboundMessageDeliveryService(
      database,
      provider,
      executionEligibility,
      ownership,
      recoveryFence,
      moderation,
      undefined,
      undefined,
      recoveryConsent,
    );
  }

  async getProviderAccountId(): Promise<string> {
    return this.delivery.getProviderAccountId();
  }

  hasConfirmedAgentTurnReceipt(input: AgentTurnIdentity): Promise<boolean> {
    return hasConfirmedAgentTurnReceipt(this.database, input);
  }

  async resumePreparedAgentTurn(
    input: PreparedAgentTurnIdentity,
  ): Promise<OutboundAdmissionResult | null> {
    const prepared = await this.reservation.inspectPreparedAgentTurn(input);
    return prepared ? this.delivery.sendPreparedConversation(prepared) : null;
  }

  async findExistingAdmission(idempotencyKey: string) {
    return this.reservation.findExistingAdmission(idempotencyKey);
  }

  inspectInitialOutreachAdmission(scope: InitialOutreachAdmissionScope) {
    return this.reservation.inspectInitialOutreachAdmission(scope);
  }

  async reserve(
    input: OutboundAdmissionInput,
  ): Promise<OutboundAdmissionResult> {
    return this.reservation.reserve(input);
  }

  async sendText(
    input: OutboundAdmissionInput &
      Omit<SendTextInput, "to"> & {
        to: string;
        expectedControlRevision?: number;
      },
  ): Promise<OutboundAdmissionResult> {
    const admission = await this.reserve({ ...input, content: input.text });
    if (admission.kind !== "admitted") return admission;

    return this.sendPreparedText({
      ...admission,
      to: input.to,
      text: admission.terminal ? TERMINAL_MESSAGE : input.text,
      prepareRecoveryFooter: true,
      ...(input.previewUrl !== undefined
        ? { previewUrl: input.previewUrl }
        : {}),
      ...(input.expectedControlRevision === undefined
        ? {}
        : { expectedControlRevision: input.expectedControlRevision }),
      ...(input.replyToProviderMessageId
        ? { replyToProviderMessageId: input.replyToProviderMessageId }
        : {}),
    });
  }

  async resumeInitialTemplate(
    input: InitialOutreachAdmissionScope & {
      messageId: string;
      recoveryCreditSourceKey: string;
      template: Omit<SendTemplateInput, "to"> & {
        to: string;
        expectedControlRevision?: number;
      };
    },
  ): Promise<OutboundAdmissionResult> {
    const existing = await this.inspectInitialOutreachAdmission(input);
    if (existing.kind !== "prepared" || existing.message.id !== input.messageId)
      return { kind: "suppressed", reason: "duplicate" };
    return this.delivery.sendPreparedTemplate(
      {
        kind: "admitted",
        shopId: input.shopId,
        messageId: existing.message.id,
        conversationId: existing.message.conversationId,
        terminal: false,
        executionScope: "recovery",
      },
      {
        ...input.template,
        initialOutreach: input,
        recoveryCreditSourceKey: input.recoveryCreditSourceKey,
      },
    );
  }

  /** The processor supplies a locked pre-permit inspection. The recovery
   * fence repeats that proof after preparation, under the owner locks. */
  async resumeScheduledFollowUpTemplate(input: {
    shopId: string;
    conversationId: string;
    recoveryId: string;
    attemptId: string;
    messageId: string;
    sourceKey: string;
    template: SendTemplateInput & { expectedControlRevision: number };
  }): Promise<OutboundAdmissionResult> {
    const evidence = await inspectPreparedScheduledFollowUp(
      {
        shopId: input.shopId,
        conversationId: input.conversationId,
        recoveryId: input.recoveryId,
        attemptId: input.attemptId,
        recipient: input.template.to,
        expectedControlRevision: input.template.expectedControlRevision,
        messageId: input.messageId,
        sourceKey: input.sourceKey,
      },
      this.database,
    );
    if (evidence.kind !== "ready")
      return suppressed("conversation-invalid", evidence.reason, "preparation");
    return this.delivery.sendPreparedTemplate(
      {
        kind: "admitted",
        shopId: input.shopId,
        conversationId: input.conversationId,
        messageId: evidence.messageId,
        terminal: false,
        executionScope: "recovery",
      },
      {
        ...input.template,
        scheduledFollowUp: {
          attemptId: input.attemptId,
          recoveryId: input.recoveryId,
          sourceKey: input.sourceKey,
        },
      },
    );
  }

  async sendTemplate(
    input: OutboundAdmissionInput &
      Omit<SendTemplateInput, "to"> & {
        to: string;
        expectedControlRevision?: number;
        scheduledFollowUp?: NonNullable<
          PreparedTemplateInput["scheduledFollowUp"]
        >;
      },
  ): Promise<OutboundAdmissionResult> {
    const scope = input.scheduledFollowUp;
    if (
      scope &&
      (input.initialOutreach ||
        input.continuation ||
        input.clarification ||
        input.senderType !== "AUTOMATION" ||
        input.idempotencyKey !== `recovery-outreach:${scope.attemptId}` ||
        !scope.recoveryId ||
        !scope.attemptId ||
        !scope.sourceKey ||
        scope.sourceKey !== input.recoveryCreditSourceKey ||
        input.expectedControlRevision === undefined ||
        !input.templateRegistration?.purpose.startsWith("FOLLOW_UP_"))
    )
      return suppressed(
        "conversation-invalid",
        "SCHEDULED_FOLLOW_UP_SCOPE_INVALID",
        "preparation",
      );
    if (
      input.initialOutreach &&
      (input.senderType !== "AUTOMATION" ||
        input.shopId !== input.initialOutreach.shopId ||
        input.idempotencyKey !==
          `recovery-outreach:${input.initialOutreach.outreachAttemptId}` ||
        !input.recoveryCreditSourceKey)
    )
      return { kind: "suppressed", reason: "conversation-invalid" };
    const admission = await this.reserve(input);
    if (admission.kind !== "admitted") return admission;

    if (scope) {
      // The original send and a resumed send use exactly the same persisted
      // opener proof, moderation and final permit. Never reserve a second row.
      // executionScope describes the billing policy used for reservation, not
      // whether the conversation belongs to a recovery. An active contract
      // returns "general". The exact persisted recovery proof below is still
      // mandatory, including for that billing scope.
      if (
        admission.terminal ||
        (admission.executionScope !== "general" &&
          admission.executionScope !== "recovery")
      ) {
        await this.failPrepared(admission.messageId);
        return suppressed(
          "conversation-invalid",
          "SCHEDULED_FOLLOW_UP_SCOPE_INVALID",
          "preparation",
        );
      }
      return this.resumeScheduledFollowUpTemplate({
        ...scope,
        shopId: admission.shopId,
        conversationId: admission.conversationId,
        messageId: admission.messageId,
        template: {
          ...input,
          expectedControlRevision: input.expectedControlRevision!,
        },
      });
    }
    return this.delivery.sendPreparedTemplate(admission, input);
  }

  async sendPreparedText(
    input: Extract<OutboundAdmissionResult, { kind: "admitted" }> & {
      to: string;
      text: string;
      previewUrl?: boolean;
      replyToProviderMessageId?: string;
      expectedControlRevision?: number;
      expectedInboundVersion?: number;
      turnLease?: ConversationTurnLease;
      prepareRecoveryFooter?: true;
      recoveryShopHeader?: RecoveryShopHeaderReceipt;
      productContextUpdate?: CommerceConversationProductContext;
      agentTextReplay?: import("./conversation-delivery-plan.js").AgentTextReplayIdentity;
    },
  ): Promise<OutboundAdmissionResult> {
    return this.delivery.sendPreparedText(input);
  }

  async sendPreparedConversation(
    input: Extract<OutboundAdmissionResult, { kind: "admitted" }> & {
      brandMediaPolicy?: import("./conversation-brand-media.js").BrandMediaPolicyRef;
      deliveryPlan?: import("@modainteract/moda-interact-shared/commerce/presentation").ConversationMediaDeliveryPlan;
      presentationReceipt?: import("./conversation-delivery-plan.js").ConversationDeliveryReceipt;
      to: string;
      text: string;
      previewUrl?: boolean;
      replyToProviderMessageId?: string;
      expectedControlRevision?: number;
      expectedInboundVersion?: number;
      turnLease?: ConversationTurnLease;
      prepareRecoveryFooter?: true;
      recoveryShopHeader?: RecoveryShopHeaderReceipt;
      productContextUpdate?: CommerceConversationProductContext;
      agentTextReplay?: import("./conversation-delivery-plan.js").AgentTextReplayIdentity;
    },
  ): Promise<OutboundAdmissionResult> {
    return this.delivery.sendPreparedConversation(input);
  }

  async failPrepared(
    messageId: string,
    turnLease?: ConversationTurnLease,
  ): Promise<void> {
    if (turnLease)
      await this.delivery.failPrepared(messageId, undefined, turnLease);
    else await this.delivery.failPrepared(messageId);
  }
}

export const outboundWhatsAppAdmissionService =
  new OutboundWhatsAppAdmissionService();

export async function runCommerceAgentAfterAdmission<TContext, TResult>({
  admission,
  to,
  context,
  runAgent,
  recoverGenerationFailure,
  sendPreparedText,
  failPrepared,
}: {
  admission: Extract<OutboundAdmissionResult, { kind: "admitted" }>;
  to: string;
  context: TContext;
  runAgent: (context: TContext) => Promise<TResult>;
  recoverGenerationFailure?: (error: unknown) => Promise<TResult | undefined>;
  sendPreparedText: (
    input: Extract<OutboundAdmissionResult, { kind: "admitted" }> & {
      to: string;
      text: string;
    },
  ) => Promise<OutboundAdmissionResult>;
  failPrepared: (messageId: string) => Promise<void>;
}): Promise<TResult | null> {
  if (admission.terminal) {
    await sendPreparedText({
      ...admission,
      to,
      text: TERMINAL_MESSAGE,
    });
    return null;
  }

  try {
    return await runAgent(context);
  } catch (error) {
    try {
      const recovered = await recoverGenerationFailure?.(error);
      if (recovered !== undefined) return recovered;
    } catch {
      // Recovery cannot turn an unsafe/missing authority into a send or hide
      // the original generation failure. Cleanup remains the same boundary.
    }
    await failPrepared(admission.messageId);
    throw error;
  }
}

export { TERMINAL_MESSAGE, OutboundPreparationRetryError };
