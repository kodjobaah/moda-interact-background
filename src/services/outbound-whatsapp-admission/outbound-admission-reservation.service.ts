import { lockTurnLease } from "../conversation-turn-lease.js";
import { readPersistedConversationPlan } from "../conversation-delivery-plan.js";
import { isConfirmedInitialNonDelivery } from "../../domain/whatsapp-recipient-failure.js";
import { isFollowUpRetryBlock } from "../../domain/recovery-follow-up-retry-allowance.js";
import { isInitialRetryId } from "../../domain/recovery-outreach-identity.js";
import { checkInitialRetryPermit } from "../recovery-delivery-retry/initial-permit.js";
import { readRetryFundingLineage } from "../recovery-delivery-retry/funding-lineage.js";
import { RecoveryCompensationLineageError } from "../recovery-delivery-compensation/types.js";
import {
  first,
  lockRecoveryContext,
} from "../recovery-conversation/recovery-conversation.sql.js";
import {
  AllowanceHeld,
  currentAllowance,
  allowanceUsage,
  notifyAllowanceBoundary,
  exactBlockSource,
} from "../recovery-allowance/storage.js";
import { RecoveryAllowanceService } from "../recovery-allowance/renewal.service.js";
import { MessageStatus, Prisma, UsageMetric } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";

import prisma from "../../lib/db.js";
import { EffectiveBillingPolicyResolver } from "../effective-billing-policy.service.js";
import type { BillingPolicyClient } from "../effective-billing-policy.service.js";
import { PostContractRecoveryPolicyResolver } from "../post-contract-recovery-policy.service.js";
import { OutboundAdmissionPolicyService } from "./outbound-admission-policy.service.js";
import { TERMINAL_MESSAGE } from "./outbound-message-delivery.service.js";
import {
  inspectPreparedAgentText,
  type PreparedAgentTurnIdentity,
} from "./prepared-agent-text.js";
import type { PreparedConversationInput } from "./outbound-message-delivery/contracts.js";
import { failedRecipientOutreach } from "./failed-outreach-admission.js";
import type {
  InitialOutreachAdmissionLookup,
  InitialOutreachAdmissionScope,
  OutboundAdmissionInput,
  OutboundAdmissionResult,
} from "./outbound-whatsapp-admission.types.js";

import {
  DEFAULT_RECOVERY_RESERVATION_TRANSACTION_RETRIES,
  withRecoveryReservationRetry,
} from "../recovery-reservation/reservation-lifecycle.js";
import { PENDING_AUTOMATED_WHATSAPP_CONTENT as PENDING_CONTENT } from "./outbound-whatsapp-admission.types.js";

type AdmissionDatabase = Pick<
  PrismaClient,
  | "$transaction"
  | "conversation"
  | "conversationMessage"
  | "usageEvent"
  | "usageReservation"
  | "recoveryOutreachAttempt"
>;
type PolicyResolverFactory = (
  client: BillingPolicyClient,
) => Pick<EffectiveBillingPolicyResolver, "resolve">;
type PostContractPolicyResolverFactory = (
  client: Prisma.TransactionClient,
) => Pick<PostContractRecoveryPolicyResolver, "resolve">;
type Transaction = Prisma.TransactionClient;

export class OutboundAdmissionReservationService {
  private readonly policy: OutboundAdmissionPolicyService;
  private readonly allowance: RecoveryAllowanceService;

  constructor(
    private readonly database: AdmissionDatabase = prisma,
    createPolicyResolver: PolicyResolverFactory = (client) =>
      new EffectiveBillingPolicyResolver(client),
    private readonly maxRetries = DEFAULT_RECOVERY_RESERVATION_TRANSACTION_RETRIES,
    createPostContractPolicyResolver: PostContractPolicyResolverFactory = (
      client,
    ) => new PostContractRecoveryPolicyResolver(client),
  ) {
    this.allowance = new RecoveryAllowanceService(database as PrismaClient);
    this.policy = new OutboundAdmissionPolicyService(
      createPolicyResolver,
      createPostContractPolicyResolver,
    );
  }

