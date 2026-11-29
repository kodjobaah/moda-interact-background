import assert from "node:assert/strict";
import { test } from "node:test";
import { isConfirmedInitialNonDelivery } from "../src/domain/whatsapp-recipient-failure.ts";
import { reconcileInitialNonDelivery } from "../src/services/recovery-delivery-compensation/initial-non-delivery.ts";

const sentAt = new Date("2026-11-28T11:22:37.757Z");
const failure = {
  id: "failed-message",
  status: "FAILED",
  providerMessageId: "wamid-accepted",
  sentAt,
  failedAt: new Date("2026-11-28T11:22:39Z"),
  deliveredAt: null,
  readAt: null,
  providerFailureCode: "131049",
  providerDispatchKey: "permit",
  providerDispatchAdmittedAt: sentAt,
  providerDispatchControlRevision: 0,
};
const progress = {
  kind: "failed",
  disposition: "confirmed-non-delivery",
  message: failure,
};

test("a prior HTTP acceptance does not invalidate confirmed negative delivery evidence", () => {
  assert.equal(isConfirmedInitialNonDelivery(failure), true);
});
test("a complete provider receipt is sufficient for a legacy message without a permit", () => {
  assert.equal(
    isConfirmedInitialNonDelivery({
      ...failure,
      providerDispatchKey: null,
      providerDispatchAdmittedAt: null,
      providerDispatchControlRevision: null,
    }),
    true,
  );
});
for (const [key, value] of [
  ["status", "PENDING"],
  ["providerMessageId", null],
  ["failedAt", null],
  ["deliveredAt", sentAt],
  ["readAt", sentAt],
  ["providerDispatchKey", null],
  ["providerDispatchAdmittedAt", null],
  ["providerDispatchControlRevision", null],
]) {
  test(`does not infer non-delivery from contradictory or missing ${key}`, () => {
    assert.equal(
      isConfirmedInitialNonDelivery({ ...failure, [key]: value }),
      false,
    );
  });
}
test("previously compensated history is not backfilled during initial continuation", async () => {
  await reconcileInitialNonDelivery(
    { ...progress, reconciliationRequired: false },
    {
      reconcileMessage: async () => {
        assert.fail("unexpected compensation replay");
      },
    },
  );
});
test("unsettled confirmed non-delivery calls only the exact compensation owner", async () => {
  const calls = [];
  await reconcileInitialNonDelivery(
    { ...progress, reconciliationRequired: true },
    {
      reconcileMessage: async (id) => {
        calls.push(id);
        return "restored-spendable";
      },
    },
  );
  assert.deepEqual(calls, [failure.id]);
});
for (const outcome of [
  "not-terminal",
  "not-recovery",
  "purchased-compensation-required",
]) {
  test(`unresolved compensation ${outcome} does not acknowledge the failure as settled`, async () => {
    await assert.rejects(
      reconcileInitialNonDelivery(
        { ...progress, reconciliationRequired: true },
        {
          reconcileMessage: async () => outcome,
        },
      ),
      new RegExp(outcome),
    );
  });
}
test("propagates the original database error", async () => {
  const error = Object.assign(new Error("Database transaction not found"), {
    code: "P2028",
  });
  await assert.rejects(
    reconcileInitialNonDelivery(
      { ...progress, reconciliationRequired: true },
      {
        reconcileMessage: async () => {
          throw error;
        },
      },
    ),
    (caught) => caught === error,
  );
});
