import type { RetryFundingLink } from "../../domain/recovery-retry-funding-lineage.js";
import {
  isRecoveryRetryPolicyReady,
  isValidRecoveryDeliveryRetryConfig,
} from "../../domain/recovery-outreach-retry-policy.js";
import { findExactRecoveryReservationSource } from "../recovery-delivery-compensation/lineage.js";
import { readCommittedCorrectionReplay } from "../recovery-delivery-compensation/committed-usage.js";
import {
  requireLineage,
  type CompensationTransaction,
} from "../recovery-delivery-compensation/types.js";
import { hasLocalNoContact } from "../whatsapp-contact-opt-out/local-no-contact.js";
import { requireCurrentInitialRetry } from "./funding-lineage.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { verifyAutomaticRepairEvidence } from "./automatic-repair-evidence.js";

/** An intent alone is not funding evidence. Prove every historical source
 * from its own attempt key and its immutable release/correction before
 * treating that history as reusable capacity. A historical-only or held-for-
 * refund correction does not grant capacity; ordinary billing still decides
 * whether a new credit is available.
 */
export async function verifyRetryPredecessorFunding(
  tx: CompensationTransaction,
  shopId: string,
  links: readonly RetryFundingLink[],
): Promise<void> {
  for (const { predecessor, intent } of links) {
    const source = await findExactRecoveryReservationSource(
      tx,
      shopId,
      predecessor.id,
    );
    requireLineage(
      source && source.reservation.id === intent.fundingReservationId,
      "retry predecessor reservation mismatch",
    );
    const reservation = source.reservation;
    if (reservation.status === "COMMITTED") {
      await readCommittedCorrectionReplay(tx, source);
    } else {
      requireLineage(
        reservation.status === "RELEASED" &&
          !reservation.committedUsageEventId &&
          !reservation.compensationUsageEventId &&
          !reservation.compensationReason &&
          !reservation.compensationDisposition &&
          !reservation.compensatedAt,
        "retry predecessor funding is not released or corrected",
      );
    }
  }
}

/** Funding preflight for an already-created, currently selected initial retry.
 * Called under the existing recovery owner lock. This does not claim an intent,
 * reserve capacity or authorize dispatch. The dispatcher must additionally
 * revalidate checkout lifetime, consent, sender and final provider admission.
 * Marketing cooldowns and exact repair resolutions are time-actionable.
 */
export async function requireInitialRetryFundingReady(
  tx: CompensationTransaction,
  input: {
    shopId: string;
    recoveryId: string;
    conversationId: string;
    attemptId: string;
    now: Date;
  },
): Promise<readonly RetryFundingLink[]> {
  const links = await requireCurrentInitialRetry(tx, input);
  await requireInitialRetryPredecessorReady(tx, input, links);
  return links;
}

/** Shared policy/funding gate for a locked, validated initial retry chain.
 * The claim planner constructs the proposed successor in memory first; the
 * funding owner validates the actual persisted successor before reservation.
 * Neither call grants a provider permit.
 */
export async function requireInitialRetryPredecessorReady(
  tx: CompensationTransaction,
  input: {
    shopId: string;
    recoveryId: string;
    conversationId: string;
    now: Date;
  },
  links: readonly RetryFundingLink[],
): Promise<void> {
  const latest = links.at(-1);
  requireLineage(latest, "initial retry predecessor missing");
  const intent = await tx.recoveryOutreachRetryIntent.findUnique({
    where: { id: latest.intent.id },
    include: { repairResolution: true },
  });
  const recovery = await tx.checkoutRecovery.findUnique({
    where: { id: input.recoveryId },
    select: {
      shopId: true,
      generation: true,
      lastExternalActivityAt: true,
    },
  });
  const config = await tx.backgroundRuntimeConfig.findUnique({
    where: { id: "default" },
    select: {
      recoveryDeliveryTemporaryRetryDelayMinutes: true,
      recoveryDeliveryRateLimitRetryDelayMinutes: true,
      recoveryDeliveryMarketingRetryDelayMinutes: true,
      recoveryDeliveryMaxRetries: true,
    },
  });
  requireLineage(
    recovery?.shopId === input.shopId &&
      intent &&
      intent.failedAttemptId === latest.predecessor.id &&
      intent.failedMessageId === latest.intent.failedMessageId &&
      intent.fundingReservationId === latest.intent.fundingReservationId,
    "initial retry intent identity mismatch",
  );
  requireLineage(!intent.cancelledAt, "initial retry intent cancelled");
  requireLineage(
    intent.expectedGeneration === recovery.generation &&
      intent.expectedLastExternalActivityAt.getTime() ===
        recovery.lastExternalActivityAt.getTime(),
    "initial retry checkout generation or activity changed",
  );
  requireLineage(
    isValidRecoveryDeliveryRetryConfig(config),
    "initial retry runtime configuration invalid",
  );
  requireLineage(
    links.length <= config.recoveryDeliveryMaxRetries,
    "initial retry budget exhausted",
  );
  const failedMessage = await tx.conversationMessage.findUnique({
    where: { id: latest.intent.failedMessageId },
    select: {
      id: true,
      providerMessageId: true,
      providerFailureCode: true,
      dispatchProviderAccountId: true,
      dispatchProviderPhoneNumberId: true,
      status: true,
      direction: true,
      senderType: true,
      failedAt: true,
      deliveredAt: true,
      readAt: true,
    },
  });
  requireLineage(
    failedMessage &&
      failedMessage.providerFailureCode === intent.providerFailureCode,
    "retry predecessor failure code mismatch",
  );
  requireLineage(
    !(await hasLocalNoContact(tx, {
      shopId: input.shopId,
      recipient: latest.predecessor.recipient,
    })),
    "initial retry local contact restriction",
  );
  requireLineage(
    !(await tx.conversationMessage.findFirst({
      where: {
        conversationId: input.conversationId,
        direction: "INBOUND",
        senderType: "CUSTOMER",
      },
      select: { id: true },
    })),
    "initial retry has customer history",
  );
  const failedAt = latest.predecessor.outboundMessage?.failedAt;
  requireLineage(failedAt, "retry predecessor failure time missing");
  const evidence =
    intent.policy === "REPAIR_REQUIRED" &&
    intent.providerFailureCode === "190" &&
    !intent.repairResolution
      ? await tx.recoveryOutreachRetryAutomaticRepairEvidence.findFirst({
          where: { intentId: intent.id },
          orderBy: [{ resolvedAt: "desc" }, { id: "desc" }],
        })
      : null;
  const automaticRepairResolvedAt =
    intent.policy === "REPAIR_REQUIRED" && !intent.repairResolution && evidence
      ? await verifyAutomaticRepairEvidence(tx, {
          failed: failedMessage,
          evidence,
          environment: resolveDeploymentEnvironmentName(),
          now: input.now,
        })
      : null;
  requireLineage(
    isRecoveryRetryPolicyReady({
      ...intent,
      failedAt,
      config,
      now: input.now,
      retryOrdinal: links.length,
      automaticRepairResolvedAt,
    }),
    `retry policy or cooldown is held: ${intent.policy}`,
  );
  await verifyRetryPredecessorFunding(tx, input.shopId, links);
}
