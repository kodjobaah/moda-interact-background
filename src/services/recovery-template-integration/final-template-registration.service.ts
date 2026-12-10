import { isOriginalInitialTemplatePermitDeferral } from "../../domain/initial-preparation-deferral.js";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { failedChecks } from "./final-check-diagnostics.js";
import { checkOutreachCompositeCurrent } from "../recovery-product-media/outreach-composite-final-check.js";
import { decideInitialCheckoutItemsBinding } from "../recovery-template-preparation/initial-checkout-items-policy.js";
import { formatCheckoutItemsSummary } from "../recovery-template-preparation/recovery-template-items-summary.js";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import {
  readMetaCommonReference,
  readMetaCommonIdentity,
  commonTemplateParametersMatch,
} from "../recovery-template-preparation/recovery-template-common.js";
import {
  renderCommonLayoutBoundaries,
  currentCommonLayoutMatches,
} from "../recovery-multipart/common-layout.js";
import {
  observedContentHash,
  validatedComponents,
} from "../meta-template-management/contracts.js";
import type { PreparedRecoveryTemplate } from "../recovery-template-preparation/recovery-template.types.js";
import type { SqlTransaction } from "../recovery-conversation/recovery-conversation.sql.js";
import { first } from "../recovery-conversation/recovery-conversation.sql.js";

/** Snapshot identity only. This is NOT a permission token: the locked database
 * projection and the latest provider observation are decisive at dispatch. */
export type FinalTemplateIdentity = Readonly<
  Pick<
    PreparedRecoveryTemplate,
    | "shopId"
    | "senderWabaId"
    | "purpose"
    | "variantId"
    | "registrationId"
    | "commonLayout"
    | "outreachComposite"
    | "definitionId"
    | "providerTemplateId"
    | "providerTemplateName"
    | "providerLanguageCode"
    | "submittedContentHash"
    | "bindingFingerprint"
  >
>;

export type FinalTemplateDenial =
  | "INITIAL_OUTREACH_IMAGE_INVALID"
  | "TEMPLATE_REGISTRATION_UNAVAILABLE"
  | "TEMPLATE_PROVIDER_STATUS_UNRESOLVED"
  | "TEMPLATE_PROVIDER_STATUS_STALE";

export type FinalTemplateParameters = {
  header: readonly string[];
  body: readonly string[];
  imageHeaderUrl?: string;
};
export type FinalTemplateContext = {
  conversationId: string;
  recoveryId: string;
  parameters?: FinalTemplateParameters;
  attemptId?: string;
  recipient?: string;
  actor?: "HUMAN" | "AUTOMATION" | "AGENT";
};

export type FinalTemplateEligibility = (
  transaction: SqlTransaction,
  identity: FinalTemplateIdentity,
  now: Date,
  context?: FinalTemplateContext,
) => Promise<FinalTemplateDenial | null>;

const logger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

const MAX_APPROVAL_AGE_MS = 60 * 60_000;

export function logFinalTemplateDenial(
  reasonCode: FinalTemplateDenial,
  checks: readonly string[],
  template: FinalTemplateIdentity,
  context?: Pick<
    FinalTemplateContext,
    "recoveryId" | "conversationId" | "attemptId"
  >,
): FinalTemplateDenial {
  logger.warn("recovery_template.final_check.denied", {
    reasonCode,
    failedChecks: checks,
    shopId: template?.shopId,
    variantId: template?.variantId,
    registrationId: template?.registrationId,
    purpose: template?.purpose,
    recoveryId: context?.recoveryId,
    conversationId: context?.conversationId,
    outreachAttemptId: context?.attemptId,
  });
  return reasonCode;
}

type LockedRegistration = {
  localeAst?: unknown;
  parameterBindingsSnapshot?: unknown;
  variantId: string;
  registrationId: string;
  shopId: string;
  purpose: string;
  wabaId: string;
  providerTemplateName: string;
  providerLanguageCode: string;
  providerTemplateId: string | null;
  submittedContentHash: string;
  variantStatus: string;
  enabled: boolean;
  category: string;
  providerStatus: string | null;
  submissionState: string;
  failureCode: string | null;
  lastReconciledAt: Date | null;
  lastObservedContentHash: string | null;
  lastObservedCategory: string | null;
  driftDetectedAt: Date | null;
  componentsSnapshot: unknown;
  definitionId: string;
  definitionStatus: string;
  definitionKind: string;
  definitionPurpose: string | null;
  definitionOfferType: string | null;
  definitionName: string | null;
  definitionCategory: string | null;
  publishedAt: Date | null;
  retiredAt: Date | null;
  localeStatus: string;
  localeContentHash: string | null;
  localeLanguageCode: string | null;
  localeLanguageTag: string;
  unresolvedObservation: boolean;
};

