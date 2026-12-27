import {
  PROCESSING_LEASE_MS,
  isCurrentTurnLease,
  turnLeaseSelect,
  turnLeaseWhere,
  type ConversationTurnLease,
} from "./conversation-turn-lease.js";
import { persistVerifiedInbound } from "./recovery-sender-pool/inbound-writer.js";
import {
  lockInboundProviderIdentity,
  assertNoRoutingTurn,
  type InboundOwnerEvidence,
} from "./recovery-sender-pool/inbound-authority.js";
import type { WhatsAppInboundEvent } from "../integration/whatsapp/types.js";
import prisma from "../lib/db.js";
import { allowedHistoryCandidates } from "./conversation-moderation/moderation-history.js";

import type {
  AgentMessage,
  AgentConversationContext,
} from "../agents/types.js";

import { commerceHistoryVisible } from "../commerce/history-selection.js";
import {
  historyDelivery,
  historyDeliverySelect,
  projectDeliveryHistoryMessage,
} from "../commerce/history-delivery.js";
import type { InternationalContext } from "@modainteract/moda-interact-shared/internationalization";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import {
  ConversationLanguageService,
  conversationLanguageService,
} from "./conversation-language.service.js";
import { recoveryOutreachAttemptService } from "./recovery-outreach-attempt.service.js";
import { resolveDeploymentEnvironmentName } from "../runtime/deployment-environment.js";
import { recordProcessableInbound } from "./conversation-ai-delay/pending-turn-repository.js";

const logger = createLogger({
  serviceName: "moda-messaging-worker",
  environment: resolveDeploymentEnvironmentName(),
});

type InboundFailureStage = "atomic-receive" | "post-commit-engagement";

function projectInboundError(error: unknown) {
  const source = error instanceof Error ? error : new Error(String(error));
  let message = source.message;
  let redactionApplied = false;
  const redact = (pattern: RegExp, replacement: string) => {
    message = message.replace(pattern, replacement);
    redactionApplied ||= message !== source.message;
  };

  redact(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]");
  redact(
    /\b((?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*)[^\s,;]+/gi,
    "$1[REDACTED]",
  );
  redact(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED]");
  redact(/\+?\d[\d\s().-]{7,}\d/g, "[REDACTED]");

  const truncated = message.length > 512;
  return {
    name: source.name.slice(0, 64),
    message: message.slice(0, 512),
    prismaCode: safeErrorCode(source, "code"),
    prismaClientVersion: safeErrorCode(source, "clientVersion"),
    redactionApplied,
    truncated,
  };
}

function safeErrorCode(
  error: Error,
  key: "code" | "clientVersion",
): string | null {
  const value = (error as Error & Record<string, unknown>)[key];
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value)
    ? value
    : null;
}

export interface ResolvedIncomingMessage {
  conversationId: string;

  providerMessageId: string;

  /**
   * Meta context.id if the customer explicitly
   * replied to one of our messages.
   */
  inReplyToProviderId: string | null;

  content: string;
  occurredAt: Date;

  explicitLanguageTag?: string | null;
  senderEvidence?: InboundOwnerEvidence;
  routeMode?: "active" | "historical";
}

export interface ConversationTurnState {
  shopId?: string | null;
  checkoutRecoveryId?: string | null;
  inboundVersion: number;
  lastProcessedVersion: number;
  lastInboundAt: Date | null;
  pendingTurnStartedAt: Date | null;
  pendingAiNotBeforeAt: Date | null;
  pendingAiControlRevision: number | null;
  pendingAiDelayMinutes: number | null;
  controlMode: "AI" | "HUMAN";
  controlRevision: number;
  processingInboundVersion: number | null;
  processingStartedAt: Date | null;
  processingLeaseExpiresAt?: Date | null;
}

export class ConversationService {
  constructor(
    private readonly languageService: ConversationLanguageService = conversationLanguageService,
    private readonly serviceLogger: StructuredLogger = logger,
  ) {}