  async inspectPreparedAgentTurn(
    input: PreparedAgentTurnIdentity,
  ): Promise<PreparedConversationInput | null> {
    return this.database.$transaction(
      async (tx): Promise<PreparedConversationInput | null> => {
        const proof = await inspectPreparedAgentText(tx, input);
        if (!proof) return null;
        const resolved = await this.policy.resolve(
          tx,
          {
            shopId: input.shopId,
            conversationId: input.conversationId,
            idempotencyKey: `agent:${input.conversationId}:${input.observedVersion}`,
            senderType: "AGENT",
          },
          proof.conversation,
        );
        if (
          resolved.kind !== "resolved" ||
          resolved.policy.automatedWhatsappPaused ||
          (resolved.policy.billingPeriod?.id ?? null) !== proof.billingPeriodId
        )
          return null;
        const { frozen } = proof;
        return {
          kind: "admitted",
          shopId: input.shopId,
          conversationId: input.conversationId,
          messageId: proof.messageId,
          terminal: false,
          executionScope: resolved.executionScope,
          to: input.to,
          text: frozen.plan.body,
          deliveryPlan: frozen.plan,
          presentationReceipt: frozen.agentText.receipt,
          agentTextReplay: frozen.agentText,
          ...(frozen.agentText.recoveryId !== null
            ? {
                recoveryShopHeader: frozen.agentText.evidence.header,
                ...(frozen.agentText.evidence.productContextUpdate
                  ? {
                      productContextUpdate:
                        frozen.agentText.evidence.productContextUpdate,
                    }
                  : {}),
              }
            : {}),
          expectedInboundVersion: input.observedVersion,
          expectedControlRevision: input.expectedControlRevision,
          turnLease: {
            conversationId: input.conversationId,
            inboundVersion: input.observedVersion,
            claimedAt: input.claimedAt,
          },
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async findExistingAdmission(idempotencyKey: string) {
    const usage = await this.database.usageEvent.findUnique({
      where: { idempotencyKey },
      select: { sourceId: true },
    });
    if (!usage?.sourceId) {
      const historical = await failedRecipientOutreach(
        this.database,
        idempotencyKey,
      );
      return historical?.message ?? null;
    }
    return this.database.conversationMessage.findUnique({
      where: { id: usage.sourceId },
      select: {
        id: true,
        conversationId: true,
        status: true,
        sentAt: true,
        providerFailureCode: true,
      },
    });
  }

  async inspectInitialOutreachAdmission(
    scope: InitialOutreachAdmissionScope,
  ): Promise<InitialOutreachAdmissionLookup> {
    const conflict = { kind: "held", reason: "lineage-conflict" } as const;
    const unknown = {
      kind: "held",
      reason: "provider-outcome-unknown",
    } as const;
    if (
      !scope.shopId ||
      !scope.recoveryId ||
      !/^[A-Za-z0-9_-]+$/.test(scope.outreachAttemptId)
    )
      return conflict;
    return this.database.$transaction(
      async (tx) => {
        const attempt = await tx.recoveryOutreachAttempt.findUnique({
          where: { id: scope.outreachAttemptId },
          include: {
            checkoutRecovery: { select: { shopId: true, status: true } },
          },
        });
        const retry = isInitialRetryId(scope.outreachAttemptId);
        if (
          !attempt ||
          (retry ? attempt.sequence < 3 : attempt.sequence !== 1) ||
          attempt.trigger !== "INITIAL" ||
          attempt.checkoutRecoveryId !== scope.recoveryId ||
          attempt.checkoutRecovery.shopId !== scope.shopId ||
          !attempt.recipient
        )
          return conflict;

        const usage = await tx.usageEvent.findUnique({
          where: {
            idempotencyKey: `recovery-outreach:${scope.outreachAttemptId}`,
          },
        });
        if (
          usage &&
          (!usage.sourceId ||
            usage.shopId !== scope.shopId ||
            usage.metric !== UsageMetric.OUTBOUND_AUTOMATED_MESSAGE ||
            usage.sourceType !== "OUTBOUND_AUTOMATED_MESSAGE" ||
            Number(usage.quantity) !== 1 ||
            (attempt.outboundMessageId &&
              attempt.outboundMessageId !== usage.sourceId))
        )
          return conflict;
        const conversation = await tx.conversation.findUnique({
          where: { checkoutRecoveryId: scope.recoveryId },
          select: { id: true, type: true, shopId: true },
        });
        const eligible =
          (attempt.status === "PENDING" ||
            attempt.status === "CAPACITY_BLOCKED") &&
          (attempt.checkoutRecovery.status === "DETECTED" ||
            (retry && attempt.checkoutRecovery.status === "MESSAGE_SENT")) &&
          !attempt.sentAt &&
          !attempt.outboundMessageId &&
          !attempt.followUpDueAt &&
          !attempt.closedAt;
        // WooCommerce selects the initial template before creating the conversation.
        if (!conversation && !retry && eligible && !usage) {
          return { kind: "absent" };
        }
        if (
          !conversation ||
          conversation.type !== "RECOVERY" ||
          (conversation.shopId !== null && conversation.shopId !== scope.shopId)
        )
          return conflict;

        if (retry) {
          // Historical lineage is intentionally separate from current eligibility:
          // already-admitted receipts must remain inspectable after cancellation.
          try {
            await readRetryFundingLineage(tx, {
              recoveryId: scope.recoveryId,
              conversationId: conversation.id,
              attemptId: attempt.id,
            });
          } catch (error) {
            if (error instanceof RecoveryCompensationLineageError)
              return conflict;
            throw error;
          }
        }
        const messageId = usage?.sourceId ?? attempt.outboundMessageId;
        if (!messageId) {
          if (!eligible) return conflict;
          const orphan = await tx.conversationMessage.findFirst({
            where: {
              conversationId: conversation.id,
              direction: "OUTBOUND",
              senderType: "AUTOMATION",
              recoveryOutreachAttempt: null,
            },
            select: { id: true },
          });
          return orphan ? conflict : { kind: "absent" };
        }
        const row = await tx.conversationMessage.findUnique({
          where: { id: messageId },
          include: {
            merchantSendCommand: { select: { id: true } },
            recoveryOutreachAttempt: { select: { id: true } },
          },
        });
        if (
          !row ||
          row.conversationId !== conversation.id ||
          row.direction !== "OUTBOUND" ||
          row.senderType !== "AUTOMATION" ||
          row.merchantSendCommand ||
          (row.recoveryOutreachAttempt &&
            row.recoveryOutreachAttempt.id !== attempt.id)
        )
          return conflict;

        const message = {
          id: row.id,
          conversationId: row.conversationId,
          status: row.status,
          providerMessageId: row.providerMessageId,
          sentAt: row.sentAt,
          deliveredAt: row.deliveredAt,
          readAt: row.readAt,
          failedAt: row.failedAt,
          providerDispatchKey: row.providerDispatchKey,
          providerDispatchAdmittedAt: row.providerDispatchAdmittedAt,
          providerDispatchControlRevision: row.providerDispatchControlRevision,
          providerFailureCode: row.providerFailureCode,
        };
        const noPermit =
          row.providerDispatchKey === null &&
          row.providerDispatchAdmittedAt === null &&
          row.providerDispatchControlRevision === null;
        const fullPermit =
          row.providerDispatchKey !== null &&
          row.providerDispatchAdmittedAt !== null &&
          row.providerDispatchControlRevision !== null;
        const noReceipt =
          !row.providerMessageId &&
          !row.sentAt &&
          !row.deliveredAt &&
          !row.readAt &&
          !row.failedAt;
        if (row.status === "PENDING") {
          if (!noPermit || !noReceipt || row.providerFailureCode)
            return unknown;
          return eligible && usage ? { kind: "prepared", message } : conflict;
        }
        if (
          attempt.sentAt &&
          (!row.sentAt || attempt.sentAt.getTime() !== row.sentAt.getTime())
        )
          return conflict;
        if (
          row.sentAt &&
          row.providerMessageId &&
          !row.failedAt &&
          !row.providerFailureCode &&
          (noPermit || fullPermit) &&
          (row.status === "SENT" ||
            (row.status === "DELIVERED" && row.deliveredAt) ||
            (row.status === "READ" && row.readAt))
        ) {
          return {
            kind: "confirmed",
            message: { ...message, sentAt: row.sentAt },
          };
        }
        if (isConfirmedInitialNonDelivery(row)) {
          // Compensation atomically links/closes the attempt and deletes the
          // original automated usage. A historical linked terminal failure with
          // no remaining usage is not a reason to recreate an old retry intent.
          const alreadyHandled =
            !usage &&
            attempt.outboundMessageId === row.id &&
            ["FAILED", "CANCELLED", "ENGAGED", "NO_RESPONSE"].includes(
              attempt.status,
            );
          return {
            kind: "failed",
            message,
            disposition: "confirmed-non-delivery",
            reconciliationRequired: !alreadyHandled,
          };
        }
        if (
          row.status === "FAILED" &&
          !row.sentAt &&
          !row.deliveredAt &&
          !row.readAt
        ) {
          if (
            noPermit &&
            noReceipt &&
            !row.providerFailureCode &&
            (usage || attempt.failureCode === "PRE_PROVIDER_REFUSED")
          )
            return {
              kind: "failed",
              message,
              disposition: "pre-permit-refused",
            };
          if (
            fullPermit &&
            !row.providerMessageId &&
            row.failedAt &&
            (row.providerFailureCode ||
              attempt.failureCode === "PROVIDER_REJECTED")
          )
            return {
              kind: "failed",
              message,
              disposition:
                row.providerFailureCode === "131026"
                  ? "recipient-unreachable"
                  : "provider-rejected",
            };
        }
        return unknown;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async reserve(
    input: OutboundAdmissionInput,
  ): Promise<OutboundAdmissionResult> {
    validateInput(input);
    try {
      const reserve = () =>
        this.withRetry(() =>
          this.database.$transaction(
            (tx) => this.reserveInTransaction(tx, input),
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
      if (input.continuation)
        await this.allowance.reconcileConversation(input.conversationId);
      let result = await reserve();
      if (
        result.kind === "suppressed" &&
        result.reason === "allowance-exhausted" &&
        input.continuation &&
        !input.clarification
      ) {
        const funded = await this.allowance.fundContinuation(
          { ...input, ...input.continuation },
          await this.allowance.limits(input.shopId),
        );
        if (funded) result = await reserve();
        else return { kind: "suppressed", reason: "allowance-funding-held" };
      }
      return result;
    } catch (error) {
      if (error instanceof AllowanceHeld)
        return { kind: "suppressed", reason: "allowance-funding-held" };
      throw error;
    }
  }

  private async reserveInTransaction(
    transaction: Transaction,
    input: OutboundAdmissionInput,
  ): Promise<OutboundAdmissionResult> {
    const lease = input.turnLease;
    if (lease) {
      if (
        lease.conversationId !== input.conversationId ||
        input.senderType !== "AGENT" ||
        input.idempotencyKey !==
          `${input.clarification ? "clarification" : "agent"}:${lease.conversationId}:${lease.inboundVersion}`
      )
        return { kind: "suppressed", reason: "conversation-invalid" };

      const shop = await first<{ id: string }>(
        transaction,
        `SELECT "id" FROM "commerce"."Shop" WHERE "id"=$1 FOR UPDATE`,
        input.shopId,
      );
      if (!shop || !(await lockTurnLease(transaction, lease)))
        return { kind: "suppressed", reason: "turn-lease-lost" };
    }
    const existing = await transaction.usageEvent.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      select: { sourceId: true },
    });
    if (existing && !lease) return { kind: "suppressed", reason: "duplicate" };
    const historical = await failedRecipientOutreach(
      transaction,
      input.idempotencyKey,
    );
    if (
      historical?.shopId === input.shopId &&
      historical.message.conversationId === input.conversationId
    ) {
      return { kind: "suppressed", reason: "duplicate" };
    }

    const conversation = await transaction.conversation.findUnique({
      where: { id: input.conversationId },
      select: {
        shopId: true,
        checkoutRecovery: { select: { shopId: true, status: true } },
      },
    });
    const conversationShopId =
      conversation?.shopId ?? conversation?.checkoutRecovery?.shopId;
    if (!conversation || conversationShopId !== input.shopId) {
      return { kind: "suppressed", reason: "conversation-invalid" };
    }

    if (input.initialOutreach) {
      const scope = input.initialOutreach;
      if (
        input.senderType !== "AUTOMATION" ||
        scope.shopId !== input.shopId ||
        input.idempotencyKey !==
          `recovery-outreach:${scope.outreachAttemptId}` ||
        !input.recoveryCreditSourceKey
      )
        return { kind: "suppressed", reason: "conversation-invalid" };
      const retry = isInitialRetryId(scope.outreachAttemptId);
      if (retry) {
        const owner = await lockRecoveryContext(
          transaction,
          input.conversationId,
        );
        if (
          !owner ||
          owner.shopId !== input.shopId ||
          owner.recoveryId !== scope.recoveryId
        )
          return { kind: "suppressed", reason: "conversation-invalid" };
        // Re-read after waiting for the owner lock. A concurrent reserve may
        // have created the exact outbound usage while we were waiting.
        if (
          await transaction.usageEvent.findUnique({
            where: { idempotencyKey: input.idempotencyKey },
            select: { id: true },
          })
        )
          return { kind: "suppressed", reason: "duplicate" };
      }
      const attempt = await transaction.recoveryOutreachAttempt.findFirst({
        where: {
          id: scope.outreachAttemptId,
          checkoutRecoveryId: scope.recoveryId,
          sequence: retry ? { gte: 3 } : 1,
          trigger: "INITIAL",
          status: { in: ["PENDING", "CAPACITY_BLOCKED"] },
          outboundMessageId: null,
          sentAt: null,
          followUpDueAt: null,
          closedAt: null,
          checkoutRecovery: {
            shopId: input.shopId,
            status: retry ? { in: ["DETECTED", "MESSAGE_SENT"] } : "DETECTED",
            conversation: { id: input.conversationId },
          },
        },
        select: { id: true },
      });
      if (!attempt)
        return { kind: "suppressed", reason: "conversation-invalid" };
      if (retry) {
        const recipient =
          await transaction.recoveryOutreachAttempt.findUniqueOrThrow({
            where: { id: attempt.id },
            select: { recipient: true },
          });
        const gate = await checkInitialRetryPermit(transaction, {
          shopId: input.shopId,
          recoveryId: scope.recoveryId,
          conversationId: input.conversationId,
          attemptId: attempt.id,
          recipient: recipient.recipient,
          now: new Date(),
        });
        if (gate.kind !== "ready")
          return { kind: "suppressed", reason: "conversation-invalid" };
        // A deleted usage event must not make an earlier unlinked provider
        // permit or message look like a fresh retry.
        if (
          await transaction.conversationMessage.findFirst({
            where: {
              conversationId: input.conversationId,
              direction: "OUTBOUND",
              senderType: "AUTOMATION",
              recoveryOutreachAttempt: null,
            },
            select: { id: true },
          })
        )
          return { kind: "suppressed", reason: "conversation-invalid" };
      }
    }

    const reusable = existing
      ? await this.readReusableTurnReservation(
          transaction,
          input,
          existing.sourceId,
        )
      : null;
    if (existing && !reusable)
      return { kind: "suppressed", reason: "duplicate" };

    const resolved = await this.policy.resolve(
      transaction,
      input,
      conversation,
    );
    if (resolved.kind === "suppressed") return resolved;
    const { policy, executionScope } = resolved;

    if (policy.automatedWhatsappPaused) {
      return { kind: "suppressed", reason: "paused" };
    }

    if (reusable)
      return {
        kind: "admitted",
        shopId: input.shopId,
        conversationId: input.conversationId,
        executionScope,
        ...reusable,
      };

    let allowanceBlockId: string | undefined;
    let isTerminal = false;
    if (conversation.checkoutRecovery && !input.initialOutreach) {
      const block = await currentAllowance(
        transaction,
        input.conversationId,
        policy,
      );
      if (block.state === "EXHAUSTED" || block.state === "CANCELLED")
        return { kind: "suppressed", reason: "allowance-exhausted" };
      if (block.state === "PENDING") {
        if (isFollowUpRetryBlock(block.id))
          return { kind: "suppressed", reason: "allowance-funding-held" };
        const source = await exactBlockSource(transaction, block);
        if (
          !source ||
          source.reservation.status !== "RESERVED" ||
          (await transaction.conversationMessage.count({
            where: { allowanceBlockId: block.id },
          })) > 0
        )
          return { kind: "suppressed", reason: "allowance-funding-held" };
        if (input.clarification)
          return { kind: "suppressed", reason: "allowance-funding-held" };
      }
      const count = await allowanceUsage(transaction, block);
      if (count >= block.hardMessageLimit - block.terminalReservedSlots) {
        await notifyAllowanceBoundary(transaction, block, new Date());
        return { kind: "suppressed", reason: "allowance-exhausted" };
      }
      allowanceBlockId = block.id;
    } else {
      const outboundMessages = await transaction.conversationMessage.findMany({
        where: {
          conversationId: input.conversationId,
          direction: "OUTBOUND",
          senderType: { in: ["AGENT", "AUTOMATION"] },
        },
        select: { id: true },
      });
      const counts = outboundMessages.length
        ? await transaction.usageEvent.groupBy({
            by: ["sourceType"],
            where: {
              shopId: input.shopId,
              metric: UsageMetric.OUTBOUND_AUTOMATED_MESSAGE,
              sourceId: { in: outboundMessages.map((message) => message.id) },
            },
            _sum: { quantity: true },
          })
        : [];
      const total = quantityFor(counts, "OUTBOUND_AUTOMATED_MESSAGE");
      const terminal = quantityFor(counts, "OUTBOUND_AUTOMATED_TERMINAL") > 0;
      const normalLimit =
        policy.outboundHardLimit - policy.terminalMessageReservedSlots;

      if (total >= normalLimit) {
        if (input.initialOutreach)
          return { kind: "suppressed", reason: "normal-cap-reached" };
        if (terminal) {
          return { kind: "suppressed", reason: "terminal-already-used" };
        }
        isTerminal = true;
      }
    }

    const message = await transaction.conversationMessage.create({
      data: {
        conversationId: input.conversationId,
        direction: "OUTBOUND",
        senderType: input.senderType,
        status: MessageStatus.PENDING,
        content: isTerminal
          ? TERMINAL_MESSAGE
          : (input.content ?? PENDING_CONTENT),
        ...(allowanceBlockId ? { allowanceBlockId } : {}),
      },
      select: { id: true },
    });
    await transaction.usageEvent.create({
      data: {
        shopId: input.shopId,
        metric: UsageMetric.OUTBOUND_AUTOMATED_MESSAGE,
        quantity: 1,
        idempotencyKey: input.idempotencyKey,
        sourceType: isTerminal
          ? "OUTBOUND_AUTOMATED_TERMINAL"
          : "OUTBOUND_AUTOMATED_MESSAGE",
        sourceId: message.id,
        billingPeriodId: policy.billingPeriod?.id ?? null,
      },
    });

    if (allowanceBlockId) {
      const block =
        await transaction.conversationAllowanceBlock.findUniqueOrThrow({
          where: { id: allowanceBlockId },
        });
      if (
        block.state === "ACTIVE" &&
        (await allowanceUsage(transaction, block)) >=
          block.hardMessageLimit - block.terminalReservedSlots
      )
        await notifyAllowanceBoundary(transaction, block, new Date());
    }
    return {
      kind: "admitted",
      shopId: input.shopId,
      messageId: message.id,
      conversationId: input.conversationId,
      terminal: isTerminal,
      executionScope,
    };
  }

  /** A reclaimed turn inherits its existing reservation. Only a reply with
   * no provider permit can be resumed here. Receipt-backed and multipart
   * preparations keep their existing replay and reconciliation paths. */
  private async readReusableTurnReservation(
    tx: Transaction,
    input: OutboundAdmissionInput,
    messageId: string | null,
  ): Promise<{
    messageId: string;
    terminal: boolean;
    replayPreparedReply?: true;
  } | null> {
    if (!messageId) return null;
    const message = await tx.conversationMessage.findFirst({
      where: {
        id: messageId,
        conversationId: input.conversationId,
        direction: "OUTBOUND",
        senderType: "AGENT",
        status: MessageStatus.PENDING,
        providerDispatchKey: null,
        providerDispatchAdmittedAt: null,
        providerDispatchControlRevision: null,
        providerMessageId: null,
        providerFailureCode: null,
        sentAt: null,
        deliveredAt: null,
        readAt: null,
        failedAt: null,
        deliveryParts: { none: {} },
        merchantSendCommand: null,
        recoveryOutreachAttempt: null,
      },
      select: { outboundPresentation: true },
    });
    if (
      !message ||
      readPersistedConversationPlan(message.outboundPresentation)?.agentText
    )
      return null;
    const usage = await tx.usageEvent.findFirst({
      where: {
        idempotencyKey: input.idempotencyKey,
        shopId: input.shopId,
        metric: UsageMetric.OUTBOUND_AUTOMATED_MESSAGE,
        quantity: 1,
        sourceId: messageId,
        sourceType: {
          in: ["OUTBOUND_AUTOMATED_MESSAGE", "OUTBOUND_AUTOMATED_TERMINAL"],
        },
        correctionOfUsageEventId: null,
        corrections: { none: {} },
      },
      select: { sourceType: true },
    });
    if (!usage) return null;

    return {
      messageId,
      terminal: usage.sourceType === "OUTBOUND_AUTOMATED_TERMINAL",
      ...(message.outboundPresentation !== null
        ? { replayPreparedReply: true }
        : {}),
    };
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    return withRecoveryReservationRetry({
      operation,
      maxRetries: this.maxRetries,
      operationName: "outbound-admission-reservation",
      createRetryLimitError: (message) => new Error(message),
    });
  }
}

function quantityFor(
  rows: Array<{
    sourceType: string | null;
    _sum: { quantity: Prisma.Decimal | null };
  }>,
  sourceType: string,
): number {
  const row = rows.find((candidate) => candidate.sourceType === sourceType);
  return row?._sum.quantity ? Number(row._sum.quantity) : 0;
}

function validateInput(input: OutboundAdmissionInput): void {
  if (
    !input.shopId.trim() ||
    !input.conversationId.trim() ||
    !input.idempotencyKey.trim()
  ) {
    throw new Error(
      "Outbound WhatsApp admission requires shopId, conversationId and idempotencyKey",
    );
  }
}
