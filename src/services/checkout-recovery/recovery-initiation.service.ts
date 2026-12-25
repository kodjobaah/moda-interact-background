import { buildCheckoutContactSnapshot } from "./recovery-contact.js";
import { isRecoveryErasurePending } from "../customer-erasure/recovery-fence.js";
import { holdForLifetimeDailyCap } from "../manual-recovery-approval.service.js";
import { configuredInitialPreparationDeferral } from "../platform-configuration/delivery-continuity.js";
import { readRecoveryExecutionPolicy } from "../platform-configuration/consumers.js";
import {
  isRecoverableInitialPreparation,
  isOriginalInitialPreparationOutcome,
} from "../../domain/initial-preparation-deferral.js";
import {
  isResumableInitialFundingHold,
  isResumableUnpreparedInitialFundingHold,
} from "../../domain/deferred-initial-funding.js";
import {
  InitialMarketingDeferred,
  isRecipientRetryDeferral,
  type RecipientRetryWindow,
} from "../../domain/recovery-recipient-retry-window.js";
import { recoverySenderPoolService } from "../recovery-sender-pool/sender-pool.service.js";
import { Prisma } from "@prisma/client";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import type { RecoveryCheckoutSeed } from "../../events/checkout-events.js";
import type { RecoveryConsentCheckoutContext } from "./recovery-consent-merchant-notice.contracts.js";
import prisma from "../../lib/db.js";
import { recoveryShopifyCustomerService } from "./recovery-shopify-customer.service.js";
import { conversationService } from "../conversation.service.js";
import { conversationMessageService } from "../conversation.message.service.js";
import { outboundWhatsAppAdmissionService } from "../outbound-whatsapp-admission.service.js";
import { reconcileInitialNonDelivery } from "../recovery-delivery-compensation/initial-non-delivery.js";
import { recoveryDeliveryCompensationService } from "../recovery-delivery-compensation/reconcile.service.js";
import { isSynchronousRecipientFailure } from "../whatsapp-provider-rejection.js";
import { automatedRecoveryTemplateService } from "../recovery-template-integration/automated-recovery-template.service.js";
import {
  recoveryBillingService,
  type ConfirmedInitialOutreachSettlement,
  type ExistingInitialOutreachCredit,
  type RecoveryBillingAdmission,
  type RecoveryBillingService,
} from "../recovery-billing.service.js";
import { recoveryPolicyService } from "../recovery-policy.service.js";
import { recoveryOutreachAttemptService } from "../recovery-outreach-attempt.service.js";
import { findLatestRecovery } from "./latest-recovery.js";
import { isFailedRecoverySuccessor } from "./failed-recovery-resumption.service.js";
import {
  recoveryConsentAdmissionService,
  type RecoveryConsentAdmissionPort,
} from "./recovery-consent-admission.service.js";
import { admitInitialOutreach } from "../initial-outreach-gate.service.js";
import { RecoveryOutreachFinalizationService } from "./recovery-outreach-finalization.service.js";
import { canonicalizeRecoveryRecipient } from "./recovery-recipient-canonicalization.js";
import {
  recoveryRecipientSuppressionAdmissionService,
  type RecoveryRecipientSuppressionAdmissionService,
} from "./recovery-recipient-suppression-admission.service.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { initialOutreachDiagnostic } from "../outbound-whatsapp-admission/outbound-provider-failure.service.js";

const progressLogger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

export type InitialOutreachProgress =
  | {
      kind: "needs-preparation";
      recoveryId: string;
      outreachAttemptId: string | null;
      outboundMessageId: string | null;
    }
  | {
      kind: "reconciled";
      recoveryId: string;
      outreachAttemptId: string;
      outboundMessageId: string;
    }
  | {
      kind: "blocked";
      recoveryId: string;
      reason:
        | "pre-permit-refused"
        | "provider-rejected"
        | "recipient-unreachable"
        | "confirmed-non-delivery";
    }
  | {
      kind: "held";
      recoveryId: string;
      reason: "provider-outcome-unknown" | "lineage-conflict" | "credit-held";
      creditReason?: Extract<
        ConfirmedInitialOutreachSettlement | ExistingInitialOutreachCredit,
        { kind: "held" }
      >["reason"];
    };

type InitialOutreachCreditHoldReason = NonNullable<
  Extract<InitialOutreachProgress, { kind: "held" }>["creditReason"]
>;

export class InitialOutreachHeldError extends Error {
  constructor(
    readonly recoveryId: string,
    readonly reason: Extract<
      InitialOutreachProgress,
      { kind: "held" }
    >["reason"],
    readonly creditReason?: Extract<
      InitialOutreachProgress,
      { kind: "held" }
    >["creditReason"],
  ) {
    super(`Initial outreach is held for recovery ${recoveryId}: ${reason}`);
    this.name = "InitialOutreachHeldError";
  }
}

type Recovery = NonNullable<
  Awaited<ReturnType<typeof prisma.checkoutRecovery.findFirst>>
