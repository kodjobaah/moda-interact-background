import type { SendTemplateInput } from "../../../integration/whatsapp/types.js";
import type { DispatchPermit } from "../../recovery-conversation/outbound-send-fence.service.js";
import { isDefinitiveWhatsAppError } from "../../whatsapp-provider-rejection.js";
import type { ScheduledFollowUpRetryScope } from "../follow-up-eligibility.js";
import type { ScheduledFollowUpRetryOpeningService } from "../follow-up-opening.js";
import type { ScheduledFollowUpRetryReconciliationService } from "../follow-up-reconciliation.js";
import type { Ports } from "./ports.js";

/** Called only after the durable final permit is admitted. Unknown provider
 * outcomes must never be replayed; definitive rejections retain their evidence. */
export async function dispatchFollowUpRetryTemplate(input: {
  provider: Ports["provider"];
  opening: ScheduledFollowUpRetryOpeningService;
  reconciliation: ScheduledFollowUpRetryReconciliationService;
  scope: ScheduledFollowUpRetryScope;
  permit: Extract<DispatchPermit, { kind: "admitted" }>;
  attemptId: string;
  blockId: string;
  providerInput: SendTemplateInput;
}) {
  const {
    provider,
    opening,
    reconciliation,
    scope,
    permit,
    attemptId,
    blockId,
    providerInput,
  } = input;
  let receipt;
  try {
    receipt = await provider.sendWhatsAppTemplate({
      ...providerInput,
      expectedSender: permit.sender,
      ...(process.env.MODA_WHATSAPP_CREDENTIAL_DIAGNOSTICS_ENABLED === "1"
        ? {
            credentialDiagnosticContext: {
              checkoutRecoveryId: scope.recoveryId,
              outreachAttemptId: attemptId,
              conversationId: scope.conversationId,
            },
          }
        : {}),
    });
  } catch (error) {
    if (isDefinitiveWhatsAppError(error)) {
      try {
        await opening.record(scope, permit, {
          kind: "rejected",
          providerCode: error.providerCode ?? null,
        });
        await reconciliation.reconcile(blockId);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Follow-up retry provider and reconciliation failure",
          { cause: error },
        );
      }
    }
    // Unknown transport failures deliberately leave the committed permit
    // and reserved funding intact. Never call Meta again for this opener.
    throw error;
  }
  return receipt;
}
