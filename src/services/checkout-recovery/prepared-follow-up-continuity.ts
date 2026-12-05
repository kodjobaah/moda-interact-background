import { recoverPreparedScheduledFollowUpFunding } from "../recovery-allowance/prepared-scheduled-follow-up-funding.js";
import { scheduledFollowUpDeferral } from "../../domain/recovery-outreach-follow-up.js";
import {
  inspectPreparedScheduledFollowUp,
  type PreparedScheduledFollowUpScope,
} from "../recovery-allowance/prepared-scheduled-follow-up.js";
import { automatedRecoveryTemplateService } from "../recovery-template-integration/automated-recovery-template.service.js";
import { outboundWhatsAppAdmissionService } from "../outbound-whatsapp-admission.service.js";
import type { RecoveryOutreachFinalizationService } from "./recovery-outreach-finalization.service.js";

type Finalization = Parameters<
  RecoveryOutreachFinalizationService["finalizeConfirmedOutreach"]
>[0];
type Preparation = Parameters<
  typeof automatedRecoveryTemplateService.prepare
>[0];
type PreparedFinalizer = Pick<
  RecoveryOutreachFinalizationService,
  "requireConfirmedMessage" | "finalizeConfirmedOutreach"
>;
const held = { kind: "suppressed", reason: "already-claimed" } as const;

/** Never go through new-message reservation, claim release or new funding.
 * The existing final permit must prove the same opener a second time. */
export async function resumePreparedScheduledFollowUp(input: {
  scope: PreparedScheduledFollowUpScope;
  recovery: Finalization["recovery"];
  attempt: Finalization["attempt"];
  policy: Preparation["policy"];
  conversationLanguageTag: string | null;
  finalization: PreparedFinalizer;
}) {
  const { scope, recovery, attempt } = input;
  const finalization: PreparedFinalizer = input.finalization;
  let evidence = await inspectPreparedScheduledFollowUp(scope);
  if (
    evidence.kind === "held" &&
    (evidence.reason === "scheduled-follow-up-funding-lineage" ||
      evidence.reason === "scheduled-follow-up-funding-unavailable")
  ) {
    const recovered = await recoverPreparedScheduledFollowUpFunding(scope);
    if (recovered.kind === "funding-deferred")
      return (
        scheduledFollowUpDeferral("funding", recovered.reason) ??
        scheduledFollowUpDeferral("prepared", recovered.reason) ??
        held
      );
    evidence = recovered;
  }
  if (evidence.kind !== "ready") return held;
  const exact = {
    ...scope,
    messageId: evidence.messageId,
    sourceKey: evidence.admission.sourceKey,
  };
  const selected = await automatedRecoveryTemplateService.prepare({
    shopId: scope.shopId,
    recoveryId: scope.recoveryId,
    stage: "FOLLOW_UP",
    policy: input.policy,
    conversationLanguageTag: input.conversationLanguageTag,
    mediaAttemptId: scope.attemptId,
  });
  if (selected.kind !== "prepared") {
    return scheduledFollowUpDeferral("preparation", selected.reason) ?? held;
  }
  // Exceptions are not proof of non-dispatch. Propagate them to the existing
  // worker/provider reconciliation owners rather than releasing or re-reserving
  // this already bound credit. A future invocation must re-inspect from scratch.
  const result =
    await outboundWhatsAppAdmissionService.resumeScheduledFollowUpTemplate({
      ...exact,
      template: {
        ...selected.send,
        to: scope.recipient,
        expectedControlRevision: scope.expectedControlRevision,
      },
    });
  if (result.kind === "suppressed") {
    const outcome = result.deliveryOutcome;
    const deferred =
      outcome?.providerDispatchState === "NOT_DISPATCHED" &&
      (outcome.stage === "final_permit" || outcome.stage === "moderation")
        ? scheduledFollowUpDeferral("prepared", outcome.reasonCode)
        : null;
    if (deferred) {
      // A refusal reason alone is never proof of non-dispatch.
      const current = await inspectPreparedScheduledFollowUp(exact);
      if (current.kind === "ready") return deferred;
    }
    return result;
  }
  const persisted =
    await outboundWhatsAppAdmissionService.findExistingAdmission(
      `recovery-outreach:${attempt.id}`,
    );
  finalization.requireConfirmedMessage(
    persisted,
    scope.conversationId,
    attempt.id,
  );
  if (persisted.id !== evidence.messageId)
    throw new Error("SCHEDULED_FOLLOW_UP_CONFIRMED_MESSAGE_IDENTITY_CHANGED");
  await finalization.finalizeConfirmedOutreach({
    recovery,
    attempt,
    admission: evidence.admission,
    message: persisted,
  });
  return { kind: "sent", attemptId: attempt.id } as const;
}
