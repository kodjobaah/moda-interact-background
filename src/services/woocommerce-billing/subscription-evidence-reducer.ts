export type FinancialEvidence = {
  health: "ACTIVE" | "PAUSED";
  providerAt: Date;
  coverageStartAt?: Date;
  coverageEndAt: Date | null;
  paymentId: string | null;
};

export type FinancialEvidenceReduction =
  | { kind: "none" }
  | { kind: "resolved"; evidence: FinancialEvidence }
  | { kind: "conflict"; reason: "CONTRADICTORY_FINANCIAL_EVIDENCE" };

export function reduceFinancialEvidence(
  observations: readonly FinancialEvidence[],
): FinancialEvidenceReduction {
  if (observations.length === 0) return { kind: "none" };

  const latestAt = Math.max(
    ...observations.map(({ providerAt }) => providerAt.getTime()),
  );
  const latest = observations.filter(
    ({ providerAt }) => providerAt.getTime() === latestAt,
  );
  const current =
    latest.find(({ coverageStartAt }) => coverageStartAt) ?? latest[0];
  if (!current || !Number.isFinite(latestAt)) {
    return { kind: "conflict", reason: "CONTRADICTORY_FINANCIAL_EVIDENCE" };
  }

  const agrees = latest.every(
    (evidence) =>
      evidence.health === current.health &&
      (!evidence.coverageStartAt ||
        evidence.coverageStartAt.getTime() ===
          current.coverageStartAt?.getTime()) &&
      evidence.coverageEndAt?.getTime() === current.coverageEndAt?.getTime() &&
      evidence.paymentId === current.paymentId,
  );
  return agrees
    ? { kind: "resolved", evidence: current }
    : { kind: "conflict", reason: "CONTRADICTORY_FINANCIAL_EVIDENCE" };
}
