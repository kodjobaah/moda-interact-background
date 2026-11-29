import { Prisma, type PrismaClient } from "@prisma/client";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import { isValidRecoveryDeliveryRetryConfig } from "../../domain/recovery-outreach-retry-policy.js";
import {
  findAutomaticRepairEvidence,
  readCurrentRepairConfiguration,
  verifyAutomaticRepairEvidence,
  type SenderConfigurationIdentity,
} from "./automatic-repair-evidence.js";
import { initialOutreachDiagnostic } from "./error-diagnostic.js";

type Database = Pick<
  PrismaClient,
  "$transaction" | "recoveryOutreachRetryIntent"
>;
type ReadSender = () => Promise<SenderConfigurationIdentity | null>;
export class RecoveryRetryAutomaticRepairService {
  constructor(
    private readonly db: Database,
    private readonly log: StructuredLogger,
    private readonly environment: string,
    private readonly readSender: ReadSender,
    private readonly clock = () => new Date(),
  ) {}

  async runPage(input: { limit: number; afterId?: string }) {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 250
    )
      throw new RangeError("Invalid automatic repair page size");
    const rows = await this.db.recoveryOutreachRetryIntent.findMany({
      where: {
        policy: "REPAIR_REQUIRED",
        providerFailureCode: "190",
        cancelledAt: null,
        repairResolution: { is: null },
        ...(input.afterId ? { id: { gt: input.afterId } } : {}),
      },
      select: { id: true },
      orderBy: { id: "asc" },
      take: input.limit,
    });
    const next = rows.length === input.limit ? rows.at(-1)!.id : null;
    if (!rows.length) return { changed: 0, errors: 0, next };
    // Validate/decrypt once outside any database transaction; keep only the
    // immutable row identity, revision and account, never the token itself.
    const sender = await this.readSender();
    if (!sender) return { changed: 0, errors: 0, next };
    let changed = 0,
      errors = 0;
    for (const { id } of rows) {
      try {
        const evidence = await this.reconsider(id, sender);
        if (evidence) {
          changed++;
          this.log.info("recovery.delivery_retry.automatic_repair_recorded", {
            retryIntentId: id,
            providerFailureCode: evidence.providerFailureCode,
            configurationVersion: evidence.configurationVersion,
            evidenceMessageId: evidence.evidenceMessageId,
            evidenceReceiptId: evidence.evidenceReceiptId,
            resolvedAt: evidence.resolvedAt.toISOString(),
          });
        }
      } catch (error) {
        errors++;
        this.log.error("recovery.delivery_retry.automatic_repair_failed", {
          retryIntentId: id,
          sourceError: initialOutreachDiagnostic(error),
        });
      }
    }
    return { changed, errors, next };
  }

  async reconsider(intentId: string, sender: SenderConfigurationIdentity) {
    return this.db.$transaction(
      async (tx) => {
        const intent = await tx.recoveryOutreachRetryIntent.findUnique({
          where: { id: intentId },
          include: {
            repairResolution: true,
            automaticRepairEvidence: {
              orderBy: [{ resolvedAt: "desc" }, { id: "desc" }],
              take: 1,
            },
            failedMessage: true,
            failedAttempt: {
              include: {
                checkoutRecovery: {
                  select: {
                    generation: true,
                    lastExternalActivityAt: true,
                    status: true,
                    completedAt: true,
                    expiredAt: true,
                  },
                },
              },
            },
          },
        });
        if (
          !intent ||
          intent.policy !== "REPAIR_REQUIRED" ||
          intent.providerFailureCode !== "190" ||
          intent.cancelledAt ||
          intent.repairResolution
        )
          return null;
        const attempt = intent.failedAttempt;
        const recovery = attempt.checkoutRecovery;
        const failed = intent.failedMessage;
        if (
          attempt.status !== "FAILED" ||
          attempt.initiatedBy === "HUMAN" ||
          attempt.customerRespondedAt ||
          attempt.outboundMessageId !== failed.id ||
          failed.dispatchProviderAccountId !== sender.providerAccountId ||
          recovery.generation !== intent.expectedGeneration ||
          recovery.lastExternalActivityAt.getTime() !==
            intent.expectedLastExternalActivityAt.getTime() ||
          !["DETECTED", "MESSAGE_SENT"].includes(recovery.status) ||
          recovery.completedAt ||
          recovery.expiredAt
        )
          return null;
        const config = await tx.backgroundRuntimeConfig.findUnique({
          where: { id: "default" },
          select: {
            recoveryDeliveryTemporaryRetryDelayMinutes: true,
            recoveryDeliveryRateLimitRetryDelayMinutes: true,
            recoveryDeliveryMarketingRetryDelayMinutes: true,
            recoveryDeliveryMaxRetries: true,
          },
        });
        if (
          !isValidRecoveryDeliveryRetryConfig(config) ||
          !config.recoveryDeliveryMaxRetries
        )
          return null;
        const now = this.clock();
        const existing = intent.automaticRepairEvidence[0];
        if (
          existing &&
          (await verifyAutomaticRepairEvidence(tx, {
            failed,
            evidence: existing,
            environment: this.environment,
            now,
          }))
        )
          return null;
        const configuration = await readCurrentRepairConfiguration(
          tx,
          this.environment,
        );
        if (
          !configuration ||
          configuration.id !== sender.id ||
          configuration.version !== sender.version
        )
          return null;
        const evidence = await findAutomaticRepairEvidence(tx, {
          failed,
          configuration,
          now,
        });
        if (!evidence) return null;
        // Do not release a repair if the exact evidence is already recorded but
        // invalid. Never overwrite history or create an audit row on replay.
        if (
          await tx.recoveryOutreachRetryAutomaticRepairEvidence.findFirst({
            where: {
              intentId,
              configurationId: evidence.configurationId,
              configurationVersion: evidence.configurationVersion,
              evidenceReceiptId: evidence.evidenceReceiptId,
            },
            select: { id: true },
          })
        )
          return null;
        const changed = await tx.recoveryOutreachRetryIntent.updateMany({
          where: {
            id: intentId,
            policy: "REPAIR_REQUIRED",
            providerFailureCode: "190",
            cancelledAt: null,
            repairResolution: { is: null },
            updatedAt: intent.updatedAt,
          },
          data: {
            notBeforeAt: new Date(
              Math.max(now.getTime(), intent.notBeforeAt?.getTime() ?? 0),
            ),
          },
        });
        if (changed.count !== 1) return null;
        await tx.recoveryOutreachRetryAutomaticRepairEvidence.create({
          data: { intentId, ...evidence },
        });
        return evidence;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }
}
