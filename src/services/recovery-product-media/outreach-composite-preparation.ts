import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import type {
  CommonRecoveryLayoutReference,
  ConversationPreparedBrandImage,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import {
  prepareRecoveryOutreachCompositeImageV1,
  readOutreachCompositeProfile,
  outreachCompositeHash,
  type RecoveryPreparedOutreachCompositeImageV1,
} from "@modainteract/moda-interact-shared/commerce/presentation/node";
import type { StructuredLogger } from "@modainteract/moda-interact-shared/logging";
import {
  resolveConversationLogo,
  readBrandMediaPolicyRef,
} from "../conversation-brand-media.js";
import {
  platformConsumerConfiguration,
  readR2Configuration,
} from "../platform-configuration/consumers.js";
import {
  DELIVERY_CONTINUITY_DEFAULTS,
  DELIVERY_CONTINUITY_KEY,
} from "../platform-configuration/delivery-continuity-policy.js";
import { verifiedPublicMediaOrigin } from "../shop-brand-media-runtime/resolver.js";
import { loadShopBrandR2Credentials } from "../shop-brand-media/r2-config.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import type {
  RegistrationRow,
  RecoveryTemplatePreparationInput,
} from "../recovery-template-preparation/recovery-template.types.js";
import type { PreparedOutreachProductMedia } from "./recovery-product-image-resolver.js";

export type PreparedOutreachComposite = Readonly<{
  image: RecoveryPreparedOutreachCompositeImageV1;
  policy: { environment: string; id: string; version: number };
}>;

type Input = {
  input: RecoveryTemplatePreparationInput;
  registration: RegistrationRow;
  reference: CommonRecoveryLayoutReference;
  product: PreparedOutreachProductMedia;
  shopName: string;
  shopSite: string;
  hasConfiguredLogo?: () => Promise<boolean>;
};

/** Optional media preparation, entirely before billing/provider admission.
 * The product is already a verified derivative.
 * Every omission is observable and can select the separately approved TEXT slot. */
export async function prepareOutreachCompositeForBinding(
  args: Input,
  logger: Pick<StructuredLogger, "warn" | "error">,
  deps = {
    configuration: platformConsumerConfiguration,
    readR2: readR2Configuration,
    logo: resolveConversationLogo,
    prepare: prepareRecoveryOutreachCompositeImageV1,
  },
): Promise<PreparedOutreachComposite | null> {
  const { input, registration, reference, product, shopName, shopSite } = args;
  const fields = {
    shopId: input.shopId,
    stage: input.stage,
    registrationId: registration.id,
    outreachAttemptId: input.productImage?.outreachAttemptId,
  };
  const omitted = (reason: string, mediaStage: string) => {
    logger.warn("recovery.outreach.composite_omitted", {
      ...fields,
      reason,
      mediaStage,
    });
    return null;
  };
  const source = product.compositeSource;
  const request = input.productImage;
  if (product.result.kind !== "READY")
    return omitted(product.result.reason, "SOURCE");
  if (
    !source ||
    !request ||
    source.shopId !== input.shopId ||
    source.checkoutRecoveryId !== request.checkoutRecoveryId ||
    source.outreachAttemptId !== request.outreachAttemptId ||
    source.generation !== request.generation ||
    source.productId !== request.productId ||
    source.variantId !== request.variantId ||
    source.objectKey !== product.result.objectKey ||
    source.contentSha256 !== product.result.contentSha256
  )
    return omitted("SOURCE_IDENTITY_INVALID", "SOURCE");
  const timeoutMs = await deps.configuration
    .read(DELIVERY_CONTINUITY_KEY)
    .then(({ value }) => value.outreachCompositeMediaTimeoutMs)
    .catch((error: unknown) => {
      logger.warn("recovery.outreach.composite_timeout_policy_unavailable", {
        ...fields,
        error,
      });
      return DELIVERY_CONTINUITY_DEFAULTS.outreachCompositeMediaTimeoutMs;
    });
  // The renderer requires a one-second margin before its absolute deadline.
  const deadlineAt = Date.now() + timeoutMs + 1_000;
  const signal = AbortSignal.timeout(timeoutMs);
  // Bound configuration/optional logo resolution too; these calls do not own a provider permit.
  const work = async (): Promise<PreparedOutreachComposite | null> => {
    const profileSha256 = reference.prepared.compositeProfileSha256;
    if (typeof profileSha256 !== "string")
      return omitted("PROFILE_UNAVAILABLE", "CONFIGURATION");
    const profile = readOutreachCompositeProfile(
      reference.prepared.compositeProfile,
      profileSha256,
    );
    const [snapshot, credentials] = await Promise.all([
      deps.configuration.read("shopBrand.publicMedia"),
      deps.readR2(),
    ]);
    if (!snapshot.rowId)
      return omitted("CONFIGURATION_UNAVAILABLE", "CONFIGURATION");
    const publicOrigin = verifiedPublicMediaOrigin(
      snapshot.value.publicOrigin,
    ).origin;
    let logo: ConversationPreparedBrandImage | null = null;
    try {
      const candidate = await deps.logo(input.shopId);
      const ref = readBrandMediaPolicyRef(candidate?.policyRef);
      if (
        candidate &&
        ref &&
        ref.id === snapshot.rowId &&
        ref.version === snapshot.version &&
        ref.publicOrigin === publicOrigin &&
        candidate.image.origin.shopId === input.shopId
      )
        logo = candidate.image;
      if (
        !logo &&
        args.hasConfiguredLogo &&
        (candidate || (await args.hasConfiguredLogo()))
      )
        return omitted("LOGO_UNAVAILABLE", "LOGO");
    } catch (error) {
      logger.warn("recovery.outreach.optional_logo_failed", {
        ...fields,
        error,
      });
      if (args.hasConfiguredLogo) return omitted("LOGO_UNAVAILABLE", "LOGO");
    }
    if (signal.aborted || !(await product.validateBeforeBinding()))
      return omitted("SOURCE_IDENTITY_INVALID", "SOURCE");
    const result = await deps.prepare(
      {
        context: {
          shopId: input.shopId,
          shopName,
          shopSite,
          platform: source.platform,
          checkoutRecoveryId: source.checkoutRecoveryId,
          outreachAttemptId: source.outreachAttemptId,
          generation: source.generation,
          stage: input.stage,
          offer: input.offerPresentation,
          registrationId: registration.id,
          submittedContentHash: registration.submittedContentHash,
          commonReferenceHash: outreachCompositeHash(canonicalJson(reference)),
        },
        profile,
        profileSha256,
        logo,
        product: source,
        publicOrigin,
        bucketName: snapshot.value.bucketName,
        r2: loadShopBrandR2Credentials(credentials),
        signal,
        deadlineAt,
      },
      {
        onError: ({ stage, error }) =>
          logger.warn("recovery.outreach.composite_failed", {
            ...fields,
            mediaStage: stage,
            error,
          }),
      },
    );
    if (result.kind !== "READY") return omitted(result.reason, result.stage);
    if (signal.aborted || !(await product.validateBeforeBinding()))
      return omitted("SOURCE_IDENTITY_INVALID", "SOURCE");
    return {
      image: result.image,
      policy: {
        environment: resolveDeploymentEnvironmentName(),
        id: snapshot.rowId,
        version: snapshot.version,
      },
    };
  };
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<null>((resolve) => {
        onAbort = () => resolve(omitted("MEDIA_DEADLINE", "PREPARATION"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
    ]);
  } catch (error) {
    logger.error("recovery.outreach.composite_failed", { ...fields, error });
    return omitted("PREPARATION_FAILED", "PREPARATION");
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
