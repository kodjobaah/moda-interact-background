import type { InitialOutreachAdmissionLookup } from "../outbound-whatsapp-admission/outbound-whatsapp-admission.types.js";
import type { RecoveryDeliveryCompensationService } from "./reconcile.service.js";

export type ConfirmedInitialNonDelivery = Extract<
  InitialOutreachAdmissionLookup,
  { disposition: "confirmed-non-delivery" }
>;

/** A confirmed negative provider receipt belongs to the existing compensation
 * owner, not to the pre-provider reservation release path. Do not backfill
 * historical failures whose automated usage was already removed. */
export async function reconcileInitialNonDelivery(
  progress: ConfirmedInitialNonDelivery,
  compensation: Pick<RecoveryDeliveryCompensationService, "reconcileMessage">,
): Promise<void> {
  if (!progress.reconciliationRequired) return;
  const outcome = await compensation.reconcileMessage(progress.message.id);
  if (
    outcome === "not-terminal" ||
    outcome === "not-recovery" ||
    outcome === "purchased-compensation-required"
  ) {
    throw new Error(
      `Confirmed initial delivery failure compensation unresolved: ${outcome}`,
    );
  }
}
