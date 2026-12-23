import { isInitialRetryId } from "../../domain/recovery-outreach-identity.js";
import { readDispatchSenderSnapshot } from "../recovery-sender-pool/dispatch-sender.js";
import { initialOutreachDiagnostic } from "../outbound-whatsapp-admission/outbound-provider-failure.service.js";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { canonicalWhatsAppSender } from "../whatsapp-contact-opt-out/phone.js";
import { hasLocalNoContact } from "../whatsapp-contact-opt-out/local-no-contact.js";
import { matchesInitialCreditSourceKey } from "../recovery-conversation/outbound-send-fence/funding.js";
import { confirmCurrentWooConsent } from "./woo-recovery-admission-evidence.js";
import prisma from "../../lib/db.js";
import {
  checkFinalTemplateRegistration,
  type FinalTemplateEligibility,
} from "../recovery-template-integration/final-template-registration.service.js";
import { lockWooInitialScope } from "./woo-initial-send-fence/locked-scope.js";
import { checkWooInitialEligibility } from "./woo-initial-send-fence/eligibility.js";
import { checkWooInitialFunding } from "./woo-initial-send-fence/funding.js";
import { checkWooInitialRecipient } from "./woo-initial-send-fence/recipient-admission.js";
import {
  checkWooInitialDispatchKey,
  persistWooInitialPermit,
} from "./woo-initial-send-fence/dispatch-permit.js";
import type {
  WooInitialFinalPermit,
  WooInitialFinalPermitInput,
} from "./woo-initial-send-fence/types.js";

export type {
  WooInitialFinalPermit,
  WooInitialFinalPermitInput,
} from "./woo-initial-send-fence/types.js";

type WooFinalPermitDatabase = Pick<PrismaClient, "$transaction">;

const defaultLogger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

/**
 * A Shop-first, SQL-only final permit. The caller holds BG002's checkout lease
 * and has checked Redis order observations OUTSIDE the transaction. The durable
 * Woo order/recovery evidence is independently checked under this SQL fence;
 * Redis-only observations cannot truthfully be described as SQL-locked.
 *
 * STOP writers take the same Shop lock before updating CustomerPhone. Therefore
 * a STOP committed first blocks this permit. Once the permit commits, a later
 * STOP cannot unsend a message already admitted for the provider.
 */
export class WooInitialSendFenceService {
  constructor(
    private readonly database: WooFinalPermitDatabase = prisma,
    private readonly confirmConsent: typeof confirmCurrentWooConsent = confirmCurrentWooConsent,
    private readonly noContact: typeof hasLocalNoContact = hasLocalNoContact,
    private readonly logger: StructuredLogger = defaultLogger,
    private readonly checkTemplate: FinalTemplateEligibility = checkFinalTemplateRegistration,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async admitFinalSend(
    input: WooInitialFinalPermitInput,
  ): Promise<WooInitialFinalPermit> {
    try {
      // Reject forged/reused attempt keys and mismatched source attribution before
      // opening a transaction. This is a synchronous identity check, not a grant.
      if (
        !input.shopId ||
        !input.recoveryId ||
        !input.customerId ||
        !input.checkoutToken ||
        !input.conversationId ||
        !input.attemptId ||
        !input.messageId ||
        !input.templateName ||
        !input.languageCode ||
        !input.expectedContent ||
        input.verifiedCategory !== "MARKETING" ||
        !input.templateRegistration ||
        input.idempotencyKey !== `recovery-outreach:${input.attemptId}` ||
        !matchesInitialCreditSourceKey(
          input.recoveryCreditSourceKey,
          createRecoveryIdempotencyKey(input.shopId, input.idempotencyKey),
        ) ||
        canonicalWhatsAppSender(input.recipient) !==
          input.consent.canonicalRecipient ||
        input.consent.shopId !== input.shopId ||
        input.consent.customerId !== input.customerId
      ) {
        return { kind: "suppressed", reason: "invalid-woo-initial-scope" };
      }

      const retry = isInitialRetryId(input.attemptId);
      const senderSnapshot = await readDispatchSenderSnapshot();
      return await this.database.$transaction(
        async (tx): Promise<WooInitialFinalPermit> => {
          const scope = await lockWooInitialScope(
            tx,
            input,
            retry,
            (...args) => this.confirmConsent(...args),
            (...args) => this.noContact(...args),
          );
          if (scope.kind === "suppressed") return scope;

          const eligibility = await checkWooInitialEligibility(
            tx,
            input,
            scope.recovery.lastExternalActivityAt,
            this.logger,
            (...args) => this.checkTemplate(...args),
            () => this.clock(),
          );
          if (eligibility.kind === "suppressed") return eligibility;

          const dispatch = await checkWooInitialDispatchKey(tx, input);
          if (dispatch.kind === "suppressed") return dispatch;

          const funding = await checkWooInitialFunding(
            tx,
            input,
            this.clock,
            () => this.clock(),
          );
          if (funding) return funding;

          const recipient = await checkWooInitialRecipient(
            tx,
            input,
            retry,
            senderSnapshot,
            eligibility.registration,
            this.logger,
            () => this.clock(),
          );
          if (recipient.kind === "suppressed") return recipient;

          return await persistWooInitialPermit(
            tx,
            input,
            dispatch.key,
            scope.conversation.controlRevision,
            recipient.sender,
          );
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
      );
    } catch (error) {
      this.logger.error("woocommerce.recovery.initial.sql_permit.failed", {
        shopId: input.shopId,
        recoveryId: input.recoveryId,
        attemptId: input.attemptId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        stage: "final_permit",
        sourceError: initialOutreachDiagnostic(error),
      });
      throw error;
    }
  }
}
