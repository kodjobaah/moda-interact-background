/** Compare authoritative identities and revisions, not entire JSON snapshots. */
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sameFields(left: unknown, right: unknown, keys: readonly string[]) {
  const a = record(left);
  const b = record(right);
  return !!a && !!b && keys.every((key) => a[key] === b[key]);
}

export function sameRoutingCandidateOptions(left: unknown, right: unknown) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((candidate, index) => {
      const row = record(candidate);
      return (
        !!row &&
        ["conversationId", "routeId", "shopId", "optionKey"].every(
          (key) => typeof row[key] === "string" && !!row[key],
        ) &&
        Number.isSafeInteger(row.controlRevision) &&
        sameFields(row, right[index], [
          "conversationId",
          "routeId",
          "shopId",
          "optionKey",
          "controlRevision",
        ])
      );
    })
  );
}

export function sameRoutingPromptRevision(left: unknown, right: unknown) {
  return sameFields(left, right, ["revisionId", "contentHash"]);
}

export function sameRoutingResolvedModel(left: unknown, right: unknown) {
  return sameFields(left, right, [
    "environment",
    "sourceScope",
    "sourceShopId",
    "catalogueEntryId",
    "provider",
    "providerModelId",
    "configurationSchemaVersion",
  ]);
}

export function sameRoutingConfiguration(left: unknown, right: unknown) {
  const a = record(left);
  const b = record(right);
  if (
    !a ||
    !b ||
    !sameFields(a, b, [
      "schemaVersion",
      "rowId",
      "version",
      "environment",
      "verifiedShopId",
    ]) ||
    !sameRoutingPromptRevision(a.prompt, b.prompt)
  )
    return false;
  if (a.model == null || b.model == null) return a.model === b.model;
  const am = record(a.model);
  const bm = record(b.model);
  return (
    !!am &&
    !!bm &&
    sameFields(am, bm, [
      "catalogueEditVersion",
      "availabilityId",
      "availabilityEditVersion",
      "selectionSource",
    ]) &&
    sameRoutingResolvedModel(am.resolved, bm.resolved)
  );
}

export function sameRoutingTemplate(left: unknown, right: unknown) {
  return sameFields(left, right, [
    "definitionId",
    "localeId",
    "languageTag",
    "sourceHash",
    "contentHash",
    "slotEditVersion",
    "preparedHash",
  ]);
}

export type RoutingModerationReference = Readonly<{ id: string; hash: string }>;

export function validRoutingModerationReference(
  value: unknown,
): value is RoutingModerationReference {
  const row = record(value);
  return (
    !!row &&
    typeof row.id === "string" &&
    !!row.id &&
    typeof row.hash === "string" &&
    /^[a-f0-9]{64}$/.test(row.hash)
  );
}

export function sameRoutingModerationReference(left: unknown, right: unknown) {
  return (
    validRoutingModerationReference(left) &&
    validRoutingModerationReference(right) &&
    left.id === right.id &&
    left.hash === right.hash
  );
}

/** Scores and categories are read from the committed assessment, never from
 * caller-owned data. The reference and revision provenance must still match. */
export function sameRoutingAssessment(left: unknown, right: unknown) {
  if (left == null || right == null) return left == null && right == null;
  const a = record(left);
  const b = record(right);
  if (
    !a ||
    !b ||
    !sameRoutingModerationReference(a, b) ||
    !sameFields(a, b, [
      "policyVersion",
      "requestedModel",
      "returnedModel",
      "providerRequestId",
    ])
  )
    return false;
  const ar = a.operationRows;
  const br = b.operationRows;
  return (
    Array.isArray(ar) &&
    Array.isArray(br) &&
    ar.length === br.length &&
    ar.every((row, index) => sameFields(row, br[index], ["id", "version"]))
  );
}
