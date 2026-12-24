import {
  TurnLeaseLostError,
  type ConversationTurnLease,
} from "../conversation-turn-lease.js";
import { suppressed } from "./outbound-message-delivery/delivery-outcome.js";
import type { RecoveryLayoutReceipt } from "../recovery-multipart/common-layout.js";
import {
  resolveConversationLogo,
  type ConversationLogoResolver,
} from "../conversation-brand-media.js";
import { PrismaConversationWrapperReadRepository } from "../conversation-wrappers/repository.js";
import type { WrapperReadPort } from "../conversation-wrappers/contracts.js";
import type { ConversationMediaDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import type { ConversationDeliveryReceipt } from "../conversation-delivery-plan.js";
import prisma from "../../lib/db.js";
import type { SendTemplateInput } from "../../integration/whatsapp/types.js";
import {
  shopExecutionEligibilityService,
  type ShopExecutionEligibilityService,
} from "../shop-execution-eligibility.service.js";
import { whatsAppService } from "../whatsapp.service.js";
import { AiTurnOwnershipService } from "../recovery-conversation/ai-turn-ownership.service.js";
import { OutboundSendFenceService } from "../recovery-conversation/outbound-send-fence.service.js";
import { recoveryRuntimeEligibility } from "../recovery-conversation/recovery-runtime-eligibility.service.js";
import {
  moderationAssessmentService,
  type ModerationAssessmentService,
} from "../conversation-moderation/moderation-assessment.service.js";
import type { OutboundAdmissionResult } from "./outbound-whatsapp-admission.types.js";
import { OutboundProviderFailureService } from "./outbound-provider-failure.service.js";
import { GeneralOutboundSendFenceService } from "./general-outbound-send-fence.service.js";
import {
  recoveryStoredConsentService,
  type StoredRecoveryConsentReader,
} from "../recovery-conversation/recovery-stored-consent.service.js";
import { WooInitialSendFenceService } from "../woocommerce-recovery/woo-initial-send-fence.service.js";
import type {
  DeliveryDatabase,
  AdmittedOutbound,
  PreparedTemplateInput,
  PreparedConversationInput,
  PreparedTextInput,
  WooInitialScope,
} from "./outbound-message-delivery/contracts.js";
import type { DeliveryContext } from "./outbound-message-delivery/dependencies.js";
import { prepareUnadmittedContent } from "./outbound-message-delivery/message-preparation.js";
import { sendPreparedConversation } from "./outbound-message-delivery/conversation-delivery.js";
import { sendPreparedTemplateInternal } from "./outbound-message-delivery/template-delivery.js";

export {
  TERMINAL_MESSAGE,
  OutboundPreparationRetryError,
} from "./outbound-message-delivery/contracts.js";

export class OutboundMessageDeliveryService {
  constructor(
    private readonly database: DeliveryDatabase = prisma,
    private readonly provider = whatsAppService,
    private readonly executionEligibility: Pick<
      ShopExecutionEligibilityService,
      "evaluate"
    > = shopExecutionEligibilityService,
    private readonly ownership = new AiTurnOwnershipService(),
    private readonly recoveryFence = new OutboundSendFenceService(
      undefined,
      recoveryRuntimeEligibility,
    ),
    private readonly moderation: ModerationAssessmentService = moderationAssessmentService,
    private readonly providerFailure = new OutboundProviderFailureService(
      database,
    ),
    private readonly generalFence = new GeneralOutboundSendFenceService(
      database,
    ),
    private readonly recoveryConsent: StoredRecoveryConsentReader = recoveryStoredConsentService,
    private readonly wooInitialFence: Pick<
      WooInitialSendFenceService,
      "admitFinalSend"
    > = new WooInitialSendFenceService(database),
    private readonly recoveryFooterContext: Pick<
      WrapperReadPort,
      "loadContext"
    > &
      Partial<
        Pick<WrapperReadPort, "loadSlots">
      > = new PrismaConversationWrapperReadRepository(),
    private readonly logoResolver: ConversationLogoResolver = resolveConversationLogo,
    private readonly multipart?: Pick<
      import("../recovery-multipart/engine.js").RecoveryMultipartDeliveryEngine,
      "freeze" | "continue"
    >,
  ) {}

  private deliveryContext(turnLease?: ConversationTurnLease): DeliveryContext {
    return {
      database: this.database,
      provider: this.provider,
      executionEligibility: this.executionEligibility,
      ownership: this.ownership,
      recoveryFence: this.recoveryFence,
      moderation: this.moderation,
      providerFailure: this.providerFailure,
      generalFence: this.generalFence,
      recoveryConsent: this.recoveryConsent,
      wooInitialFence: this.wooInitialFence,
      recoveryFooterContext: this.recoveryFooterContext,
      logoResolver: this.logoResolver,
      multipart: this.multipart,
      failPrepared: (...args) =>
        turnLease
          ? this.failPrepared(args[0], args[1], turnLease)
          : this.failPrepared(...args),
      getProviderAccountId: () => this.getProviderAccountId(),
      prepareUnadmittedContent: (
        messageId,
        content,
        plan,
        scope,
        receipt,
        header,
        policy,
        replay,
      ) =>
        this.prepareUnadmittedContent(
          messageId,
          content,
          plan,
          scope,
          receipt,
          header,
          policy,
          replay,
          turnLease,
        ),
    };
  }

  async getProviderAccountId(): Promise<string> {
    return this.provider.getProviderAccountId();
  }

  async sendPreparedText(
    input: PreparedTextInput,
  ): Promise<OutboundAdmissionResult> {
    return this.sendPreparedConversation({ ...input });
  }

  async sendPreparedConversation(
    input: PreparedConversationInput,
  ): Promise<OutboundAdmissionResult> {
    try {
      return await sendPreparedConversation(
        this.deliveryContext(input.turnLease),
        input,
      );
    } catch (error) {
      if (error instanceof TurnLeaseLostError)
        return suppressed("turn-lease-lost", "turn-lease-lost", "preparation");
      throw error;
    }
  }

  async sendPreparedTemplate(
    admission: AdmittedOutbound,
    input: PreparedTemplateInput,
  ): Promise<OutboundAdmissionResult> {
    return sendPreparedTemplateInternal(
      this.deliveryContext(),
      admission,
      input,
    );
  }

  /** Explicit Woo-only entrypoint. It shares all moderation/provider/failure
   * handling with normal sends but CANNOT fall back to the generic recovery
   * permit, which deliberately does not validate the Woo consent snapshot.
   */
  async sendPreparedWooInitialTemplate(
    admission: AdmittedOutbound,
    input: Omit<SendTemplateInput, "to"> & { to: string },
    scope: WooInitialScope,
  ): Promise<OutboundAdmissionResult> {
    return sendPreparedTemplateInternal(
      this.deliveryContext(),
      admission,
      input,
      scope,
    );
  }

  async failPrepared(
    messageId: string,
    expectedReservation?: import("./outbound-whatsapp-admission.types.js").UntouchedReservationIdentity,
    turnLease?: ConversationTurnLease,
  ): Promise<void> {
    if (turnLease)
      await this.providerFailure.failPrepared(
        messageId,
        expectedReservation,
        turnLease,
      );
    else if (expectedReservation)
      await this.providerFailure.failPrepared(messageId, expectedReservation);
    else await this.providerFailure.failPrepared(messageId);
  }

  private async prepareUnadmittedContent(
    messageId: string,
    content: string,
    plan?: ConversationMediaDeliveryPlan,
    scope?: { shopId: string; conversationId: string },
    receipt?: ConversationDeliveryReceipt,
    recoveryShopHeader?: RecoveryLayoutReceipt,
    policy?: import("../conversation-brand-media.js").BrandMediaPolicyRef,
    agentTextReplay?: import("../conversation-delivery-plan.js").AgentTextReplayIdentity,
    turnLease?: ConversationTurnLease,
  ): Promise<boolean> {
    return prepareUnadmittedContent(
      { database: this.database },
      messageId,
      content,
      plan,
      scope,
      receipt,
      recoveryShopHeader,
      policy,
      agentTextReplay,
      turnLease,
    );
  }
}
