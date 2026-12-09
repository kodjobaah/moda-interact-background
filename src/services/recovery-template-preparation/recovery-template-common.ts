import { readRecoveryCommonReference } from "../recovery-multipart/common-layout-policy.js";
import { type CommonRecoveryLayoutReference } from "@modainteract/moda-interact-shared/commerce/presentation";
import { currentCommonReferenceMatches } from "../recovery-multipart/common-layout.js";
import { recoveryDatabase } from "../recovery-conversation/recovery-conversation.sql.js";
/** Read only the explicit Admin-owned reference. Missing on a frozen legacy
 * source remains legacy; malformed explicit data never falls back. */
export function readMetaCommonReference(
  raw: unknown,
):
  | { kind: "absent" }
  | { kind: "invalid" }
  | {
      kind: "present";
      reference: CommonRecoveryLayoutReference;
      shopIdentityInImage?: true;
    } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { kind: "absent" };
  const authoring = (raw as Record<string, unknown>).authoring;
  if (
    !authoring ||
    typeof authoring !== "object" ||
    Array.isArray(authoring) ||
    !Object.hasOwn(authoring, "commonLayout")
  )
    return { kind: "absent" };
  const authored = authoring as Record<string, unknown>;
  const parsed = readRecoveryCommonReference(authored.commonLayout);
  return parsed.kind === "ok"
    ? {
        kind: "present",
        reference: parsed.reference,
        ...(authored.shopIdentityInImage === true && {
          shopIdentityInImage: true as const,
        }),
      }
    : { kind: "invalid" };
}
export const currentMetaCommonReference = (
  reference: CommonRecoveryLayoutReference,
) =>
  recoveryDatabase.$transaction((tx) =>
    currentCommonReferenceMatches(tx, reference),
  );
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import {
  commonLayoutVariables,
  type CommonLayoutVariables,
} from "../recovery-multipart/common-layout.js";
export type MetaCommonIdentity = {
  reference: CommonRecoveryLayoutReference;
  variables: CommonLayoutVariables;
  parameters: { header: readonly string[]; body: readonly string[] };
};
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
export function readMetaCommonIdentity(
  raw: unknown,
  shopId: string,
): MetaCommonIdentity | null {
  if (
    !object(raw) ||
    Object.keys(raw).length !== 3 ||
    !object(raw.variables) ||
    !object(raw.parameters) ||
    Object.keys(raw.variables).length !== 3 ||
    Object.keys(raw.parameters).length !== 2
  )
    return null;
  const ref = readRecoveryCommonReference(raw.reference);
  if (ref.kind !== "ok") return null;
  const v = raw.variables;
  const variables =
    typeof v["shop.name"] === "string" &&
    typeof v["shop.websiteUrl"] === "string" &&
    typeof v["checkout.url"] === "string"
      ? commonLayoutVariables(
          shopId,
          v["shop.websiteUrl"],
          v["shop.name"],
          v["checkout.url"],
        )
      : null;
  if (!variables || canonicalJson(variables) !== canonicalJson(v)) return null;
  const { header, body } = raw.parameters;
  if (
    !Array.isArray(header) ||
    !Array.isArray(body) ||
    header.length > 1 ||
    body.length > 10 ||
    [...header, ...body].some((x) => typeof x !== "string" || x.length > 4096)
  )
    return null;
  return { reference: ref.reference, variables, parameters: { header, body } };
}
export function commonTemplateParametersMatch(
  common: MetaCommonIdentity,
  bindings: unknown,
  actual?: { header: readonly string[]; body: readonly string[] },
  options?: {
    shopIdentityInImage?: true;
    report?: (check: string) => void;
  },
): boolean {
  const reject = (check: string) => {
    options?.report?.(check);
    return false;
  };
  if (!actual) return reject("commonDispatchParametersMissing");
  if (!object(bindings)) return reject("commonBindingsInvalid");
  if (canonicalJson(common.parameters) !== canonicalJson(actual))
    return reject("commonDispatchParametersDifferFromPrepared");
  const seen: string[] = [];
  for (const section of ["header", "body"] as const) {
    const rows = bindings[section];
    if (!Array.isArray(rows))
      return reject(`commonBindingsSectionInvalid:${section}`);
    for (const row of rows) {
      if (
        !object(row) ||
        typeof row.variable !== "string" ||
        typeof row.position !== "number"
      )
        return reject(`commonBindingInvalid:${section}`);
      if (Object.hasOwn(common.variables, row.variable)) {
        const key = row.variable as keyof CommonLayoutVariables;
        if (
          common.parameters[section][row.position - 1] !== common.variables[key]
        )
          return reject(`commonBoundVariableMismatch:${key}`);
        seen.push(key);
      }
    }
  }
  const missing = Object.keys(common.variables).filter(
    (key) =>
      !seen.includes(key) &&
      !(key === "shop.name" && options?.shopIdentityInImage),
  );
  missing.forEach((key) =>
    options?.report?.(`commonVariableBindingMissing:${key}`),
  );
  return missing.length === 0;
}
