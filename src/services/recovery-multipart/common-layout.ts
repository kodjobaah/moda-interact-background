import { failedChecks } from "../recovery-template-integration/final-check-diagnostics.js";
import { readRecoveryCommonReference } from "./common-layout-policy.js";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import {
  renderPreparedWrapper,
  type CommonRecoveryLayoutReference,
  type VerifiedWrapperContext,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import {
  digest,
  readPreparedWrapper,
} from "../conversation-wrappers/projection.js";
import {
  readRecoveryShopHeader,
  verifiedRecoveryShopHeader,
  type RecoveryShopHeaderReceipt,
} from "../conversation-wrappers/recovery-shop-header.js";
import { validRecoveryCheckoutFooterUrl } from "../conversation-wrappers/recovery-checkout-footer.js";
import { trustedHttpsUrl } from "../conversation-wrappers/repository.js";
import {
  first,
  type SqlTransaction,
} from "../recovery-conversation/recovery-conversation.sql.js";
import {
  isCheckoutRecoveryWithinLifetime,
  parseCheckoutRecoveryLifetimeDays,
} from "../recovery-lifetime/checkout-recovery-lifetime.js";
export type CommonLayoutVariables = Readonly<{
  "shop.name": string;
  "shop.websiteUrl": string;
  "checkout.url": string;
}>;
export type CommonLayoutReceipt = Readonly<{
  schemaVersion: 2;
  kind: "RECOVERY_COMMON_LAYOUT";
  shopId: string;
  commonRef: CommonRecoveryLayoutReference;
  variables: CommonLayoutVariables;
  boundaries: Readonly<{ header: string; body: string; footer: string }>;
}>;
export type RecoveryLayoutReceipt =
  RecoveryShopHeaderReceipt | CommonLayoutReceipt;
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k));
/** Same owning saved-identity policy as the legacy header. Domain fallback is
 * explicit merchant identity, never a guessed display name or model value. */
