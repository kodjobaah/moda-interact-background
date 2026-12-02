import prisma from "../../../lib/db.js";
import { connectionRedis } from "../../../lib/redis.js";
import {
  WooCheckoutLeaseGuard,
  CheckoutOrderGuardService,
} from "../../pending-recovery-candidate/checkout-order-guard.service.js";
import { WooOrderTerminalEvidenceStore } from "../../woocommerce-recovery/woo-order-reconciliation.service.js";
import {
  recoveryStoredConsentService,
  type StoredRecoveryConsentReader,
} from "../../recovery-conversation/recovery-stored-consent.service.js";
import { shopExecutionEligibilityService } from "../../shop-execution-eligibility.service.js";
import { recoveryRecipientSuppressionAdmissionService } from "../../checkout-recovery/recovery-recipient-suppression-admission.service.js";
import { recoveryPolicyService } from "../../recovery-policy.service.js";
import { automatedRecoveryTemplateService } from "../../recovery-template-integration/automated-recovery-template.service.js";
import {
  moderationAssessmentService,
  type ModerationAssessmentService,
} from "../../conversation-moderation/moderation-assessment.service.js";
import { AiTurnOwnershipService } from "../../recovery-conversation/ai-turn-ownership.service.js";
import { OutboundSendFenceService } from "../../recovery-conversation/outbound-send-fence.service.js";
import { recoveryRuntimeEligibility } from "../../recovery-conversation/recovery-runtime-eligibility.service.js";
import { whatsAppService } from "../../whatsapp.service.js";

export function scheduledFollowUpRetryExecutionPorts() {
  return {
    lease: new WooCheckoutLeaseGuard(),
    shopifyOrders: new CheckoutOrderGuardService(),
    wooOrders: new WooOrderTerminalEvidenceStore(connectionRedis),
    consent: recoveryStoredConsentService as StoredRecoveryConsentReader,
    suppression: recoveryRecipientSuppressionAdmissionService,
    execution: shopExecutionEligibilityService,
    policy: recoveryPolicyService,
    template: automatedRecoveryTemplateService,
    ownership: new AiTurnOwnershipService(),
    moderation: moderationAssessmentService as ModerationAssessmentService,
    fence: new OutboundSendFenceService(prisma, recoveryRuntimeEligibility),
    provider: whatsAppService as Pick<
      typeof whatsAppService,
      "sendWhatsAppTemplate" | "getProviderAccountId"
    >,
  };
}
export type Ports = ReturnType<typeof scheduledFollowUpRetryExecutionPorts>;
