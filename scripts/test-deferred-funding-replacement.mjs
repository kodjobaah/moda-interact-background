import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canonicalReplacementSourceKey,
  fundingOwnerSnapshot,
  originalPurchasedLotUsable,
  sameFundingOwner,
} from "../src/domain/deferred-funding-replacement.ts";
const owner = {
  counterId: "counter",
  billingPeriodEntitlementCounterId: null,
  purchasedCreditPurchaseId: "lot",
  promotionalCreditGrantId: null,
};
const keys = {
  logicalKey: "canonical",
  allocationKey: "scratch",
  allocatedSourceKey: "scratch",
  paidPeriodId: null,
};
test("canonical replacement retains the action identity rather than the scratch allocation", () => {
  assert.equal(canonicalReplacementSourceKey(keys), "canonical");
  assert.equal(
    canonicalReplacementSourceKey({
      ...keys,
      paidPeriodId: "period-2",
      allocatedSourceKey: "paid-included:period-2:scratch",
    }),
    "paid-included:period-2:canonical",
  );
});
for (const [label, overrides] of Object.entries({
  wrongPeriod: {
    paidPeriodId: "period-2",
    allocatedSourceKey: "paid-included:period-1:scratch",
  },
  unknownKey: { allocatedSourceKey: "foreign" },
  unboundPaid: { allocatedSourceKey: "paid-included:period-2:scratch" },
  sameKey: { logicalKey: "scratch" },
  emptyPeriod: { paidPeriodId: "" },
  emptyAllocation: { allocationKey: "" },
})) {
  test(`rejects ${label} allocation identity`, () =>
    assert.equal(
      canonicalReplacementSourceKey({ ...keys, ...overrides }),
      null,
    ));
}
test("audit snapshot contains only the four owner bindings", () => {
  assert.deepEqual(
    fundingOwnerSnapshot({ ...owner, status: "RELEASED", sourceKey: "old" }),
    owner,
  );
  assert.ok(sameFundingOwner(owner, { ...owner }));
});
for (const field of Object.keys(owner)) {
  test(`a changed ${field} is a different owner even when the source key stays the same`, () =>
    assert.equal(
      sameFundingOwner(owner, { ...owner, [field]: "different" }),
      false,
    ));
}
const lot = { status: "ACTIVE", currentAmount: 3, reservedAmount: 2 };
test("only spendable quantity on the exact active lot can be reused", () => {
  assert.ok(originalPurchasedLotUsable(lot, 1));
  assert.equal(originalPurchasedLotUsable(lot, 2), false);
});
for (const [label, input, quantity] of [
  ["missing", null, 1],
  ["withdrawn", { ...lot, status: "WITHDRAWN" }, 1],
  ["consumed", { ...lot, status: "COMPLETED" }, 1],
  ["negative reservation", { ...lot, reservedAmount: -1 }, 1],
  ["fractional quantity", lot, 0.5],
  ["zero quantity", lot, 0],
  ["invalid amount", { ...lot, currentAmount: NaN }, 1],
]) {
  test(`does not reuse ${label} lot`, () =>
    assert.equal(originalPurchasedLotUsable(input, quantity), false));
}