>;

interface RecoveryInitiationPorts {
  upsertRecovery: (
    event: RecoveryCheckoutSeed,
    generation: number,
    customerId?: string | null,
    verifiedRecipient?: string | null,
  ) => Promise<Recovery | null>;
  resolveRecipient: (event: RecoveryCheckoutSeed) => string;
  markRecoveryCapacityBlocked: (recoveryId: string) => Promise<unknown>;
  marketingWindow?: (
    recipient: string,
    now: Date,
  ) => Promise<RecipientRetryWindow>;
}

export type RecoveryAdmissionGate = () => Promise<boolean>;

/** Only the already accepted checkout seed is eligible for merchant notice context. */
export function noticeContextFromCheckout(
  event: RecoveryCheckoutSeed,
): RecoveryConsentCheckoutContext {
  const context: {
    customerName?: string;
    customerEmail?: string;
    checkoutTotal?: { amountDecimal: string; currency: string };
    lastActivityAt?: string;
  } = {};
  const name = [event.customer?.firstName, event.customer?.lastName]
    .filter((part): part is string => typeof part === "string" && !!part.trim())
    .join(" ");
  if (name) context.customerName = name;
  if (typeof event.customer?.email === "string")
    context.customerEmail = event.customer.email;
  if (
    typeof event.totalPrice === "string" &&
    typeof event.currency === "string"
  ) {
    context.checkoutTotal = {
      amountDecimal: event.totalPrice,
      currency: event.currency,
    };
  }
  // The current bounded Shopify GraphQL projection carries lineItems.nodes but
  // no pageInfo or completeness marker. A nonempty list can still be truncated,
  // so it is not sound to report its summed units as the full checkout count.
  // The shared formatter supports itemCount for callers with complete evidence.
  const observedAt = event.lastExternalActivityAt ?? event.detectedAt;
  if (typeof observedAt === "string") context.lastActivityAt = observedAt;
  // checkoutUrl, cartToken and checkoutToken are opaque, not merchant-visible references.
  return context;
}

export class RecoveryInitiationService {
  constructor(
    private readonly billingService: RecoveryBillingService = recoveryBillingService,
    private readonly finalizationService: RecoveryOutreachFinalizationService = new RecoveryOutreachFinalizationService(
      billingService,
    ),
    private readonly ports?: RecoveryInitiationPorts,
    private readonly suppressionAdmission: RecoveryRecipientSuppressionAdmissionService = recoveryRecipientSuppressionAdmissionService,
    private readonly consentAdmission: RecoveryConsentAdmissionPort = recoveryConsentAdmissionService,
    private readonly deliveryCompensation: Pick<
      typeof recoveryDeliveryCompensationService,
      "reconcileMessage"
    > = recoveryDeliveryCompensationService,
  ) {}

