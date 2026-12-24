import type { ConversationTurnLease } from "../../conversation-turn-lease.js";
import type { RecoveryLayoutReceipt } from "../../recovery-multipart/common-layout.js";
import type { ConversationLogoResolver } from "../../conversation-brand-media.js";
import type { WrapperReadPort } from "../../conversation-wrappers/contracts.js";
import type { ConversationMediaDeliveryPlan } from "@modainteract/moda-interact-shared/commerce/presentation";
import type { ConversationDeliveryReceipt } from "../../conversation-delivery-plan.js";
import type { ShopExecutionEligibilityService } from "../../shop-execution-eligibility.service.js";
import type { whatsAppService } from "../../whatsapp.service.js";
import type { AiTurnOwnershipService } from "../../recovery-conversation/ai-turn-ownership.service.js";
import type { OutboundSendFenceService } from "../../recovery-conversation/outbound-send-fence.service.js";
import type { ModerationAssessmentService } from "../../conversation-moderation/moderation-assessment.service.js";
import type { OutboundProviderFailureService } from "../outbound-provider-failure.service.js";
import type { GeneralOutboundSendFenceService } from "../general-outbound-send-fence.service.js";
import type { StoredRecoveryConsentReader } from "../../recovery-conversation/recovery-stored-consent.service.js";
import type { WooInitialSendFenceService } from "../../woocommerce-recovery/woo-initial-send-fence.service.js";
import type { DeliveryDatabase } from "./contracts.js";

/** Internal dependency bundle; each operation receives only the ports it needs. */
export interface DeliveryContext {
  database: DeliveryDatabase;
  provider: typeof whatsAppService;
  executionEligibility: Pick<ShopExecutionEligibilityService, "evaluate">;
  ownership: AiTurnOwnershipService;
  recoveryFence: OutboundSendFenceService;
  moderation: ModerationAssessmentService;
  providerFailure: OutboundProviderFailureService;
  generalFence: GeneralOutboundSendFenceService;
  recoveryConsent: StoredRecoveryConsentReader;
  wooInitialFence: Pick<WooInitialSendFenceService, "admitFinalSend">;
  recoveryFooterContext: Pick<WrapperReadPort, "loadContext"> &
    Partial<Pick<WrapperReadPort, "loadSlots">>;
  logoResolver: ConversationLogoResolver;
  multipart:
    | Pick<
        import("../../recovery-multipart/engine.js").RecoveryMultipartDeliveryEngine,
        "freeze" | "continue"
      >
    | undefined;
  failPrepared(
    messageId: string,
    expectedReservation?: import("../outbound-whatsapp-admission.types.js").UntouchedReservationIdentity,
    turnLease?: ConversationTurnLease,
  ): Promise<void>;
  getProviderAccountId(): Promise<string>;
  prepareUnadmittedContent(
    messageId: string,
    content: string,
    plan?: ConversationMediaDeliveryPlan,
    scope?: { shopId: string; conversationId: string },
    receipt?: ConversationDeliveryReceipt,
    recoveryShopHeader?: RecoveryLayoutReceipt,
    policy?: import("../../conversation-brand-media.js").BrandMediaPolicyRef,
    agentTextReplay?: import("../../conversation-delivery-plan.js").AgentTextReplayIdentity,
  ): Promise<boolean>;
}