  /**
   * Persist an inbound customer message.
   *
   * At this point the WhatsApp layer has already resolved
   * which Conversation this message belongs to.
   */
  async receiveMessage(message: ResolvedIncomingMessage): Promise<{
    conversationId: string;
    version: number;
    duplicate: boolean;
  }> {
    const failure = { stage: "atomic-receive" as InboundFailureStage };
    try {
      return await this.receiveMessageInternal(message, failure);
    } catch (error) {
      const projectedError = projectInboundError(error);
      this.serviceLogger.error("whatsapp.inbound.persistence_failed", {
        conversationId: message.conversationId,
        providerMessageId: message.providerMessageId.slice(0, 192),
        stage: failure.stage,
        error: {
          name: projectedError.name,
          message: projectedError.message,
        },
        prismaCode: projectedError.prismaCode,
        prismaClientVersion: projectedError.prismaClientVersion,
        redactionApplied: projectedError.redactionApplied,
        truncated: projectedError.truncated,
      });
      throw error;
    }
  }

  private async receiveMessageInternal(
    message: ResolvedIncomingMessage,
    failure: { stage: InboundFailureStage },
  ): Promise<{
    conversationId: string;
    version: number;
    duplicate: boolean;
  }> {
    if (message.senderEvidence) {
      const e = message.senderEvidence;
      const event: WhatsAppInboundEvent = {
        schemaVersion: 1,
        provider: "whatsapp",
        providerAccountId: e.providerAccountId,
        providerPhoneNumberId: e.providerPhoneNumberId,
        providerMessageId: message.providerMessageId,
        customerPhone: e.canonicalRecipient,
        contextMessageId: message.inReplyToProviderId,
        occurredAt: message.occurredAt.toISOString(),
        content: { type: "text", text: message.content },
      };
      const saved = await persistVerifiedInbound(
        prisma,
        event,
        e,
        message.routeMode ?? "active",
      );
      return {
        conversationId: message.conversationId,
        version: saved.version,
        duplicate: saved.duplicate,
      };
    }
    const occurredAt = message.occurredAt;
    /*
     * First protect against Meta delivering the
     * same message more than once.
     */
    const existing = await prisma.conversationMessage.findUnique({
      where: {
        providerMessageId: message.providerMessageId,
      },

      include: {
        conversation: {
          select: {
            inboundVersion: true,
            languageTag: true,
            languageSource: true,
          },
        },
      },
    });

    if (existing) {
      if (existing.conversationId !== message.conversationId)
        throw new Error("Inbound message ownership mismatch");
      failure.stage = "post-commit-engagement";
      await recoveryOutreachAttemptService.markEngagedForConversation(
        existing.conversationId,
        occurredAt,
      );
      return {
        conversationId: existing.conversationId,

        version: existing.conversation.inboundVersion,

        duplicate: true,
      };
    }

    const currentConversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: message.conversationId },
      select: {
        inboundVersion: true,
        lastProcessedVersion: true,
        pendingTurnStartedAt: true,
        languageTag: true,
        languageSource: true,
        checkoutRecoveryId: true,
      },
    });

    const language = this.languageService.resolveInitialLanguage({
      currentLanguageTag: currentConversation.languageTag,
      currentLanguageSource: fromPrismaLanguageSource(
        currentConversation.languageSource,
      ),
      ...(!currentConversation.checkoutRecoveryId &&
      message.explicitLanguageTag !== undefined
        ? { explicitLanguageTag: message.explicitLanguageTag }
        : {}),
      shopifyLanguageTag: null,
      merchantLanguageTag: null,
      platformLanguageTag: null,
    });

    /*
     * Persist the message and increment the
     * conversation version together.
     */
    const result = await prisma.$transaction(async (tx) => {
      await lockInboundProviderIdentity(tx, message.providerMessageId);
      await assertNoRoutingTurn(tx, message.providerMessageId);
      const recorded = await recordProcessableInbound(
        tx,
        message.conversationId,
      );
      await tx.conversationMessage.create({
        data: {
          conversationId: message.conversationId,
          providerMessageId: message.providerMessageId,
          inReplyToProviderId: message.inReplyToProviderId,
          direction: "INBOUND",
          senderType: "CUSTOMER",
          status: "DELIVERED",
          content: message.content,
          createdAt: occurredAt,
          processableAt: recorded.processableAt,
        },
      });

      await tx.conversation.update({
        where: { id: message.conversationId },
        data: {
          languageTag: language.languageTag,
          languageSource: toPrismaLanguageSource(language.languageSource),
        },
        select: { id: true, inboundVersion: true },
      });

      return { id: message.conversationId, inboundVersion: recorded.version };
    });

    failure.stage = "post-commit-engagement";
    await recoveryOutreachAttemptService.markEngagedForConversation(
      result.id,
      occurredAt,
    );

    return {
      conversationId: result.id,
      version: result.inboundVersion,
      duplicate: false,
    };
  }

  async getTurnState(conversationId: string): Promise<ConversationTurnState> {
    return prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
      select: {
        shopId: true,
        checkoutRecoveryId: true,
        inboundVersion: true,
        lastProcessedVersion: true,
        lastInboundAt: true,
        pendingTurnStartedAt: true,
        pendingAiNotBeforeAt: true,
        pendingAiControlRevision: true,
        pendingAiDelayMinutes: true,
        controlMode: true,
        controlRevision: true,
        processingInboundVersion: true,
        processingStartedAt: true,
        processingLeaseExpiresAt: true,
      },
    });
  }

  async claimTurn(
    conversationId: string,
    observedVersion: number,
    now: Date,
    expectedControlRevision?: number,
    deadlineMs = PROCESSING_LEASE_MS,
  ): Promise<ConversationTurnLease | null> {
    const staleBefore = new Date(now.getTime() - PROCESSING_LEASE_MS);
    const expiresAt = new Date(now.getTime() + deadlineMs);
    const claimed = await prisma.conversation.updateMany({
      where: {
        id: conversationId,
        inboundVersion: observedVersion,
        lastProcessedVersion: { lt: observedVersion },
        pendingTurnStartedAt: { not: null },
        ...(expectedControlRevision === undefined
          ? {}
          : {
              controlMode: "AI",
              controlRevision: expectedControlRevision,
              pendingAiControlRevision: expectedControlRevision,
            }),
        OR: [
          { processingInboundVersion: null },
          { processingStartedAt: null },
          { processingLeaseExpiresAt: { lte: now } },
          { processingLeaseExpiresAt: null, processingStartedAt: { lte: staleBefore } },
        ],
      },
      data: {
        processingInboundVersion: observedVersion,
        processingStartedAt: now,
        processingLeaseExpiresAt: expiresAt,
      },
    });
    return claimed.count === 1
      ? { conversationId, inboundVersion: observedVersion, claimedAt: now }
      : null;
  }

  async completeTurn(
    lease: ConversationTurnLease,
    expectedControlRevision?: number,
  ): Promise<boolean> {
    const observedVersion = lease.inboundVersion;
    const completed = await prisma.conversation.updateMany({
      where: {
        ...turnLeaseWhere(lease),
        inboundVersion: observedVersion,
        ...(expectedControlRevision === undefined
          ? {}
          : {
              controlMode: "AI",
              controlRevision: expectedControlRevision,
              pendingAiControlRevision: expectedControlRevision,
            }),
      },
      data: {
        lastProcessedVersion: observedVersion,
        pendingTurnStartedAt: null,
        pendingAiNotBeforeAt: null,
        pendingAiControlRevision: null,
        pendingAiDelayMinutes: null,
        processingInboundVersion: null,
        processingStartedAt: null,
        processingLeaseExpiresAt: null,
      },
    });
    return completed.count === 1;
  }

  async suppressStaleTurn(
    conversationId: string,
    observedVersion: number,
    expectedControlRevision: number,
    lease?: ConversationTurnLease,
  ): Promise<boolean> {
    if (lease && lease.conversationId !== conversationId) return false;
    const suppressed = await prisma.conversation.updateMany({
      where: {
        id: conversationId,
        inboundVersion: observedVersion,
        lastProcessedVersion: { lt: observedVersion },
        pendingTurnStartedAt: { not: null },
        ...(lease ? turnLeaseWhere(lease) : { processingInboundVersion: null }),
        OR: [
          { controlMode: { not: "AI" } },
          { controlRevision: { not: expectedControlRevision } },
          { pendingAiControlRevision: { not: expectedControlRevision } },
        ],
      },
      data: {
        lastProcessedVersion: observedVersion,
        pendingTurnStartedAt: null,
        pendingAiNotBeforeAt: null,
        pendingAiControlRevision: null,
        pendingAiDelayMinutes: null,
        processingInboundVersion: null,
        processingStartedAt: null,
        processingLeaseExpiresAt: null,
      },
    });
    return suppressed.count === 1;
  }

  async releaseTurn(lease: ConversationTurnLease): Promise<boolean> {
    const released = await prisma.conversation.updateMany({
      where: turnLeaseWhere(lease),
      data: {
        processingInboundVersion: null,
        processingStartedAt: null,
        processingLeaseExpiresAt: null,
      },
    });
    return released.count === 1;
  }

  /**
   * Return the bounded conversation history needed
   * by the commerce agent.
   */
  async getAgentSnapshot(
    conversationId: string,
    pendingTurnStartedAt?: Date | null,
  ): Promise<AgentConversationContext> {
    const conversation = await prisma.conversation.findUniqueOrThrow({
      where: {
        id: conversationId,
      },

      select: {
        id: true,
        type: true,
        summary: true,
        inboundVersion: true,
        languageTag: true,
        languageSource: true,

        shop: {
          select: {
            domain: true,
          },
        },

        checkoutRecovery: {
          select: {
            shop: {
              select: {
                domain: true,
              },
            },
          },
        },
      },
    });

    const messages = await prisma.conversationMessage.findMany({
      where: {
        AND: [
          commerceHistoryVisible,
          pendingTurnStartedAt
            ? {
                conversationId,
                processableAt: { gte: pendingTurnStartedAt },
                direction: "INBOUND",
                senderType: "CUSTOMER",
              }
            : { conversationId },
        ],
      },

      orderBy: pendingTurnStartedAt
        ? [{ processableAt: "desc" }, { createdAt: "desc" }, { id: "desc" }]
        : [{ createdAt: "desc" }, { id: "desc" }],

      ...(pendingTurnStartedAt ? {} : { take: 20 }),

      select: {
        id: true,
        direction: true,
        senderType: true,
        content: true,
        createdAt: true,
        ...historyDeliverySelect,
      },
    });

    const witnesses = messages.filter(
      (row) => row.conversationId === conversationId,
    );
    const safeMessages = await allowedHistoryCandidates(
      messages.filter((row) => historyDelivery(row, witnesses) !== "excluded"),
    );
    const normalizedMessages: AgentMessage[] = safeMessages
      .reverse()
      .flatMap((message) => {
        const projected = projectDeliveryHistoryMessage(message, witnesses);
        return projected ? [projected] : [];
      });
    const shop =
      conversation.checkoutRecovery?.shop.domain ?? conversation.shop?.domain;
    if (!shop) {
      throw new Error(`Conversation ${conversation.id} has no shop ownership`);
    }

    return {
      conversationId: conversation.id,

      shop: shop,

      type: conversation.type,

      version: conversation.inboundVersion,

      languageTag: conversation.languageTag,

      languageSource: fromPrismaLanguageSource(conversation.languageSource),

      // Do not replay summaries without a persisted moderation identity.
      summary: null,

      messages: normalizedMessages,
    };
  }

  async hasChanged(
    lease: ConversationTurnLease,
    now = Date.now(),
  ): Promise<boolean> {
    const conversation = await prisma.conversation.findUnique({
      where: { id: lease.conversationId },
      select: turnLeaseSelect,
    });
    return !isCurrentTurnLease(conversation, lease, now);
  }

  async applyDetectedLanguage({
    lease,
    message,
    detectedLanguageTag,
    detectedLanguageConfidence,
  }: {
    lease: ConversationTurnLease;
    message: string;
    detectedLanguageTag: string | null;
    detectedLanguageConfidence: number | null;
  }): Promise<boolean> {
    const { conversationId, inboundVersion: version } = lease;
    const conversation = await prisma.conversation.findUniqueOrThrow({
      where: { id: conversationId },
      select: {
        inboundVersion: true,
        languageTag: true,
        languageSource: true,
        checkoutRecoveryId: true,
        processingLeaseExpiresAt: true,
      },
    });

    const hasDetectionCandidate =
      detectedLanguageTag !== null || detectedLanguageConfidence !== null;

    if (conversation.inboundVersion !== version) {
      if (hasDetectionCandidate) {
        this.serviceLogger.debug("whatsapp.language.detection_rejected", {
          conversationId,
          observedVersion: version,
          currentInboundVersion: conversation.inboundVersion,
          currentLanguageTag: conversation.languageTag,
          detectedLanguageTag,
          detectedLanguageConfidence,
          reason: "stale-turn",
        });
      }
      return false;
    }

    const language = this.languageService.evaluateDetectedLanguage({
      recoveryConversation: !!conversation.checkoutRecoveryId,
      message,
      currentLanguageTag: conversation.languageTag,
      currentLanguageSource: fromPrismaLanguageSource(
        conversation.languageSource,
      ),
      detectedLanguageTag,
      detectedLanguageConfidence,
    });

    if (!language.changed) {
      if (hasDetectionCandidate) {
        this.serviceLogger.debug("whatsapp.language.detection_rejected", {
          conversationId,
          observedVersion: version,
          currentLanguageTag: conversation.languageTag,
          detectedLanguageTag,
          detectedLanguageConfidence,
          reason: language.reason,
        });
      }
      return false;
    }

    if (Date.now() >= (conversation.processingLeaseExpiresAt?.getTime() ??
      lease.claimedAt.getTime() + PROCESSING_LEASE_MS)) return false;
    const updated = await prisma.conversation.updateMany({
      where: {
        ...turnLeaseWhere(lease),
        inboundVersion: version,
      },
      data: {
        languageTag: language.languageTag,
        languageSource: toPrismaLanguageSource(language.languageSource),
      },
    });

    if (updated.count !== 1) {
      this.serviceLogger.debug("whatsapp.language.detection_rejected", {
        conversationId,
        observedVersion: version,
        currentLanguageTag: conversation.languageTag,
        detectedLanguageTag,
        detectedLanguageConfidence,
        reason: "stale-processing-lease",
      });
      return false;
    }

    this.serviceLogger.info("whatsapp.language.changed", {
      conversationId,
      observedVersion: version,
      previousLanguageTag: conversation.languageTag,
      languageTag: language.languageTag,
      languageSource: language.languageSource,
    });
    return true;
  }

  /**
   * Every CheckoutRecovery can have one RECOVERY
   * conversation.
   *
   * This requires:
   *
   * @@unique([checkoutRecoveryId, type])
   */
  async getOrCreateRecoveryConversation(
    checkoutRecoveryId: string,
    internationalContext?: InternationalContext,
  ) {
    const recovery = await prisma.checkoutRecovery.findUniqueOrThrow({
      where: { id: checkoutRecoveryId },
      select: { shop: { select: { id: true, defaultLanguageTag: true } } },
    });
    const language = this.languageService.resolveInitialLanguage({
      currentLanguageTag: null,
      currentLanguageSource: null,
      explicitLanguageTag:
        internationalContext?.languageSource === "customer-explicit"
          ? internationalContext.languageTag
          : null,
      shopifyLanguageTag:
        internationalContext?.languageSource === "shopify"
          ? internationalContext.languageTag
          : null,
      merchantLanguageTag: recovery.shop.defaultLanguageTag ?? null,
    });
    return prisma.conversation.upsert({
      where: { checkoutRecoveryId },

      create: {
        shopId: recovery.shop.id,
        checkoutRecoveryId,
        type: "RECOVERY",
        languageTag: language.languageTag,
        languageSource: toPrismaLanguageSource(language.languageSource),
        ...(internationalContext
          ? {
              countryCode: internationalContext.countryCode,
              currencyCode: internationalContext.currencyCode,
              timeZone: internationalContext.timeZone,
            }
          : {}),
      },

      update: {},
    });
  }
}

function toPrismaLanguageSource(
  source: InternationalContext["languageSource"],
):
  | "CUSTOMER_EXPLICIT"
  | "DETECTED"
  | "SHOPIFY"
  | "MERCHANT_DEFAULT"
  | "PLATFORM_DEFAULT"
  | null {
  if (!source) return null;
  return source.replaceAll("-", "_").toUpperCase() as ReturnType<
    typeof toPrismaLanguageSource
  >;
}

function fromPrismaLanguageSource(
  source:
    | "CUSTOMER_EXPLICIT"
    | "DETECTED"
    | "SHOPIFY"
    | "MERCHANT_DEFAULT"
    | "PLATFORM_DEFAULT"
    | null
    | undefined,
): InternationalContext["languageSource"] {
  if (!source) return null;
  return source.toLowerCase().replaceAll("_", "-") as NonNullable<
    InternationalContext["languageSource"]
  >;
}

export const conversationService = new ConversationService();
