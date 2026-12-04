import type { Prisma } from "@prisma/client";
/** Shared repository-local mixed-history window; moderation must not scan farther. */
export const commerceHistoryVisible: Prisma.ConversationMessageWhereInput = {
  contentType: { not: "UNSUPPORTED" },
  transcriptionStatus: { in: ["NOT_REQUIRED", "COMPLETED"] },
  OR: [
    {
      direction: "INBOUND",
      senderType: "CUSTOMER",
      processableAt: { not: null },
    },
    {
      direction: "OUTBOUND",
      sentAt: { not: null },
      status: { in: ["SENT", "DELIVERED", "READ"] },
    },
  ],
};

export function priorCommerceHistorySelection(
  conversationId: string,
  boundary: Date,
  anchor?: { id: string; createdAt: Date },
): {
  where: Prisma.ConversationMessageWhereInput;
  orderBy: Prisma.ConversationMessageOrderByWithRelationInput[];
  take: number;
} {
  const before: Prisma.ConversationMessageWhereInput[] = [
    { direction: "OUTBOUND", createdAt: { lt: boundary } },
    { direction: "INBOUND", processableAt: { lt: boundary } },
  ];
  if (anchor) {
    // Keep stable predecessors at equal readiness without substituting provider
    // event time for an inbound message's readiness.
    before.push({
      direction: "OUTBOUND",
      createdAt: boundary,
      id: { lt: anchor.id },
    });
    before.push({
      direction: "INBOUND",
      processableAt: boundary,
      OR: [
        { createdAt: { lt: anchor.createdAt } },
        { createdAt: anchor.createdAt, id: { lt: anchor.id } },
      ],
    });
  }
  return {
    where: { AND: [commerceHistoryVisible, { conversationId, OR: before }] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 20,
  };
}

/** Inbound readiness is independent of provider chronology. Outbound history
 * retains its own creation time; no fallback for unadmitted inbound rows. */
export type CommerceHistoryActivity = {
  id: string;
  createdAt?: Date;
  direction?: string;
  processableAt?: Date | null;
};
export function commerceHistoryActivityAt(
  row: CommerceHistoryActivity,
): Date | undefined {
  return row.direction === "INBOUND"
    ? (row.processableAt ?? undefined)
    : row.createdAt;
}
export function orderCommerceHistory<T extends CommerceHistoryActivity>(
  rows: readonly T[],
): T[] {
  return [...rows].sort((a, b) => {
    const left = commerceHistoryActivityAt(a)?.getTime(),
      right = commerceHistoryActivityAt(b)?.getTime();
    // Unit/adaptor rows without timestamps retain their explicitly supplied order.
    if (left === undefined || right === undefined) return 0;
    return (
      left - right ||
      (a.createdAt?.getTime() ?? left) - (b.createdAt?.getTime() ?? right) ||
      a.id.localeCompare(b.id)
    );
  });
}