  async continueInitialOutreach(input: {
    shopId: string;
    recoveryId: string;
  }): Promise<InitialOutreachProgress> {
    let stage = "classification";
    let attemptId: string | undefined;
    let messageId: string | undefined;
    try {
      const recovery = await prisma.checkoutRecovery.findUnique({
        where: { id: input.recoveryId },
        select: { id: true, shopId: true, status: true },
      });
      const shop = await prisma.shop.findUnique({
        where: { id: input.shopId },
        select: { id: true, platform: true },
      });
      if (
        !recovery ||
        recovery.shopId !== input.shopId ||
        shop?.id !== input.shopId ||
        !["SHOPIFY", "WOOCOMMERCE"].includes(shop.platform)
      ) {
        return this.logProgressHold({
          recoveryId: input.recoveryId,
          shopId: input.shopId,
          reason: "lineage-conflict",
        });
      }

      const attempt = await prisma.recoveryOutreachAttempt.findFirst({
        where: { checkoutRecoveryId: recovery.id, sequence: 1 },
        select: {
          id: true,
          checkoutRecoveryId: true,
          sequence: true,
          trigger: true,
          status: true,
          sentAt: true,
          outboundMessageId: true,
          followUpDueAt: true,
        },
      });
      if (!attempt) {
        return {
          kind: "needs-preparation",
          recoveryId: recovery.id,
          outreachAttemptId: null,
          outboundMessageId: null,
        };
      }
      attemptId = attempt.id;
      if (
        attempt.checkoutRecoveryId !== recovery.id ||
        attempt.sequence !== 1 ||
        attempt.trigger !== "INITIAL"
      ) {
        return this.logProgressHold({
          recoveryId: recovery.id,
          shopId: input.shopId,
          outreachAttemptId: attempt.id,
          reason: "lineage-conflict",
        });
      }

      const identity = {
        shopId: input.shopId,
        recoveryId: recovery.id,
        outreachAttemptId: attempt.id,
      };
      const progress =
        await outboundWhatsAppAdmissionService.inspectInitialOutreachAdmission(
          identity,
        );
      if (progress.kind === "held") {
        return this.logProgressHold({
          recoveryId: recovery.id,
          shopId: input.shopId,
          outreachAttemptId: attempt.id,
          reason: progress.reason,
        });
      }
      if (progress.kind === "failed") {
        messageId = progress.message.id;
        if (progress.disposition === "confirmed-non-delivery") {
          stage = "delivery_failure_compensation";
          await reconcileInitialNonDelivery(
            progress,
            this.deliveryCompensation,
          );
        }
        return this.logProgressBlocked({
          recoveryId: recovery.id,
          shopId: input.shopId,
          outreachAttemptId: attempt.id,
          reason: progress.disposition,
        });
      }
      if (progress.kind === "absent" || progress.kind === "prepared") {
        messageId =
          progress.kind === "prepared" ? progress.message.id : undefined;
        stage = "credit_revalidation";
        const credit =
          await this.billingService.revalidateExistingInitialOutreach({
            ...identity,
            outboundMessageId:
              progress.kind === "prepared" ? progress.message.id : null,
          });
        if (
          credit.kind === "held" &&
          !(progress.kind === "prepared"
            ? isResumableInitialFundingHold(credit.reason)
            : isResumableUnpreparedInitialFundingHold(credit.reason))
        ) {
          return this.logProgressHold({
            recoveryId: recovery.id,
            shopId: input.shopId,
            outreachAttemptId: attempt.id,
            ...(messageId ? { outboundMessageId: messageId } : {}),
            reason: "credit-held",
            creditReason: credit.reason,
          });
        }
        if (progress.kind === "prepared" && credit.kind === "absent") {
          return this.logProgressHold({
            recoveryId: recovery.id,
            shopId: input.shopId,
            outreachAttemptId: attempt.id,
            outboundMessageId: progress.message.id,
            reason: "credit-held",
            creditReason: "lineage-conflict",
          });
        }
        return {
          kind: "needs-preparation",
          recoveryId: recovery.id,
          outreachAttemptId: attempt.id,
          outboundMessageId: messageId ?? null,
        };
      }

      messageId = progress.message.id;
      stage = "finalization";
      const alreadyFinalized =
        attempt.outboundMessageId === progress.message.id &&
        attempt.sentAt?.getTime() === progress.message.sentAt.getTime();
      const policy = alreadyFinalized
        ? undefined
        : await recoveryPolicyService.resolve(recovery.shopId);
      const finalized =
        await this.finalizationService.finalizeConfirmedInitialOutreach({
          recovery,
          attempt,
          message: progress.message,
          ...(policy ? { policy } : {}),
        });
      if (finalized.kind === "held") {
        return this.logProgressHold({
          recoveryId: recovery.id,
          shopId: input.shopId,
          outreachAttemptId: attempt.id,
          outboundMessageId: progress.message.id,
          reason:
            finalized.reason === "lineage-conflict"
              ? "lineage-conflict"
              : "credit-held",
          creditReason: finalized.reason,
        });
      }
      return {
        kind: "reconciled",
        recoveryId: recovery.id,
        outreachAttemptId: attempt.id,
        outboundMessageId: progress.message.id,
      };
    } catch (error) {
      this.logProgressFailure({
        shopId: input.shopId,
        recoveryId: input.recoveryId,
        ...(attemptId ? { outreachAttemptId: attemptId } : {}),
        ...(messageId ? { outboundMessageId: messageId } : {}),
        stage,
        error,
      });
      throw error;
    }
  }

  private logProgressHold(input: {
    shopId: string;
    recoveryId: string;
    outreachAttemptId?: string;
    outboundMessageId?: string;
    reason: "provider-outcome-unknown" | "lineage-conflict" | "credit-held";
    creditReason?: InitialOutreachCreditHoldReason;
  }): InitialOutreachProgress {
    this.logProgressOutcome("recovery.initial_outreach.progress.held", input);
    return {
      kind: "held",
      recoveryId: input.recoveryId,
      reason: input.reason,
      ...(input.creditReason ? { creditReason: input.creditReason } : {}),
    };
  }

  private logProgressBlocked(input: {
    shopId: string;
    recoveryId: string;
    outreachAttemptId: string;
    reason:
      | "pre-permit-refused"
      | "provider-rejected"
      | "recipient-unreachable"
      | "confirmed-non-delivery";
  }): InitialOutreachProgress {
    this.logProgressOutcome(
      "recovery.initial_outreach.progress.blocked",
      input,
    );
    return {
      kind: "blocked",
      recoveryId: input.recoveryId,
      reason: input.reason,
    };
  }

  private logProgressOutcome(
    event: string,
    input: Record<string, unknown>,
  ): void {
    try {
      progressLogger.warn(event, input);
    } catch {
      // Logging cannot change a held or blocked business outcome.
    }
  }

  private logProgressFailure(input: {
    shopId: string;
    recoveryId: string;
    outreachAttemptId?: string;
    outboundMessageId?: string;
    stage: string;
    error: unknown;
  }): void {
    try {
      const { error: source, ...context } = input;
      progressLogger.error("recovery.initial_outreach.progress.failed", {
        ...context,
        sourceError: initialOutreachDiagnostic(source),
      });
    } catch {
      // Preserve the actual continuation exception if the logging sink fails.
    }
  }

