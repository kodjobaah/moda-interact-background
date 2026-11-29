import type { Prisma } from "@prisma/client";
import {
  canAutomaticallyReconsiderCredentialFailure,
  isAutomaticCredentialRepairEvidence,
  type FailedRepairMessage,
  type RepairConfiguration,
} from "../../domain/recovery-retry-automatic-repair.js";

type Tx = Prisma.TransactionClient;
export type AutomaticRepairEvidence = {
  providerFailureCode: string;
  configurationId: string;
  configurationVersion: number;
  configurationUpdatedAt: Date;
  evidenceMessageId: string;
  evidenceReceiptId: string;
  resolvedAt: Date;
};
export type SenderConfigurationIdentity = {
  id: string;
  version: number;
  providerAccountId: string;
};
const messageSelect = {
  id: true,
  providerMessageId: true,
  dispatchProviderAccountId: true,
  dispatchProviderPhoneNumberId: true,
  direction: true,
  status: true,
  providerDispatchAdmittedAt: true,
  sentAt: true,
  deliveredAt: true,
  readAt: true,
  failedAt: true,
  providerFailureCode: true,
} as const;

/** Metadata only. Keep the current configuration stable until the surrounding
 * transaction commits. Neither encrypted nor plaintext secrets enter evidence. */
export async function readCurrentRepairConfiguration(
  tx: Tx,
  environment: string,
): Promise<RepairConfiguration | null> {
  const rows = await tx.$queryRaw<
    RepairConfiguration[]
  >`SELECT id, version, "updatedAt"
    FROM public."PlatformConfiguration" WHERE environment=${environment} AND key='messaging.sender'
    AND value->>'kind'='sealed' FOR SHARE`;
  return rows.length === 1 ? rows[0]! : null;
}

async function hasNewerCredentialFailure(
  tx: Tx,
  failed: FailedRepairMessage,
  after: Date,
  now: Date,
): Promise<boolean> {
  return !!(await tx.conversationMessage.findFirst({
    where: {
      direction: "OUTBOUND",
      status: "FAILED",
      providerFailureCode: "190",
      dispatchProviderAccountId: failed.dispatchProviderAccountId,
      dispatchProviderPhoneNumberId: failed.dispatchProviderPhoneNumberId,
      failedAt: { gte: after, lte: now },
      deliveredAt: null,
      readAt: null,
    },
    select: { id: true },
  }));
}

export async function findAutomaticRepairEvidence(
  tx: Tx,
  input: {
    failed: FailedRepairMessage;
    configuration: RepairConfiguration;
    now: Date;
  },
) {
  const { failed, configuration, now } = input;
  if (!canAutomaticallyReconsiderCredentialFailure(failed, configuration, now))
    return null;
  // Query only confirmed root delivery facts from the exact sender. Bounded
  // candidates avoid an unbounded scan if malformed evidence is present.
  const candidates = await tx.conversationMessage.findMany({
    where: {
      id: { not: failed.id },
      direction: "OUTBOUND",
      status: { in: ["DELIVERED", "READ"] },
      providerMessageId: { not: null },
      dispatchProviderAccountId: failed.dispatchProviderAccountId,
      dispatchProviderPhoneNumberId: failed.dispatchProviderPhoneNumberId,
      providerDispatchAdmittedAt: { gt: configuration.updatedAt, lte: now },
      failedAt: null,
      providerFailureCode: null,
    },
    select: messageSelect,
    orderBy: [{ providerDispatchAdmittedAt: "desc" }, { id: "desc" }],
    take: 20,
  });
  for (const message of candidates) {
    if (
      !message.providerMessageId ||
      !message.dispatchProviderAccountId ||
      !message.dispatchProviderPhoneNumberId ||
      !message.sentAt
    )
      continue;
    const receipt = await tx.conversationDeliveryStatusReceipt.findFirst({
      where: {
        providerMessageId: message.providerMessageId,
        providerAccountId: message.dispatchProviderAccountId,
        providerPhoneNumberId: message.dispatchProviderPhoneNumberId,
        partId: null,
        status: { in: ["DELIVERED", "READ"] },
        providerTimestamp: {
          gte: new Date(Math.floor(message.sentAt.getTime() / 1000) * 1000),
          lte: now,
        },
        receivedAt: { lte: now },
      },
      orderBy: [{ providerTimestamp: "asc" }, { id: "asc" }],
    });
    if (
      receipt &&
      isAutomaticCredentialRepairEvidence({
        failed,
        configuration,
        message,
        receipt,
        now,
      }) &&
      !(await hasNewerCredentialFailure(
        tx,
        failed,
        receipt.providerTimestamp,
        now,
      ))
    ) {
      return {
        providerFailureCode: "190",
        configurationId: configuration.id,
        configurationVersion: configuration.version,
        configurationUpdatedAt: configuration.updatedAt,
        evidenceMessageId: message.id,
        evidenceReceiptId: receipt.id,
        resolvedAt: now,
      };
    }
  }
  return null;
}

/** Re-check the exact stored proof, not just a previously written due date.
 * If the configuration changes, the positive message disappears, or the
 * receipt becomes inconsistent, automatic release fails closed. */
export async function verifyAutomaticRepairEvidence(
  tx: Tx,
  input: {
    failed: FailedRepairMessage;
    evidence: AutomaticRepairEvidence;
    environment: string;
    now: Date;
  },
): Promise<Date | null> {
  const { failed, evidence, environment, now } = input;
  if (
    failed.providerFailureCode !== "190" ||
    evidence.providerFailureCode !== "190" ||
    !Number.isFinite(evidence.resolvedAt.getTime()) ||
    evidence.resolvedAt > now ||
    !failed.failedAt ||
    evidence.resolvedAt < failed.failedAt
  )
    return null;
  const configuration = await readCurrentRepairConfiguration(tx, environment);
  if (
    !configuration ||
    configuration.id !== evidence.configurationId ||
    configuration.version !== evidence.configurationVersion ||
    configuration.updatedAt.getTime() !==
      evidence.configurationUpdatedAt.getTime()
  )
    return null;
  const [message, receipt] = await Promise.all([
    tx.conversationMessage.findUnique({
      where: { id: evidence.evidenceMessageId },
      select: messageSelect,
    }),
    tx.conversationDeliveryStatusReceipt.findUnique({
      where: { id: evidence.evidenceReceiptId },
    }),
  ]);
  return message &&
    receipt &&
    isAutomaticCredentialRepairEvidence({
      failed,
      configuration,
      message,
      receipt,
      now: evidence.resolvedAt,
    }) &&
    !(await hasNewerCredentialFailure(
      tx,
      failed,
      receipt.providerTimestamp,
      now,
    ))
    ? evidence.resolvedAt
    : null;
}
