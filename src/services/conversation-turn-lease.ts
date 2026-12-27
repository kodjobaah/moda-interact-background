import type { Prisma } from "@prisma/client";

export const PROCESSING_LEASE_MS = 120_000;

export type ConversationTurnLease = Readonly<{
  conversationId: string;
  inboundVersion: number;
  claimedAt: Date;
}>;

type ProcessingState = {
  processingInboundVersion: number | null;
  processingStartedAt: Date | null;
  processingLeaseExpiresAt?: Date | null;
};

export const turnLeaseSelect = {
  inboundVersion: true,
  processingInboundVersion: true,
  processingStartedAt: true,
  processingLeaseExpiresAt: true,
} as const;

export function turnLeaseWhere(lease: ConversationTurnLease) {
  return {
    id: lease.conversationId,
    processingInboundVersion: lease.inboundVersion,
    processingStartedAt: lease.claimedAt,
  };
}

export function ownsTurnLease(
  state: ProcessingState | null,
  lease: ConversationTurnLease,
): boolean {
  return (
    state?.processingInboundVersion === lease.inboundVersion &&
    state.processingStartedAt?.getTime() === lease.claimedAt.getTime()
  );
}

export function isCurrentTurnLease(
  state: (ProcessingState & { inboundVersion: number }) | null,
  lease: ConversationTurnLease,
  now = Date.now(),
): boolean {
  return (
    state?.inboundVersion === lease.inboundVersion &&
    ownsTurnLease(state, lease) &&
    now < (state.processingLeaseExpiresAt?.getTime() ??
      lease.claimedAt.getTime() + PROCESSING_LEASE_MS)
  );
}

/** Writers that also lock Shop/recovery rows must acquire those locks first. */
export async function lockTurnLease(
  tx: Pick<Prisma.TransactionClient, "$queryRawUnsafe">,
  lease: ConversationTurnLease,
  options: { allowObsoleteInbound?: true } = {},
): Promise<boolean> {
  const [row] = await tx.$queryRawUnsafe<
    (ProcessingState & { inboundVersion: number })[]
  >(
    `SELECT "inboundVersion", "processingInboundVersion", "processingStartedAt",
      "processingLeaseExpiresAt"
      FROM "whatsapp"."Conversation" WHERE "id"=$1 FOR UPDATE`,
    lease.conversationId,
  );
  return options.allowObsoleteInbound &&
    row &&
    row.inboundVersion > lease.inboundVersion
    ? ownsTurnLease(row ?? null, lease)
    : isCurrentTurnLease(row ?? null, lease);
}

export class TurnLeaseLostError extends Error {
  constructor() {
    super("The conversation turn lease is no longer current");
    this.name = "TurnLeaseLostError";
  }
}
