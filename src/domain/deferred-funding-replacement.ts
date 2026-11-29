type FundingOwner = {
  counterId: string | null;
  billingPeriodEntitlementCounterId: string | null;
  purchasedCreditPurchaseId: string | null;
  promotionalCreditGrantId: string | null;
};

export function fundingOwnerSnapshot(owner: FundingOwner): FundingOwner {
  return {
    counterId: owner.counterId,
    billingPeriodEntitlementCounterId: owner.billingPeriodEntitlementCounterId,
    purchasedCreditPurchaseId: owner.purchasedCreditPurchaseId,
    promotionalCreditGrantId: owner.promotionalCreditGrantId,
  };
}

export function sameFundingOwner(a: FundingOwner, b: FundingOwner): boolean {
  return (
    a.counterId === b.counterId &&
    a.billingPeriodEntitlementCounterId ===
      b.billingPeriodEntitlementCounterId &&
    a.purchasedCreditPurchaseId === b.purchasedCreditPurchaseId &&
    a.promotionalCreditGrantId === b.promotionalCreditGrantId
  );
}

/** The scratch allocation is transaction-local. Its owner must be copied to
 * the existing canonical reservation, never retained under a second key. */
export function canonicalReplacementSourceKey(input: {
  logicalKey: string;
  allocationKey: string;
  allocatedSourceKey: string;
  paidPeriodId: string | null;
}): string | null {
  const { logicalKey, allocationKey, allocatedSourceKey, paidPeriodId } = input;
  if (
    !logicalKey ||
    !allocationKey ||
    logicalKey === allocationKey ||
    paidPeriodId === ""
  )
    return null;
  const prefix = paidPeriodId === null ? "" : `paid-included:${paidPeriodId}:`;
  return allocatedSourceKey === `${prefix}${allocationKey}`
    ? `${prefix}${logicalKey}`
    : null;
}

export function originalPurchasedLotUsable(
  lot: { status: string; currentAmount: number; reservedAmount: number } | null,
  quantity: number,
): boolean {
  return (
    !!lot &&
    lot.status === "ACTIVE" &&
    Number.isSafeInteger(lot.currentAmount) &&
    Number.isSafeInteger(lot.reservedAmount) &&
    Number.isSafeInteger(quantity) &&
    quantity > 0 &&
    lot.reservedAmount >= 0 &&
    lot.currentAmount - lot.reservedAmount >= quantity
  );
}