export function commonLayoutVariables(
  shopId: string,
  domain: string,
  brandName: unknown,
  checkoutUrl: string,
): CommonLayoutVariables | null {
  const identity = verifiedRecoveryShopHeader(shopId, domain, brandName);
  if (
    !identity ||
    !validRecoveryCheckoutFooterUrl(checkoutUrl) ||
    trustedHttpsUrl(checkoutUrl, domain) !== checkoutUrl
  )
    return null;
  return {
    "shop.name": identity.name ?? new URL(identity.websiteUrl).hostname,
    "shop.websiteUrl": identity.websiteUrl,
    "checkout.url": checkoutUrl,
  };
}
/** Derive boundaries from the approved renderer's output. */
export function renderCommonLayoutBoundaries(
  reference: CommonRecoveryLayoutReference,
  variables: CommonLayoutVariables,
  body: string,
  shopId: string,
  conversationId = "",
  options?: {
    acceptExactAiEnvelope?: boolean;
    onRefusal?: (stage: string, reason: string) => void;
  },
): CommonLayoutReceipt["boundaries"] | null {
  if (readRecoveryCommonReference(reference).kind !== "ok") return null;
  const context: VerifiedWrapperContext = {
    conversationId,
    shopId,
    conversationLanguageTag: reference.languageTag,
    merchantLanguageTag: null,
    checkoutAvailable: true,
    variables,
  };
  const material = canonicalJson([reference.prepared, variables, body]);
  let marker: string | null = null;
  for (let i = 0; i < 4; i++) {
    const candidate = `__MODA_COMMON_BODY_${digest(`${material}:${i}`)}__`;
    if (!material.includes(candidate)) {
      marker = candidate;
      break;
    }
  }
  if (!marker) return null;
  const probe = renderPreparedWrapper({
    prepared: reference.prepared,
    context,
    responseBody: marker,
  });
  if (probe.kind !== "rendered") {
    options?.onRefusal?.("WRAPPER_PROBE", probe.reason);
    return null;
  }
  const at = probe.body.indexOf(marker);
  if (at < 0 || probe.body.lastIndexOf(marker) !== at) return null;
  const header = probe.body.slice(0, at),
    footer = probe.body.slice(at + marker.length);
  const actual = renderPreparedWrapper({
    prepared: reference.prepared,
    context,
    responseBody: body,
  });
  if (actual.kind !== "rendered") {
    if (options?.acceptExactAiEnvelope && actual.reason === "ALREADY_WRAPPED") {
      const answer = body.slice(header.length, body.length - footer.length);
      const verified = renderPreparedWrapper({
        prepared: reference.prepared,
        context,
        responseBody: answer,
      });
      if (verified.kind === "rendered" && verified.body === body)
        return { header, body: answer, footer };
    }
    options?.onRefusal?.("WRAPPER_BODY", actual.reason);
    return null;
  }
  return actual.body === header + body + footer
    ? { header, body, footer }
    : null;
}
export function readCommonLayoutReceipt(
  raw: unknown,
  conversationId = "",
): CommonLayoutReceipt | null {
  if (
    !object(raw) ||
    !exact(raw, [
      "schemaVersion",
      "kind",
      "shopId",
      "commonRef",
      "variables",
      "boundaries",
    ]) ||
    raw.schemaVersion !== 2 ||
    raw.kind !== "RECOVERY_COMMON_LAYOUT" ||
    typeof raw.shopId !== "string" ||
    !raw.shopId ||
    raw.shopId.length > 128 ||
    !object(raw.variables) ||
    !exact(raw.variables, ["shop.name", "shop.websiteUrl", "checkout.url"]) ||
    !object(raw.boundaries) ||
    !exact(raw.boundaries, ["header", "body", "footer"])
  )
    return null;
  const values = raw.variables;
  if (
    typeof values["shop.name"] !== "string" ||
    typeof values["shop.websiteUrl"] !== "string" ||
    typeof values["checkout.url"] !== "string"
  )
    return null;
  const normalized = commonLayoutVariables(
    raw.shopId,
    values["shop.websiteUrl"],
    values["shop.name"],
    values["checkout.url"],
  );
  if (!normalized || canonicalJson(normalized) !== canonicalJson(values))
    return null;
  const ref = readRecoveryCommonReference(raw.commonRef);
  if (ref.kind !== "ok") return null;
  const boundaries = raw.boundaries;
  if (
    !["header", "body", "footer"].every(
      (k) =>
        typeof boundaries[k] === "string" &&
        String(boundaries[k]).length <= 4096,
    ) ||
    typeof boundaries.body !== "string" ||
    !boundaries.body.trim()
  )
    return null;
  const rendered = renderCommonLayoutBoundaries(
    ref.reference,
    normalized,
    boundaries.body,
    raw.shopId,
    conversationId,
  );
  if (
    !rendered ||
    canonicalJson(rendered) !== canonicalJson(boundaries) ||
    rendered.header.length + rendered.body.length + rendered.footer.length >
      4096
  )
    return null;
  return {
    schemaVersion: 2,
    kind: "RECOVERY_COMMON_LAYOUT",
    shopId: raw.shopId,
    commonRef: ref.reference,
    variables: normalized,
    boundaries: rendered,
  };
}
export function readRecoveryLayoutReceipt(
  raw: unknown,
  conversationId = "",
): RecoveryLayoutReceipt | null {
  return (
    readRecoveryShopHeader(raw) ?? readCommonLayoutReceipt(raw, conversationId)
  );
}
export function commonLayoutBody(receipt: CommonLayoutReceipt): string {
  return (
    receipt.boundaries.header +
    receipt.boundaries.body +
    receipt.boundaries.footer
  );
}
export function humanCommonLayoutApplicationKey(input: {
  commandId: string;
  conversationId: string;
  shopId: string;
  slotEditVersion: number;
  textBody: string;
  body: string;
  receipt: CommonLayoutReceipt;
  composite?: {
    plan: import("@modainteract/moda-interact-shared/commerce/presentation").RecoveryCompositeMultipartDeliveryPlanV2;
    receipt: import("./composite.js").CompositeReceipt;
    policyRef:
      import("../conversation-brand-media.js").BrandMediaPolicyRef | null;
  };
}): string {
  return digest(
    canonicalJson({
      schemaVersion: 2,
      kind: "RECOVERY_COMMON_HUMAN_APPLICATION",
      ...input,
    }),
  );
}
/** Fresh authority only; pure reference snapshots are never their own grant.
 * Invoked within the existing Shop→Conversation final-permit transaction. */
