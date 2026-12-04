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
): Promise<boolean> {
  const receipt = template.outreachComposite;
  const common = template.commonLayout;
  if (
    !receipt ||
    !common ||
    !context.recipient ||
    !hasOutreachCompositeBindings(bindings)
  )
    return false;
  let image;
  try {
    image = readRecoveryPreparedOutreachCompositeImageV1(receipt.image);
  } catch {
    // Invalid persisted identity is a typed final-registration refusal, never a send.
    return false;
  }
  const p = image.provenance;
  if (
    context.parameters?.imageHeaderUrl !== image.publicUrl ||
    p.shopId !== template.shopId ||
    p.checkoutRecoveryId !== context.recoveryId ||
    p.registrationId !== template.registrationId ||
    p.submittedContentHash !== template.submittedContentHash ||
    `${p.stage}_${p.offer}` !== template.purpose ||
    p.shopName !== common.variables["shop.name"] ||
    p.commonReferenceHash !==
      outreachCompositeHash(canonicalJson(common.reference)) ||
    p.profileSha256 !== common.reference.prepared.compositeProfileSha256 ||
    canonicalJson(p.profile) !==
      canonicalJson(common.reference.prepared.compositeProfile) ||
    new Date(p.product.preparedAt) > now ||
    (context.attemptId !== undefined &&
      p.outreachAttemptId !== context.attemptId) ||
    (p.stage === "INITIAL" &&
      (!context.attemptId || context.actor !== "AUTOMATION")) ||
    (p.stage === "FOLLOW_UP" &&
      context.actor !== "AUTOMATION" &&
      context.actor !== "HUMAN")
  )
    return false;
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
  if (
    !owner ||
    owner.generation !== p.generation ||
    owner.domain !== p.shopSite ||
    owner.platform !== p.platform ||
    !basketContainsOutreachProduct(owner.lineItems, p.product)
  )
    return false;
  if (owner.platform === "WOOCOMMERCE") {
    const installation = await first<{
      canonicalSiteUrl: string;
      status: string;
    }>(
      tx,
      `SELECT "canonicalSiteUrl","status"::text FROM woocommerce."WooCommerceInstallation" WHERE "shopId"=$1 FOR SHARE`,
      template.shopId,
    );
    if (
      !installation ||
      installation.canonicalSiteUrl !== owner.domain ||
      installation.status !== "ACTIVE"
    )
      return false;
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
  if (
    !attempt ||
    attempt.recipient !== context.recipient ||
    !["PENDING", "CAPACITY_BLOCKED"].includes(attempt.status) ||
    attempt.outboundMessageId !== null ||
    attempt.sentAt !== null
  )
    return false;
  if (
    p.stage === "INITIAL"
      ? !isInitialOutreachIdentity(attempt)
      : attempt.sequence !== 2 ||
        attempt.initiatedBy !== context.actor ||
        (context.actor === "HUMAN"
          ? !context.attemptId ||
            attempt.trigger !== "POST_WINDOW_FOLLOW_UP" ||
            !attempt.initiationKey
          : attempt.trigger !== "NO_RESPONSE_FOLLOW_UP" ||
            attempt.initiationKey !==
              `scheduled-no-response:${context.recoveryId}`)
  )
    return false;
  const policy = receipt.policy;
  if (!policy || policy.environment !== resolveDeploymentEnvironmentName())
    return false;
  const config = await first<{
    id: string;
    version: number;
    value: { publicOrigin?: string };
  }>(
    tx,
    `SELECT "id","version","value" FROM public."PlatformConfiguration" WHERE "environment"=$1 AND "key"='shopBrand.publicMedia' FOR SHARE`,
    policy.environment,
  );
  if (!config || config.id !== policy.id || config.version !== policy.version)
    return false;
  try {
    if (
      verifiedPublicMediaOrigin(config.value?.publicOrigin).origin !==
      image.publicOrigin
    )
      return false;
  } catch {
    return false;
  }
  if (p.logo) {
    const role = p.logo.origin.role;
    if (role !== "LOGO" && role !== "SQUARE_LOGO") return false;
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
    if (
      !current ||
      canonicalJson(current.origin) !== canonicalJson(p.logo.origin) ||
      current.contentSha256 !== p.logo.contentSha256
    )
      return false;
  }
  return true;
}