  async upsertRecovery(
    event: RecoveryCheckoutSeed,
    generation = 1,
    customerId: string | null = null,
    verifiedRecipient: string | null = null,
  ) {
    const shop = await prisma.shop.findUniqueOrThrow({
      where: { domain: event.shop },
      select: { id: true },
    });
    try {
      return await prisma.$transaction(async (tx) => {
        if (await isRecoveryErasurePending(tx, shop.id, "SHOPIFY", customerId))
          return null;
        if (
          customerId &&
          !(await tx.customer.findFirst({
            where: { id: customerId, shopId: shop.id },
            select: { id: true },
          }))
        )
          return null;
        return tx.checkoutRecovery.create({
          data: {
            shopId: shop.id,
            ...(customerId ? { customerId } : {}),
            checkoutToken: event.checkoutToken,
            cartToken: event.cartToken,
            status: "DETECTED",
            generation,
            currency: event.currency,
            totalPrice: event.totalPrice !== null ? event.totalPrice : null,
            checkoutUrl: event.checkoutUrl,
            lineItems: event.lineItems,
            checkoutContactSnapshot: buildCheckoutContactSnapshot(
              event.customer,
              verifiedRecipient,
            ),
            detectedAt: new Date(event.detectedAt),
            lastExternalActivityAt: new Date(
              event.lastExternalActivityAt ?? event.detectedAt,
            ),
            completedAt:
              event.completedAt !== null ? new Date(event.completedAt) : null,
          },
        });
      });
    } catch (error) {
      if (!isUniqueConflict(error)) throw error;
      return findLatestRecovery(shop.id, event.checkoutToken);
    }
  }

  async attachCustomer(recoveryId: string, customerId: string) {
    return prisma.checkoutRecovery.updateMany({
      where: { id: recoveryId, status: "DETECTED" },
      data: { customerId },
    });
  }

  resolveRecipient(event: RecoveryCheckoutSeed): string {
    if (event.customer.phone) return event.customer.phone;
    if (
      process.env.NODE_ENV !== "development" &&
      process.env.NODE_ENV !== "test"
    ) {
      throw new Error(
        "TEST_WHATSAPP_RECIPIENT is only available in development or test",
      );
    }
    const testRecipient = process.env.TEST_WHATSAPP_RECIPIENT;
    if (!testRecipient) {
      throw new Error(
        "No customer phone and TEST_WHATSAPP_RECIPIENT is not configured",
      );
    }
    return testRecipient;
  }

  async markRecoveryMessageSent(recoveryId: string) {
    return prisma.checkoutRecovery.updateMany({
      where: { id: recoveryId, status: "DETECTED" },
      data: {
        status: "MESSAGE_SENT",
        messageSentAt: new Date(),
        admissionBlockedAt: null,
        admissionBlockReason: null,
      },
    });
  }

  async markRecoveryCapacityBlocked(
    recoveryId: string,
    blockedAt = new Date(),
  ) {
    return prisma.checkoutRecovery.updateMany({
      where: {
        id: recoveryId,
        status: "DETECTED",
        admissionBlockReason: null,
      },
      data: {
        admissionBlockedAt: blockedAt,
        admissionBlockReason: "RECOVERY_CAPACITY_EXHAUSTED",
      },
    });
  }

