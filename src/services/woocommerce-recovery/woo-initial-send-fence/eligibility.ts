import type { Prisma } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { initialOutreachDiagnostic } from "../../outbound-whatsapp-admission/outbound-provider-failure.service.js";
import {
  isCheckoutRecoveryWithinLifetime,
  parseCheckoutRecoveryLifetimeDays,
} from "../../recovery-lifetime/checkout-recovery-lifetime.js";
import type {
  FinalTemplateEligibility,
  FinalTemplateIdentity,
} from "../../recovery-template-integration/final-template-registration.service.js";
import type {
  WooInitialFinalPermitInput,
  WooInitialSuppression,
} from "./types.js";

type Eligibility =
  | { kind: "ready"; registration: FinalTemplateIdentity }
  | WooInitialSuppression;

/** Recheck the runtime lifetime policy and provider registration under the owner locks. */
export async function checkWooInitialEligibility(
  tx: Prisma.TransactionClient,
  input: WooInitialFinalPermitInput,
  lastExternalActivityAt: Date,
  logger: StructuredLogger,
  checkTemplate: FinalTemplateEligibility,
  clock: () => Date,
): Promise<Eligibility> {
  const policyRows = await tx.$queryRawUnsafe<
    Array<{ checkoutRecoveryLifetimeDays: unknown }>
  >(`
        SELECT "checkoutRecoveryLifetimeDays"
        FROM public."BackgroundRuntimeConfig"
        WHERE "id"='default' FOR SHARE`);
  if (policyRows.length !== 1) {
    logger.warn("woocommerce.recovery.initial.lifetime_policy.unavailable", {
      shopId: input.shopId,
      recoveryId: input.recoveryId,
      reason: "missing",
    });
    return {
      kind: "suppressed",
      reason: "checkout-lifetime-policy-unavailable",
    };
  }
  let checkoutRecoveryLifetimeDays: number;
  try {
    checkoutRecoveryLifetimeDays = parseCheckoutRecoveryLifetimeDays(
      policyRows[0]!.checkoutRecoveryLifetimeDays,
    );
  } catch (error) {
    logger.warn("woocommerce.recovery.initial.lifetime_policy.unavailable", {
      shopId: input.shopId,
      recoveryId: input.recoveryId,
      reason: "invalid",
      stage: "lifetime_policy",
      sourceError: initialOutreachDiagnostic(error),
    });
    return {
      kind: "suppressed",
      reason: "checkout-lifetime-policy-unavailable",
    };
  }
  if (
    !isCheckoutRecoveryWithinLifetime({
      lastExternalActivityAt,
      now: clock(),
      checkoutRecoveryLifetimeDays,
    })
  )
    return {
      kind: "suppressed",
      reason: "woo-recovery-lifetime-elapsed",
    };

  const registration = input.templateRegistration;
  if (
    !registration ||
    registration.shopId !== input.shopId ||
    registration.providerTemplateName !== input.templateName ||
    registration.providerLanguageCode !== input.languageCode
  ) {
    return {
      kind: "suppressed",
      reason: "TEMPLATE_REGISTRATION_UNAVAILABLE",
    };
  }
  const denied = await checkTemplate(
    tx,
    registration,
    new Date(),
    ...(registration.commonLayout
      ? [
          {
            conversationId: input.conversationId,
            recoveryId: input.recoveryId,
            ...(registration.outreachComposite
              ? {
                  attemptId: input.attemptId,
                  recipient: input.recipient,
                  actor: "AUTOMATION" as const,
                }
              : {}),
            ...(input.templateParameters
              ? { parameters: input.templateParameters }
              : {}),
          },
        ]
      : []),
  );
  if (denied) return { kind: "suppressed", reason: denied };
  return { kind: "ready", registration };
}
