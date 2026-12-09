import { failedChecks } from "../recovery-template-integration/final-check-diagnostics.js";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import { hasOutreachCompositeBindings } from "@modainteract/moda-interact-shared/recovery-template-bindings";
import {
  readRecoveryPreparedOutreachCompositeImageV1,
  outreachCompositeHash,
} from "@modainteract/moda-interact-shared/commerce/presentation/node";
import { isInitialOutreachIdentity } from "../../domain/recovery-outreach-identity.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import {
  first,
  type SqlTransaction,
} from "../recovery-conversation/recovery-conversation.sql.js";
import {
  verifiedPublicMediaOrigin,
  verifiedReadyConversationBrandImage,
} from "../shop-brand-media-runtime/resolver.js";
import type {
  FinalTemplateIdentity,
  FinalTemplateContext,
} from "../recovery-template-integration/final-template-registration.service.js";
import { basketContainsOutreachProduct } from "./outreach-composite-product.js";

/** Database-only check inside the existing Shop/Conversation final permit.
 * The prepared image was byte-verified before admission. This checks its
 * authority and the exact URL sent to Meta, not a new network fetch. */
export async function checkOutreachCompositeCurrent(
  tx: SqlTransaction,
  template: FinalTemplateIdentity,
  bindings: unknown,
  context: FinalTemplateContext,
  now: Date,
  report?: (...checks: string[]) => void,
): Promise<boolean> {
  const receipt = template.outreachComposite;
  const common = template.commonLayout;
  const reject = (...checks: string[]) => {
    report?.(...checks);
    return false;
  };
  if (!receipt) return reject("compositeReceiptMissing");
  if (!common) return reject("compositeCommonLayoutMissing");
  if (!context.recipient) return reject("compositeRecipientMissing");
  if (!hasOutreachCompositeBindings(bindings))
    return reject("compositeBindingsInvalid");
  let image;
  try {
    image = readRecoveryPreparedOutreachCompositeImageV1(receipt.image);
  } catch {
    // Invalid persisted identity is a typed final-registration refusal, never a send.
    return reject("compositeImageIdentityInvalid");
  }
  const p = image.provenance;
  const identityFailures = failedChecks({
    compositeHeaderUrlMismatch:
      context.parameters?.imageHeaderUrl !== image.publicUrl,
    compositeShopMismatch: p.shopId !== template.shopId,
    compositeRecoveryMismatch: p.checkoutRecoveryId !== context.recoveryId,
    compositeRegistrationMismatch: p.registrationId !== template.registrationId,
    compositeTemplateHashMismatch:
      p.submittedContentHash !== template.submittedContentHash,
    compositePurposeMismatch: `${p.stage}_${p.offer}` !== template.purpose,
    compositeShopNameMismatch: p.shopName !== common.variables["shop.name"],
    compositeCommonReferenceHashMismatch:
      p.commonReferenceHash !==
      outreachCompositeHash(canonicalJson(common.reference)),
    compositeProfileHashMismatch:
      p.profileSha256 !== common.reference.prepared.compositeProfileSha256,
    compositeProfileMismatch:
      canonicalJson(p.profile) !==
      canonicalJson(common.reference.prepared.compositeProfile),
    compositeProductPreparedAfterPermitTime:
      new Date(p.product.preparedAt) > now,
    compositeAttemptMismatch:
      context.attemptId !== undefined &&
      p.outreachAttemptId !== context.attemptId,
    compositeInitialAttemptMissing: p.stage === "INITIAL" && !context.attemptId,
    compositeActorInvalid:
      p.stage === "INITIAL"
        ? context.actor !== "AUTOMATION"
        : context.actor !== "AUTOMATION" && context.actor !== "HUMAN",
  });
  if (identityFailures.length) return reject(...identityFailures);
  const owner = await first<{
    generation: number;
    lineItems: unknown;
    domain: string;
    platform: string;
  }>(
    tx,
    `SELECT r."generation",r."lineItems",s."domain",s."platform"::text
    FROM commerce."CheckoutRecovery" r JOIN commerce."Shop" s ON s."id"=r."shopId"
    WHERE r."id"=$1 AND r."shopId"=$2 AND s."status"='ACTIVE' FOR SHARE OF r,s`,
    context.recoveryId,
    template.shopId,
  );
  if (!owner) return reject("compositeRecoveryOwnerMissing");
  const ownerFailures = failedChecks({
    compositeRecoveryGenerationMismatch: owner.generation !== p.generation,
    compositeShopDomainMismatch: owner.domain !== p.shopSite,
    compositePlatformMismatch: owner.platform !== p.platform,
    compositeProductMissingFromBasket: !basketContainsOutreachProduct(
      owner.lineItems,
      p.product,
    ),
  });
  if (ownerFailures.length) return reject(...ownerFailures);
  if (owner.platform === "WOOCOMMERCE") {
    const installation = await first<{
      canonicalSiteUrl: string;
      status: string;
    }>(
      tx,
      `SELECT "canonicalSiteUrl","status"::text FROM woocommerce."WooCommerceInstallation" WHERE "shopId"=$1 FOR SHARE`,
      template.shopId,
    );
    if (!installation) return reject("compositeWooInstallationMissing");
    const installationFailures = failedChecks({
      compositeWooSiteMismatch: installation.canonicalSiteUrl !== owner.domain,
      compositeWooInstallationInactive: installation.status !== "ACTIVE",
    });
    if (installationFailures.length) return reject(...installationFailures);
  }
  const attempt = await first<{
    id: string;
    sequence: number;
    trigger: string;
    recipient: string;
    initiatedBy: string | null;
    initiationKey: string | null;
    status: string;
    outboundMessageId: string | null;
    sentAt: Date | null;
  }>(
    tx,
    `SELECT "id","sequence","trigger"::text,"recipient","initiatedBy"::text,"initiationKey","status"::text,"outboundMessageId","sentAt"
    FROM commerce."RecoveryOutreachAttempt" WHERE "id"=$1 AND "checkoutRecoveryId"=$2 FOR SHARE`,
    p.outreachAttemptId,
    context.recoveryId,
  );
  if (!attempt) return reject("compositeAttemptRowMissing");
  const attemptFailures = failedChecks({
    compositeAttemptRecipientMismatch: attempt.recipient !== context.recipient,
    compositeAttemptStatusInvalid: !["PENDING", "CAPACITY_BLOCKED"].includes(
      attempt.status,
    ),
    compositeAttemptMessageAlreadyLinked: attempt.outboundMessageId !== null,
    compositeAttemptAlreadySent: attempt.sentAt !== null,
  });
  if (attemptFailures.length) return reject(...attemptFailures);
  if (p.stage === "INITIAL" && !isInitialOutreachIdentity(attempt))
    return reject("compositeInitialAttemptIdentityInvalid");
  if (p.stage === "FOLLOW_UP") {
    const human = context.actor === "HUMAN";
    const followUpFailures = failedChecks({
      compositeFollowUpSequenceInvalid: attempt.sequence !== 2,
      compositeFollowUpInitiatorMismatch: attempt.initiatedBy !== context.actor,
      compositeHumanFollowUpAttemptMissing: human && !context.attemptId,
      compositeFollowUpTriggerMismatch:
        attempt.trigger !==
        (human ? "POST_WINDOW_FOLLOW_UP" : "NO_RESPONSE_FOLLOW_UP"),
      compositeFollowUpInitiationKeyInvalid: human
        ? !attempt.initiationKey
        : attempt.initiationKey !==
          `scheduled-no-response:${context.recoveryId}`,
    });
    if (followUpFailures.length) return reject(...followUpFailures);
  }
  const policy = receipt.policy;
  if (!policy) return reject("compositeMediaPolicyMissing");
  if (policy.environment !== resolveDeploymentEnvironmentName())
    return reject("compositeMediaPolicyEnvironmentMismatch");
  const config = await first<{
    id: string;
    version: number;
    value: { publicOrigin?: string };
  }>(
    tx,
    `SELECT "id","version","value" FROM public."PlatformConfiguration" WHERE "environment"=$1 AND "key"='shopBrand.publicMedia' FOR SHARE`,
    policy.environment,
  );
  if (!config) return reject("compositeMediaConfigMissing");
  const configFailures = failedChecks({
    compositeMediaConfigIdMismatch: config.id !== policy.id,
    compositeMediaConfigVersionMismatch: config.version !== policy.version,
  });
  if (configFailures.length) return reject(...configFailures);
  try {
    if (
      verifiedPublicMediaOrigin(config.value?.publicOrigin).origin !==
      image.publicOrigin
    )
      return reject("compositePublicOriginMismatch");
  } catch {
    return reject("compositePublicOriginInvalid");
  }
  if (p.logo) {
    const role = p.logo.origin.role;
    if (role !== "LOGO" && role !== "SQUARE_LOGO")
      return reject("compositeLogoRoleInvalid");
    const brand = await first<{ whatsAppMedia: unknown }>(
      tx,
      `SELECT "whatsAppMedia" FROM commerce."ShopBrand" WHERE "shopId"=$1 FOR SHARE`,
      template.shopId,
    );
    const current =
      brand &&
      verifiedReadyConversationBrandImage({
        shopId: template.shopId,
        domain: owner.domain,
        role,
        whatsAppMedia: brand.whatsAppMedia,
        publicOrigin: new URL(image.publicOrigin),
      });
    if (!current) return reject("compositeLogoNotReady");
    const logoFailures = failedChecks({
      compositeLogoOriginMismatch:
        canonicalJson(current.origin) !== canonicalJson(p.logo.origin),
      compositeLogoContentMismatch:
        current.contentSha256 !== p.logo.contentSha256,
    });
    if (logoFailures.length) return reject(...logoFailures);
  }
  return true;
}