/**
 * Must run INSIDE the already-held final SQL permit transaction, after the Shop
 * lock and BEFORE the irreversible providerDispatchAdmittedAt write. Locking the
 * exact variant, registration, locale and definition serialises a concurrent
 * Admin disable / BG003 provider revocation against the permit. No Meta or Redis.
 */
export const checkFinalTemplateRegistration: FinalTemplateEligibility = async (
  tx,
  template,
  now,
  context,
) => {
  const deny = (reasonCode: FinalTemplateDenial, checks: readonly string[]) =>
    logFinalTemplateDenial(reasonCode, checks, template, context);
  const unavailable = (...checks: string[]) =>
    deny("TEMPLATE_REGISTRATION_UNAVAILABLE", checks);
  const inputFailures = failedChecks({
    shopIdMissing: !template?.shopId,
    variantIdMissing: !template?.variantId,
    registrationIdMissing: !template?.registrationId,
    senderWabaIdMissing: !template?.senderWabaId,
    providerTemplateIdMissing: !template?.providerTemplateId,
    permitTimeInvalid: !Number.isFinite(now.getTime()),
  });
  if (inputFailures.length) return unavailable(...inputFailures);

  const current = await first<LockedRegistration>(
    tx,
    `
    SELECT v."id" AS "variantId", r."id" AS "registrationId", v."shopId",
      v."purpose", r."wabaId", r."providerTemplateName", r."providerLanguageCode",
      r."providerTemplateId", r."submittedContentHash", r."componentsSnapshot",
      v."status"::text AS "variantStatus", v."enabled", r."category",
      r."providerStatus", r."submissionState", r."failureCode",
      r."lastReconciledAt", r."lastObservedContentHash", r."lastObservedCategory",
      r."driftDetectedAt", d."id" AS "definitionId", d."status" AS "definitionStatus",
      d."kind" AS "definitionKind", d."purpose" AS "definitionPurpose",
      d."offerType" AS "definitionOfferType", d."providerTemplateName" AS "definitionName",
      d."category" AS "definitionCategory", d."publishedAt", d."retiredAt",
      l."status" AS "localeStatus", l."contentHash" AS "localeContentHash",
      l."providerLanguageCode" AS "localeLanguageCode",l."languageTag" AS "localeLanguageTag",l."localeAst",r."parameterBindingsSnapshot",
      EXISTS (
        SELECT 1 FROM "whatsapp"."WhatsAppTemplateMetaEvent" e
        WHERE e."registrationId"=r."id" AND e."source"='META_WEBHOOK'
          AND e."outcome"='RECONCILIATION_PENDING' AND e."processedAt" IS NULL
      ) AS "unresolvedObservation"
    FROM "whatsapp"."WhatsAppTemplateVariant" v
    JOIN "whatsapp"."WhatsAppTemplateMetaRegistration" r ON r."id"=v."metaRegistrationId"
    JOIN "whatsapp"."WhatsAppTemplateLocale" l ON l."id"=r."localeId"
    JOIN "whatsapp"."WhatsAppTemplateDefinition" d ON d."id"=l."definitionId"
    WHERE v."id"=$1 AND v."shopId"=$2 AND r."id"=$3
    FOR SHARE OF v,r,l,d`,
    template.variantId,
    template.shopId,
    template.registrationId,
  );

  if (!current) return unavailable("lockedRegistrationMissing");
  const registrationFailures = failedChecks({
    variantIdMismatch: current.variantId !== template.variantId,
    registrationIdMismatch: current.registrationId !== template.registrationId,
    shopIdMismatch: current.shopId !== template.shopId,
    purposeMismatch: current.purpose !== template.purpose,
    senderWabaMismatch: current.wabaId !== template.senderWabaId,
    providerTemplateIdMismatch:
      current.providerTemplateId !== template.providerTemplateId,
    providerTemplateNameMismatch:
      current.providerTemplateName !== template.providerTemplateName,
    providerLanguageMismatch:
      current.providerLanguageCode !== template.providerLanguageCode,
    variantNotApproved: current.variantStatus !== "APPROVED",
    variantDisabled: current.enabled !== true,
    registrationCategoryNotMarketing: current.category !== "MARKETING",
    definitionIdMismatch: current.definitionId !== template.definitionId,
    definitionKindNotRecovery: current.definitionKind !== "META_RECOVERY",
    definitionNotPublished: current.definitionStatus !== "PUBLISHED",
    definitionStageMismatch:
      current.definitionPurpose !==
      (template.purpose.startsWith("INITIAL_") ? "INITIAL" : "FOLLOW_UP"),
    definitionOfferMismatch:
      current.definitionOfferType !==
      template.purpose.replace(/^(INITIAL|FOLLOW_UP)_/, ""),
    definitionNameMismatch:
      current.definitionName !== template.providerTemplateName,
    definitionCategoryNotMarketing: current.definitionCategory !== "MARKETING",
    definitionPublicationMissing: !current.publishedAt,
    definitionRetired: !!current.retiredAt,
    localeNotReviewed: current.localeStatus !== "REVIEWED",
    localeLanguageMismatch:
      current.localeLanguageCode !== template.providerLanguageCode,
    localeContentHashMismatch:
      current.localeContentHash !== template.submittedContentHash,
    registrationContentHashMismatch:
      current.submittedContentHash !== template.submittedContentHash,
    bindingFingerprintMismatch:
      current.submittedContentHash !== template.bindingFingerprint,
    bindingFingerprintInvalid: !/^[a-f0-9]{64}$/.test(
      template.bindingFingerprint,
    ),
  });
  if (registrationFailures.length) return unavailable(...registrationFailures);
  const role = (
    current.parameterBindingsSnapshot as
      { headerMediaRole?: unknown } | undefined
  )?.headerMediaRole;
  const actualCommon = readMetaCommonReference(current.localeAst);
  if (actualCommon.kind === "invalid")
    return unavailable("localeCommonReferenceInvalid");
  if (actualCommon.kind === "present") {
    const common = readMetaCommonIdentity(
      template.commonLayout,
      template.shopId,
    );
    if (!common) return unavailable("preparedCommonIdentityInvalid");
    if (!context) return unavailable("commonContextMissing");
    if (
      canonicalJson(common.reference) !== canonicalJson(actualCommon.reference)
    )
      return unavailable("commonReferenceMismatch");
    // The composite check below verifies the name in the image's provenance
    // and binds the exact image URL to the outbound template.
    if (actualCommon.shopIdentityInImage && role !== "OUTREACH_COMPOSITE")
      return unavailable("shopIdentityImageHeaderRequired");
    const parameterFailures: string[] = [];
    if (
      !commonTemplateParametersMatch(
        common,
        current.parameterBindingsSnapshot,
        context.parameters && {
          header: context.parameters.header,
          body: context.parameters.body,
        },
        {
          ...(actualCommon.shopIdentityInImage && {
            shopIdentityInImage: true,
          }),
          report: (check) => parameterFailures.push(check),
        },
      )
    )
      return unavailable(
        "commonTemplateParametersMismatch",
        ...parameterFailures,
      );
    const boundaryFailures: string[] = [];
    const boundaries = renderCommonLayoutBoundaries(
      common.reference,
      common.variables,
      "Meta recovery parameters",
      template.shopId,
      context.conversationId,
      {
        onRefusal: (phase, reason) =>
          boundaryFailures.push(`${phase}:${reason}`),
      },
    );
    if (!boundaries)
      return unavailable("commonLayoutBoundariesInvalid", ...boundaryFailures);
    const commonFailures: string[] = [];
    if (
      !(await currentCommonLayoutMatches(
        tx,
        {
          schemaVersion: 2,
          kind: "RECOVERY_COMMON_LAYOUT",
          shopId: template.shopId,
          commonRef: common.reference,
          variables: common.variables,
          boundaries,
        },
        boundaries.header + boundaries.body + boundaries.footer,
        {
          shopId: template.shopId,
          conversationId: context.conversationId,
          recoveryId: context.recoveryId,
          now,
        },
        (...checks) => commonFailures.push(...checks),
      ))
    )
      return unavailable("commonLayoutNotCurrent", ...commonFailures);
  } else if (template.commonLayout !== undefined)
    return unavailable("unexpectedPreparedCommonIdentity");
  const stage = template.purpose.startsWith("INITIAL_")
    ? "INITIAL"
    : "FOLLOW_UP";
  if (
    role === "OUTREACH_COMPOSITE" ||
    template.outreachComposite !== undefined
  ) {
    const compositeInputs = failedChecks({
      compositeHeaderRoleMismatch: role !== "OUTREACH_COMPOSITE",
      compositeReceiptMissing: !template.outreachComposite,
      compositeContextMissing: !context,
      compositeCommonLayoutMissing: !template.commonLayout,
    });
    if (compositeInputs.length) return unavailable(...compositeInputs);
    if (!context) return unavailable("compositeContextMissing");
    const compositeFailures: string[] = [];
    if (
      !(await checkOutreachCompositeCurrent(
        tx,
        template,
        current.parameterBindingsSnapshot,
        context,
        now,
        (...checks) => compositeFailures.push(...checks),
      ))
    ) {
      const mediaFailures = [
        "compositeHeaderUrlMismatch",
        "compositeMediaPolicyMissing",
        "compositeMediaConfigMissing",
        "compositeMediaConfigIdMismatch",
        "compositeMediaConfigVersionMismatch",
        "compositePublicOriginMismatch",
        "compositePublicOriginInvalid",
        "compositeLogoNotReady",
        "compositeLogoOriginMismatch",
        "compositeLogoContentMismatch",
      ];
      if (
        stage === "INITIAL" &&
        isOriginalInitialTemplatePermitDeferral(
          "INITIAL_OUTREACH_IMAGE_INVALID",
          context.attemptId,
        ) &&
        compositeFailures.length > 0 &&
        compositeFailures.every((check) => mediaFailures.includes(check))
      )
        return deny("INITIAL_OUTREACH_IMAGE_INVALID", compositeFailures);
      return unavailable("outreachCompositeNotCurrent", ...compositeFailures);
    }
  }
  // Follow-up is a reminder of the actual owning checkout, not generic copy.
  if (stage === "FOLLOW_UP") {
    const decision = decideInitialCheckoutItemsBinding({
      stage,
      parameterBindingsSnapshot: current.parameterBindingsSnapshot,
    });
    if (!decision.ok) return unavailable("followUpItemsBindingInvalid");
    if (decision.bodyPosition === null)
      return unavailable("followUpItemsBindingMissing");
    if (!context?.parameters) return unavailable("followUpParametersMissing");
    const basket = await first<{ lineItems: unknown }>(
      tx,
      `SELECT "lineItems" FROM commerce."CheckoutRecovery" WHERE "id"=$1 AND "shopId"=$2 FOR SHARE`,
      context.recoveryId,
      template.shopId,
    );
    const summary =
      basket &&
      formatCheckoutItemsSummary(basket.lineItems, current.localeLanguageTag);
    if (!summary) return unavailable("followUpBasketSummaryUnavailable");
    if (context.parameters.body[decision.bodyPosition - 1] !== summary)
      return unavailable("followUpBasketSummaryMismatch");
  }
  let expectedObservedHash: string;
  try {
    expectedObservedHash = observedContentHash(
      validatedComponents(current.componentsSnapshot),
    );
  } catch {
    return deny("TEMPLATE_PROVIDER_STATUS_UNRESOLVED", [
      "providerComponentsInvalid",
    ]);
  }
  const providerFailures = failedChecks({
    providerNotApproved: current.providerStatus !== "APPROVED",
    submissionStateInvalid: !["SUBMITTED", "CONFIRMED", "APPROVED"].includes(
      current.submissionState,
    ),
    providerFailurePresent: current.failureCode !== null,
    providerDriftDetected: current.driftDetectedAt !== null,
    observedCategoryNotMarketing: current.lastObservedCategory !== "MARKETING",
    observedContentHashMismatch:
      current.lastObservedContentHash !== expectedObservedHash,
    pendingProviderObservation: current.unresolvedObservation,
  });
  if (providerFailures.length)
    return deny("TEMPLATE_PROVIDER_STATUS_UNRESOLVED", providerFailures);

  const reconciledAt = current.lastReconciledAt;
  if (
    !(reconciledAt instanceof Date) ||
    !Number.isFinite(reconciledAt.getTime())
  )
    return deny("TEMPLATE_PROVIDER_STATUS_STALE", [
      "providerReconciliationTimeInvalid",
    ]);
  const ageMs = now.getTime() - reconciledAt.getTime();
  if (ageMs < 0)
    return deny("TEMPLATE_PROVIDER_STATUS_STALE", [
      "providerReconciliationInFuture",
    ]);
  if (ageMs > MAX_APPROVAL_AGE_MS)
    return deny("TEMPLATE_PROVIDER_STATUS_STALE", [
      "providerReconciliationTooOld",
    ]);
  return null;
};