  async handleCheckoutCreated(
    event: RecoveryCheckoutSeed,
    generation = 1,
    resolvedRecipient?: string,
    suppressionWakeupTrigger?: string,
    admissionGate?: RecoveryAdmissionGate,
    resolvedCustomerId?: string,
  ) {
    // Verify native Shopify permission BEFORE the first CheckoutRecovery INSERT.
    // The candidate worker has already checked the checkout/order lifecycle under
    // its checkout lock. Direct initiation must also reject completed checkouts.
    if (event.completedAt) return null;
    const shop = await prisma.shop.findUniqueOrThrow({
      where: { domain: event.shop },
      select: { id: true },
    });
    const previous = await findLatestRecovery(shop.id, event.checkoutToken);
    const resumedSuccessor =
      previous?.status === "CANCELLED" &&
      (await isFailedRecoverySuccessor(
        prisma,
        previous,
        generation,
        new Date(event.lastExternalActivityAt ?? event.detectedAt),
      ));
    if (previous && !resumedSuccessor) {
      if (previous.status === "CANCELLED") return null;
      const progress = await this.continueInitialOutreach({
        shopId: shop.id,
        recoveryId: previous.id,
      });
      if (progress.kind === "held") {
        throw new InitialOutreachHeldError(
          progress.recoveryId,
          progress.reason,
          progress.creditReason,
        );
      }
      if (progress.kind === "reconciled" || progress.kind === "blocked")
        return previous;
    }
    const noticeContext = noticeContextFromCheckout(event);
    const requiresAdmission =
      !previous ||
      resumedSuccessor ||
      previous.status === "DETECTED" ||
      previous.status === "EXPIRED";
    let customer:
      | Awaited<ReturnType<typeof recoveryShopifyCustomerService.resolve>>
      | undefined;
    let recipient: string | null = null;
    if (requiresAdmission) {
      customer = resolvedCustomerId
        ? await prisma.customer.findFirst({
            where: { id: resolvedCustomerId, shopId: shop.id },
          })
        : await recoveryShopifyCustomerService.resolve(event, shop.id);
      let sourceRecipient = resolvedRecipient ?? event.customer?.phone;
      if (!sourceRecipient) {
        // Do not fall back to a test-only recipient for real customer consent.
        sourceRecipient = null;
      }
      recipient = canonicalizeRecoveryRecipient(sourceRecipient);
      const identity = customer?.id ?? previous?.customerId ?? null;
      const permitted = previous
        ? await this.consentAdmission.evaluateReentry({
            shopId: shop.id,
            checkoutToken: event.checkoutToken,
            noticeContext,
            customerId: identity,
            recipient,
          })
        : await this.consentAdmission.evaluateFirst({
            shopId: shop.id,
            checkoutToken: event.checkoutToken,
            noticeContext,
            customerId: identity,
            shopifyCustomerId: event.customer?.shopifyCustomerId ?? null,
            recipient,
          });
      if (!permitted) return null;

      if (!previous && recipient) {
        // Temporary provider reachability is distinct from consent. Do not leave
        // a DETECTED row waiting for reachability on first admission.
        const initialSuppression = await this.suppressionAdmission.evaluate(
          shop.id,
          recipient,
        );
        if (initialSuppression.kind === "suppressed") return null;
      }
    }

    let recovery = await this.ports!.upsertRecovery(
      event,
      generation,
      customer?.id ?? previous?.customerId ?? null,
      recipient,
    );
    if (!recovery) return null;

    if (customer === undefined)
      customer = resolvedCustomerId
        ? await prisma.customer.findFirst({
            where: { id: resolvedCustomerId, shopId: shop.id },
          })
        : await recoveryShopifyCustomerService.resolve(event, shop.id);
    if (customer && recovery.customerId !== customer.id) {
      recovery = await prisma.checkoutRecovery.update({
        where: { id: recovery.id },
        data: { customerId: customer.id },
      });
    }

    if (recovery.status !== "DETECTED") {
      if (recovery.status === "MESSAGE_SENT" || recovery.status === "ENGAGED") {
        await this.finalizationService.ensureScheduledInitialFollowUp(
          recovery.id,
        );
      }
      return recovery;
    }

    const policy = await recoveryPolicyService.resolve(recovery.shopId);
    recipient ??= canonicalizeRecoveryRecipient(
      resolvedRecipient ?? this.ports!.resolveRecipient(event),
    );
    if (!recipient) {
      await this.consentAdmission.notifyMissingRecipient({
        shopId: recovery.shopId,
        checkoutToken: event.checkoutToken,
        noticeContext,
      });
      return recovery;
    }
    // First-send re-entries (including legacy DETECTED and capacity/suppression
    // wakeups) use current stored CustomerPhone permission, never Shopify GraphQL.
    // Also close the gap between a new checkout's remote read and its row insert.
    const currentlyAllowed = await this.consentAdmission.evaluateReentry({
      shopId: recovery.shopId,
      checkoutToken: event.checkoutToken,
      noticeContext,
      customerId: customer?.id ?? recovery.customerId,
      recipient,
    });
    if (!currentlyAllowed) return recovery;
    const suppression = await this.suppressionAdmission.evaluate(
      recovery.shopId,
      recipient,
    );
    if (suppression.kind === "suppressed") {
      await this.suppressionAdmission.deferDetectedRecovery(
        recovery.id,
        recovery.shopId,
        suppression.until,
        suppressionWakeupTrigger,
      );
      return recovery;
    }
    if (recovery.admissionBlockReason === "WHATSAPP_RECIPIENT_SUPPRESSED") {
      await this.suppressionAdmission.clearDetectedSuppression(recovery.id);
    }

    if (admissionGate && !(await admissionGate())) return recovery;

    // The attempt identity is required by BG016's fresh, attempt-bound price
    // preflight. Creating this row does not reserve capacity or permit a send.
    const attempt = await recoveryOutreachAttemptService.getOrCreate({
      recoveryId: recovery.id,
      sequence: 1,
      policy,
      recipient,
    });

    const initialScope = {
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      outreachAttemptId: attempt.id,
    };
    const admissionProgress =
      await outboundWhatsAppAdmissionService.inspectInitialOutreachAdmission(
        initialScope,
      );
    if (admissionProgress.kind === "confirmed") {
      const finalized =
        await this.finalizationService.finalizeConfirmedInitialOutreach({
          recovery,
          attempt,
          message: admissionProgress.message,
          policy,
        });
      if (finalized.kind === "held") {
        throw new InitialOutreachHeldError(
          recovery.id,
          finalized.reason === "lineage-conflict"
            ? "lineage-conflict"
            : "credit-held",
          finalized.reason,
        );
      }
      return recovery;
    }
    if (admissionProgress.kind === "held") {
      throw new InitialOutreachHeldError(recovery.id, admissionProgress.reason);
    }
    if (admissionProgress.kind === "failed") {
      if (admissionProgress.disposition === "confirmed-non-delivery") {
        await reconcileInitialNonDelivery(
          admissionProgress,
          this.deliveryCompensation,
        );
      }
      return recovery;
    }

    if (
      this.ports?.marketingWindow &&
      (admissionGate || suppressionWakeupTrigger)
    ) {
      const now = new Date();
      const window = await this.ports.marketingWindow(attempt.recipient, now);
      if (window.kind === "held")
        throw new InitialMarketingDeferred(window, now);
    }

    if ((await admitInitialOutreach(initialScope)) !== "admitted") return recovery;

    const conversation =
      await conversationService.getOrCreateRecoveryConversation(
        recovery.id,
        event.internationalContext,
      );

    const sender = await recoverySenderPoolService.allocate({
      conversationId: conversation.id,
      canonicalRecipient: attempt.recipient,
      initialAttemptId: attempt.id,
    });
    if (sender.kind !== "assigned") {
      progressLogger.info("whatsapp.sender_pool.allocation_outcome", {
        shopId: recovery.shopId,
        recoveryId: recovery.id,
        conversationId: conversation.id,
        outreachAttemptId: attempt.id,
        kind: sender.kind,
        reason: sender.reason,
      });
      return recovery;
    }
    progressLogger.info("whatsapp.sender_pool.allocation_outcome", {
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      conversationId: conversation.id,
      outreachAttemptId: attempt.id,
      kind: sender.kind,
      routeId: sender.sender.routeId,
      threadId: sender.sender.threadId,
      providerPhoneNumberId: sender.sender.providerPhoneNumberId,
      providerAccountId: sender.sender.providerAccountId,
    });

    const retainedCredit =
      await this.billingService.revalidateExistingInitialOutreach({
        ...initialScope,
        outboundMessageId:
          admissionProgress.kind === "prepared"
            ? admissionProgress.message.id
            : null,
      });
    if (
      (retainedCredit.kind === "held" &&
        !(admissionProgress.kind === "prepared"
          ? isResumableInitialFundingHold(retainedCredit.reason)
          : isResumableUnpreparedInitialFundingHold(retainedCredit.reason))) ||
      (admissionProgress.kind === "prepared" &&
        retainedCredit.kind === "absent")
    ) {
      const creditReason =
        retainedCredit.kind === "held"
          ? retainedCredit.reason
          : "lineage-conflict";
      throw new InitialOutreachHeldError(
        recovery.id,
        "credit-held",
        creditReason,
      );
    }

    // Classify durable outbound progress before optional offer/template work.
    // New billing admission still waits until approved content is prepared.
    const selected = await automatedRecoveryTemplateService.prepare({
      shopId: recovery.shopId,
      recoveryId: recovery.id,
      stage: "INITIAL",
      policy,
      conversationLanguageTag: null,
      outreachAttemptId: attempt.id,
      customerFirstName: event.customer.firstName,
    });
    if (
      selected.kind === "prepared" ||
      selected.reason === "OUTREACH_EVALUATION_DENIED"
    ) {
      await recoveryOutreachAttemptService.recordInitialPreparationDenial({
        shopId: recovery.shopId,
        recoveryId: recovery.id,
        outreachAttemptId: attempt.id,
        denied: selected.kind !== "prepared",
      });
    }
    if (selected.kind !== "prepared") {
      const willDefer = isRecoverableInitialPreparation(selected.reason);
      progressLogger.warn("recovery.initial_outreach.preparation_stopped", {
        shopId: recovery.shopId,
        recoveryId: recovery.id,
        outreachAttemptId: attempt.id,
        reason: selected.reason,
        outcome: willDefer ? "deferred" : "blocked",
        dispatchedByThisRun: false,
      });
      if (willDefer) {
        throw await configuredInitialPreparationDeferral(selected.reason);
      }
      return recovery;
    }

    let billingAdmission: RecoveryBillingAdmission;
    if (retainedCredit.kind === "admitted") {
      billingAdmission = retainedCredit.admission;
    } else {
      const billing =
        admissionProgress.kind === "prepared"
          ? await this.billingService.resumePreparedInitialOutreach({
              ...initialScope,
              outboundMessageId: admissionProgress.message.id,
            })
          : retainedCredit.kind === "held"
            ? await this.billingService.resumeUnpreparedInitialOutreach(
                initialScope,
              )
            : await this.billingService.admit(initialScope);
      if (billing.kind === "blocked") {
        if (billing.reason === "daily-lifetime-cap-reached") {
          await holdForLifetimeDailyCap(initialScope);
          return recovery;
        }
        if (
          admissionProgress.kind === "prepared" ||
          retainedCredit.kind === "held"
        )
          throw new InitialMarketingDeferred(
            { kind: "held", reason: "initial-funding-deferred" },
            new Date(),
          );
        if (billing.reason === "capacity-exhausted") {
          await this.ports!.markRecoveryCapacityBlocked(recovery.id);
          await recoveryOutreachAttemptService.markStatus(
            attempt.id,
            "CAPACITY_BLOCKED",
          );
        }
        return recovery;
      }
      billingAdmission = billing.admission;
    }

    const content = conversationMessageService.buildRecoveryTemplateDescriptor({
      purpose: selected.prepared.purpose,
      templateName: selected.prepared.providerTemplateName,
      canonicalLanguageTag: selected.prepared.canonicalLanguageTag,
      providerLanguageCode: selected.prepared.providerLanguageCode,
    });

    // Narrow the first-send window once more before provider admission. This
    // stored-only check does not substitute for BACKGROUND-004's final SQL fence.
    const finalConsentAllowed = await this.consentAdmission.evaluateReentry({
      shopId: recovery.shopId,
      checkoutToken: event.checkoutToken,
      noticeContext,
      customerId: customer?.id ?? recovery.customerId,
      recipient: attempt.recipient,
    });
    if (!finalConsentAllowed) {
      await this.billingService.releaseBeforeProvider(billingAdmission);
      await recoveryOutreachAttemptService.markStatus(attempt.id, "FAILED", {
        failureCode: "CONSENT_BLOCKED",
      });
      return recovery;
    }

    let result;
    try {
      // A prepared or reactivated action must retain its canonical funding
      // identity. The ordinary revalidator may release and choose a new source.
      const revalidated =
        admissionProgress.kind === "prepared" || retainedCredit.kind === "held"
          ? await this.billingService
              .revalidateExistingInitialOutreach({
                ...initialScope,
                outboundMessageId:
                  admissionProgress.kind === "prepared"
                    ? admissionProgress.message.id
                    : null,
              })
              .then((checked) => {
                if (
                  checked.kind !== "admitted" ||
                  checked.admission.sourceKey !== billingAdmission.sourceKey
                )
                  throw new InitialMarketingDeferred(
                    { kind: "held", reason: "initial-funding-deferred" },
                    new Date(),
                  );
                return {
                  kind: "admitted" as const,
                  admission: checked.admission,
                };
              })
          : await this.billingService.revalidateBeforeProvider({
              admission: billingAdmission,
              recoveryId: recovery.id,
              outreachAttemptId: attempt.id,
            });
      if (revalidated.kind === "blocked") {
        await recoveryOutreachAttemptService.markStatus(
          attempt.id,
          "CAPACITY_BLOCKED",
          {
            failureCode: revalidated.reason,
          },
        );
        return recovery;
      }
      billingAdmission = revalidated.admission;
      if (selected.admissionToken) {
        const offerAdmissionValid =
          await automatedRecoveryTemplateService.validateAdmission(
            selected.admissionToken,
            AbortSignal.timeout(
              (await readRecoveryExecutionPolicy())
                .outreachRevalidationTimeoutMs,
            ),
          );
        if (!offerAdmissionValid) {
          // No provider permit has been requested. Keep the exact reservation
          // for the same logical initial, rather than leaving a released
          // reservation that the existing preflight cannot resume.
          throw await configuredInitialPreparationDeferral(
            "OFFER_SOURCE_CHANGED_BEFORE_PERMIT",
          );
        }
      }
      const templateInput = {
        conversationId: conversation.id,
        idempotencyKey: `recovery-outreach:${attempt.id}`,
        recoveryCreditSourceKey: billingAdmission.sourceKey,
        senderType: "AUTOMATION" as const,
        content,
        to: attempt.recipient,
        ...selected.send,
      };
      if (admissionProgress.kind === "prepared") {
        result = await outboundWhatsAppAdmissionService.resumeInitialTemplate({
          ...initialScope,
          messageId: admissionProgress.message.id,
          recoveryCreditSourceKey: billingAdmission.sourceKey,
          template: { ...selected.send, to: attempt.recipient },
        });
      } else {
        const admission = await outboundWhatsAppAdmissionService.reserve({
          ...templateInput,
          shopId: recovery.shopId,
          initialOutreach: initialScope,
        });
        result =
          admission.kind === "admitted"
            ? await outboundWhatsAppAdmissionService.resumeInitialTemplate({
                ...initialScope,
                messageId: admission.messageId,
                recoveryCreditSourceKey: billingAdmission.sourceKey,
                template: { ...selected.send, to: attempt.recipient },
              })
            : admission;
      }
    } catch (error) {
      if (isSynchronousRecipientFailure(error)) {
        throw error;
      }
      try {
        const afterError =
          await outboundWhatsAppAdmissionService.inspectInitialOutreachAdmission(
            initialScope,
          );
        if (afterError.kind === "held") {
          this.logProgressHold({
            recoveryId: recovery.id,
            shopId: recovery.shopId,
            outreachAttemptId: attempt.id,
            reason: afterError.reason,
          });
        }
      } catch {
        // Retain the original sender exception; a later explicit retry reclassifies durable state.
      }
      throw error;
    }

    if (result.kind === "suppressed") {
      if (isOriginalInitialPreparationOutcome(result, attempt.id)) {
        // A pre-provider refusal describes this invocation, not every concurrent
        // send. Never release funding or reopen a terminal attempt on this evidence.
        const progress =
          await outboundWhatsAppAdmissionService.inspectInitialOutreachAdmission(
            initialScope,
          );
        if (progress.kind !== "prepared") {
          throw new InitialOutreachHeldError(
            recovery.id,
            progress.kind === "held"
              ? progress.reason
              : "provider-outcome-unknown",
          );
        }
        throw await configuredInitialPreparationDeferral(result.reason);
      }
      // Preserve the prepared message and usage identity. A confirmed cooldown
      // releases its unused funding inside the final SQL permit transaction.
      if (isRecipientRetryDeferral(result.reason)) {
        throw new InitialMarketingDeferred(
          { kind: "held", reason: result.reason },
          new Date(),
        );
      }
      if (result.reason === "duplicate") {
        const existing =
          await outboundWhatsAppAdmissionService.findExistingAdmission(
            `recovery-outreach:${attempt.id}`,
          );
        if (
          existing?.status === "SENT" ||
          existing?.status === "DELIVERED" ||
          existing?.status === "READ"
        ) {
          this.finalizationService.requireConfirmedMessage(
            existing,
            conversation.id,
            attempt.id,
          );
          const finalized =
            await this.finalizationService.finalizeConfirmedInitialOutreach({
              recovery,
              attempt,
              message: existing,
              policy,
            });
          if (finalized.kind === "held")
            throw new InitialOutreachHeldError(
              recovery.id,
              finalized.reason === "lineage-conflict"
                ? "lineage-conflict"
                : "credit-held",
              finalized.reason,
            );
          return recovery;
        }
        if (existing?.status === "PENDING") {
          throw new Error(
            `Recovery outreach send is still pending for attempt ${attempt.id}`,
          );
        }
        if (existing?.status === "FAILED") {
          const failure =
            await outboundWhatsAppAdmissionService.inspectInitialOutreachAdmission(
              initialScope,
            );
          if (
            failure.kind === "failed" &&
            failure.disposition === "confirmed-non-delivery"
          ) {
            await reconcileInitialNonDelivery(
              failure,
              this.deliveryCompensation,
            );
            return recovery;
          }
          if (existing.sentAt || failure.kind !== "failed") {
            throw new InitialOutreachHeldError(
              recovery.id,
              failure.kind === "held"
                ? failure.reason
                : "provider-outcome-unknown",
            );
          }
          // Synchronous 131026 remains a consumed attempt after the hard-limit
          // usage row is corrected; do not overwrite its terminal evidence.
          await this.billingService.releaseBeforeProvider(billingAdmission);
          return recovery;
        }
        if (!existing) {
          throw new Error(
            `Recovery outreach admission has no durable message for attempt ${attempt.id}`,
          );
        }
      }
      await this.billingService.releaseBeforeProvider(billingAdmission);
      // The final send boundary may already have closed and linked a durable
      // refusal. Preserve that authoritative disposition for replay and repair.
      const updated =
        await recoveryOutreachAttemptService.markInitialFailureIfOpen({
          ...initialScope,
          reason: result.reason,
        });
      this.logProgressOutcome("recovery.initial_outreach.send_refused", {
        ...initialScope,
        reason: result.reason,
        attemptFailureWritten: updated.count === 1,
      });
      return recovery;
    }

    const persistedMessage =
      await outboundWhatsAppAdmissionService.findExistingAdmission(
        `recovery-outreach:${attempt.id}`,
      );
    // A FAILED webhook can win the race with the initial send's finalization.
    if (persistedMessage?.status === "FAILED") {
      const failure =
        await outboundWhatsAppAdmissionService.inspectInitialOutreachAdmission(
          initialScope,
        );
      if (
        failure.kind === "failed" &&
        failure.disposition === "confirmed-non-delivery"
      ) {
        await reconcileInitialNonDelivery(failure, this.deliveryCompensation);
        return recovery;
      }
    }
    this.finalizationService.requireConfirmedMessage(
      persistedMessage,
      conversation.id,
      attempt.id,
    );
    const finalized =
      await this.finalizationService.finalizeConfirmedInitialOutreach({
        recovery,
        attempt,
        message: persistedMessage,
        policy,
      });
    if (finalized.kind === "held")
      throw new InitialOutreachHeldError(
        recovery.id,
        finalized.reason === "lineage-conflict"
          ? "lineage-conflict"
          : "credit-held",
        finalized.reason,
      );
    return recovery;
  }
}

function isUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}
