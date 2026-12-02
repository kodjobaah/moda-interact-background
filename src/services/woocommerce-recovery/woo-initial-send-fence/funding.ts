import type { Prisma } from "@prisma/client";
import {
  hasDeferredOrExpiredInitialCredit,
  hasExactInitialCredit,
} from "../../recovery-conversation/outbound-send-fence.service.js";
import type {
  WooInitialFinalPermitInput,
  WooInitialSuppression,
} from "./types.js";

/** Preserve the exact WooCommerce initial credit proof before retry/sender admission. */
export async function checkWooInitialFunding(
  tx: Prisma.TransactionClient,
  input: WooInitialFinalPermitInput,
  clock: () => Date,
  readNow: () => Date,
): Promise<WooInitialSuppression | null> {
  if (
    !(await hasExactInitialCredit(tx, {
      shopId: input.shopId,
      idempotencyKey: input.idempotencyKey,
      sourceKey: input.recoveryCreditSourceKey,
      allowPaid: false,
      clock,
    }))
  ) {
    const deferred = await hasDeferredOrExpiredInitialCredit(tx, {
      shopId: input.shopId,
      idempotencyKey: input.idempotencyKey,
      sourceKey: input.recoveryCreditSourceKey,
      now: readNow(),
    });
    return {
      kind: "suppressed",
      reason: deferred
        ? "initial-funding-deferred"
        : "woo-recovery-credit-not-reserved",
    };
  }
  return null;
}
