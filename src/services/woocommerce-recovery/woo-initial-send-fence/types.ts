import type { WhatsAppSenderIdentity } from "../../../integration/whatsapp/types.js";
import type { WooRecoveryConsentSnapshot } from "../../woocommerce-recovery-consent.service.js";
import type { FinalTemplateIdentity } from "../../recovery-template-integration/final-template-registration.service.js";

export type WooInitialFinalPermitInput = Readonly<{
  shopId: string;
  recoveryId: string;
  checkoutToken: string;
  customerId: string;
  conversationId: string;
  attemptId: string;
  messageId: string;
  recipient: string;
  consent: WooRecoveryConsentSnapshot;
  idempotencyKey: string;
  recoveryCreditSourceKey: string;
  templateName: string;
  languageCode: string;
  verifiedCategory: "MARKETING";
  templateRegistration: FinalTemplateIdentity;
  templateParameters?: import("../../recovery-template-integration/final-template-registration.service.js").FinalTemplateParameters;
  expectedContent: string;
}>;

export type WooInitialFinalPermit =
  | { kind: "admitted"; sender: WhatsAppSenderIdentity }
  | { kind: "suppressed"; reason: string };

export type WooInitialSuppression = Extract<
  WooInitialFinalPermit,
  { kind: "suppressed" }
>;