export async function currentCommonLayoutMatches(
  tx: SqlTransaction,
  receipt: CommonLayoutReceipt,
  body: string,
  input: {
    shopId: string;
    conversationId: string;
    recoveryId?: string;
    slotEditVersion?: number;
    now?: Date;
  },
  report?: (...checks: string[]) => void,
): Promise<boolean> {
  const reject = (...checks: string[]) => {
    report?.(...checks);
    return false;
  };
  const parsed = readCommonLayoutReceipt(receipt, input.conversationId);
  if (!parsed) return reject("commonLayoutReceiptInvalid");
  if (parsed.shopId !== input.shopId) return reject("commonLayoutShopMismatch");
  if (commonLayoutBody(parsed) !== body)
    return reject("commonLayoutBodyMismatch");
  const shop = await first<{ domain: string; status: string }>(
    tx,
    `SELECT "domain","status"::text FROM "commerce"."Shop" WHERE "id"=$1 FOR SHARE`,
    input.shopId,
  );
  const brand = await first<{ brandName: string | null }>(
    tx,
    `SELECT "brandName" FROM "commerce"."ShopBrand" WHERE "shopId"=$1 FOR SHARE`,
    input.shopId,
  );
  const recovery = await first<{
    id: string;
    checkoutUrl: string | null;
    expiredAt: Date | null;
    lastExternalActivityAt: Date;
    status: string;
  }>(
    tx,
    `SELECT r."id",r."checkoutUrl",r."expiredAt",r."lastExternalActivityAt",r."status"::text
   FROM "commerce"."CheckoutRecovery" r JOIN "whatsapp"."Conversation" c ON c."checkoutRecoveryId"=r."id"
   WHERE c."id"=$1 AND r."shopId"=$2 AND (c."shopId" IS NULL OR c."shopId"=$2) FOR SHARE OF r`,
    input.conversationId,
    input.shopId,
  );
  const policy = await first<{ checkoutRecoveryLifetimeDays: number }>(
    tx,
    `SELECT "checkoutRecoveryLifetimeDays" FROM "public"."BackgroundRuntimeConfig" WHERE "id"='default' FOR SHARE`,
  );
  const now = input.now ?? new Date();
  let days: number;
  try {
    days = parseCheckoutRecoveryLifetimeDays(
      policy?.checkoutRecoveryLifetimeDays,
    );
  } catch {
    return reject("commonLayoutRecoveryLifetimePolicyInvalid");
  }
  if (!shop) return reject("commonLayoutShopMissing");
  if (shop.status !== "ACTIVE") return reject("commonLayoutShopInactive");
  if (!recovery) return reject("commonLayoutRecoveryMissing");
  const recoveryFailures = failedChecks({
    commonLayoutRecoveryIdMismatch:
      input.recoveryId !== undefined && recovery.id !== input.recoveryId,
    commonLayoutRecoveryStatusInvalid: ![
      "DETECTED",
      "MESSAGE_SENT",
      "ENGAGED",
    ].includes(recovery.status),
    commonLayoutRecoveryExpired:
      recovery.expiredAt !== null && recovery.expiredAt <= now,
    commonLayoutRecoveryOutsideLifetime: !isCheckoutRecoveryWithinLifetime({
      lastExternalActivityAt: recovery.lastExternalActivityAt,
      now,
      checkoutRecoveryLifetimeDays: days,
    }),
  });
  if (recoveryFailures.length) return reject(...recoveryFailures);
  const variables = commonLayoutVariables(
    input.shopId,
    shop.domain,
    brand?.brandName,
    trustedHttpsUrl(recovery.checkoutUrl, shop.domain) ?? "",
  );
  if (!variables) return reject("commonLayoutCurrentVariablesInvalid");
  const variableFailures = failedChecks({
    commonLayoutShopNameMismatch:
      variables["shop.name"] !== parsed.variables["shop.name"],
    commonLayoutShopWebsiteMismatch:
      variables["shop.websiteUrl"] !== parsed.variables["shop.websiteUrl"],
    commonLayoutCheckoutUrlMismatch:
      variables["checkout.url"] !== parsed.variables["checkout.url"],
  });
  if (variableFailures.length) return reject(...variableFailures);
  return currentCommonReferenceMatches(
    tx,
    parsed.commonRef,
    input.slotEditVersion,
    report,
  );
}
export async function currentCommonReferenceMatches(
  tx: SqlTransaction,
  ref: CommonRecoveryLayoutReference,
  slotEditVersion?: number,
  report?: (...checks: string[]) => void,
): Promise<boolean> {
  const reject = (...checks: string[]) => {
    report?.(...checks);
    return false;
  };
  const parsedRef = readRecoveryCommonReference(ref);
  if (parsedRef.kind !== "ok") return reject("commonReferenceInvalid");
  const active = await first<{
    definitionId: string;
    editVersion: number;
    sourceHash: string;
    kind: string;
    status: string;
    audience: string;
    publishedAt: Date | null;
    retiredAt: Date | null;
    sourceLanguageTag: string;
    astSchemaVersion: number;
    createdByAdminId: string;
  }>(
    tx,
    `SELECT slot."definitionId",slot."editVersion",def."sourceHash",def."kind"::text,def."status"::text,def."audience"::text,def."publishedAt",def."retiredAt",def."sourceLanguageTag",def."astSchemaVersion",def."createdByAdminId"
   FROM "whatsapp"."WhatsAppConversationWrapperActiveSlot" slot JOIN "whatsapp"."WhatsAppTemplateDefinition" def ON def."id"=slot."definitionId"
   WHERE slot."audience"='SHARED' FOR SHARE OF slot,def`,
  );
  if (!active) return reject("commonReferenceActiveSlotMissing");
  const slotFailures = failedChecks({
    commonReferenceDefinitionMismatch: active.definitionId !== ref.definitionId,
    commonReferenceSourceHashMismatch: active.sourceHash !== ref.sourceHash,
    commonReferenceAudienceInvalid: active.audience !== "SHARED",
    commonReferenceKindInvalid: active.kind !== "MODA_CONVERSATION_WRAPPER",
    commonReferenceNotPublished: active.status !== "PUBLISHED",
    commonReferencePublicationMissing: !active.publishedAt,
    commonReferenceRetired: !!active.retiredAt,
    commonReferenceSourceLanguageInvalid: active.sourceLanguageTag !== "en",
    commonReferenceAstVersionInvalid: active.astSchemaVersion !== 1,
    commonReferenceAuthorMissing: !active.createdByAdminId,
    commonReferenceSlotVersionMismatch:
      slotEditVersion !== undefined && active.editVersion !== slotEditVersion,
  });
  if (slotFailures.length) return reject(...slotFailures);
  const locale = await first<{
    definitionId: string;
    languageTag: string;
    contentHash: string | null;
    status: string;
    localeAst: unknown;
    providerLanguageCode: string | null;
    reviewedAt: Date | null;
    reviewedByAdminId: string | null;
  }>(
    tx,
    `SELECT "definitionId","languageTag","contentHash","status"::text,"localeAst","providerLanguageCode","reviewedAt","reviewedByAdminId" FROM "whatsapp"."WhatsAppTemplateLocale" WHERE "id"=$1 FOR SHARE`,
    ref.localeId,
  );
  if (!locale) return reject("commonReferenceLocaleMissing");
  const localeFailures = failedChecks({
    commonReferenceLocaleDefinitionMismatch:
      locale.definitionId !== ref.definitionId,
    commonReferenceLocaleLanguageMismatch:
      locale.languageTag !== ref.languageTag,
    commonReferenceLocaleHashMismatch: locale.contentHash !== ref.contentHash,
    commonReferenceLocaleProviderLanguagePresent:
      locale.providerLanguageCode !== null,
    commonReferenceLocaleStatusInvalid:
      locale.languageTag === "en"
        ? locale.status !== "SOURCE_SAVED"
        : locale.status !== "REVIEWED",
    commonReferenceLocaleReviewMissing:
      locale.languageTag !== "en" &&
      (!locale.reviewedAt || !locale.reviewedByAdminId),
  });
  if (localeFailures.length) return reject(...localeFailures);
  const prepared = readPreparedWrapper(locale.localeAst, locale.contentHash);
  if (prepared.kind !== "ok")
    return reject("commonReferencePreparedWrapperInvalid");
  const current = readRecoveryCommonReference({
    ...ref,
    sourceHash: active.sourceHash,
    prepared: prepared.prepared,
  });
  if (current.kind !== "ok")
    return reject("commonReferenceCurrentWrapperInvalid");
  if (canonicalJson(current.reference) !== canonicalJson(ref))
    return reject("commonReferenceCurrentWrapperMismatch");
  return true;
}
