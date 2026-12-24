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
  signal?: AbortSignal;
};

async function resolveOptionalLogo(
  lookup: () => ReturnType<typeof resolveConversationLogo>,
  signal: AbortSignal,
) {
  if (signal.aborted) return null;
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([
      lookup(),
      new Promise<null>((resolve) => {
        stop = () => resolve(null);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) stop();
      }),
    ]);
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
  }
}

/** Optional media preparation, entirely before billing/provider admission.
 * The product is already a verified derivative.
 * Every omission is observable and can select the separately approved TEXT slot. */
export async function prepareOutreachCompositeForBinding(
  args: Input,
  logger: Pick<StructuredLogger, "warn" | "error"> &
    Partial<Pick<StructuredLogger, "info">>,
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
    recoveryId: input.productImage?.checkoutRecoveryId,
    outreachAttemptId: input.productImage?.outreachAttemptId,
  };
  const startedAt = performance.now();
  let phase = "PRODUCT_SOURCE";
  let phaseStartedAt = startedAt;
  const durationsMs: Record<string, number> = {};
  let timeoutMs: number =
    DELIVERY_CONTINUITY_DEFAULTS.outreachCompositeMediaTimeoutMs;
  let maxBudgetMs: number =
    DELIVERY_CONTINUITY_DEFAULTS.outreachCompositeMediaMaxBudgetMs;
  const effectiveTimeout = () => Math.min(timeoutMs, maxBudgetMs);
  let omissionLogged = false;
  const enterPhase = (next: string) => {
    const now = performance.now();
    durationsMs[phase] = Math.round(now - phaseStartedAt);
    phase = next;
    phaseStartedAt = now;
  };
  const timing = () => {
    const now = performance.now();
    return {
      timeoutMs,
      maxBudgetMs,
      effectiveTimeoutMs: effectiveTimeout(),
      durationMs: Math.round(now - startedAt),
      currentPhase: phase,
      phaseDurationsMs: {
        ...durationsMs,
        [phase]: Math.round(now - phaseStartedAt),
      },
    };
  };
  const omitted = (
    reason: string,
    mediaStage: string,
    deadlinePreflight?: unknown,
  ) => {
    if (!omissionLogged) {
      omissionLogged = true;
      logger.warn("recovery.outreach.composite_omitted", {
        ...fields,
        reason,
        mediaStage,
        ...(deadlinePreflight !== undefined && { deadlinePreflight }),
        ...timing(),
      });
    }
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
  enterPhase("TIMEOUT_POLICY");
  const { value: policy } = await deps.configuration
    .read(DELIVERY_CONTINUITY_KEY)
    .catch((error: unknown) => {
      logger.warn("recovery.outreach.composite_timeout_policy_unavailable", {
        ...fields,
        error,
      });
      return { value: DELIVERY_CONTINUITY_DEFAULTS };
    });
  timeoutMs = policy.outreachCompositeMediaTimeoutMs;
  maxBudgetMs = policy.outreachCompositeMediaMaxBudgetMs;
  const effectiveTimeoutMs = effectiveTimeout();
  // The renderer requires a one-second margin before its absolute deadline.
  const deadlineAt = Date.now() + effectiveTimeoutMs + 1_000;
  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
  const signal = args.signal
    ? AbortSignal.any([args.signal, timeoutSignal])
    : timeoutSignal;
  const budget = { deadlineAt, signal, maxBudgetMs };
  const compositeObservers = {
    onStage: (stage: string) => enterPhase(`COMPOSITE_${stage}`),
    onError: ({ stage, error }: { stage: string; error: unknown }) =>
      logger.warn("recovery.outreach.composite_failed", {
        ...fields,
        mediaStage: stage,
        error,
      }),
  };
  // Bound configuration/optional logo resolution too; these calls do not own a provider permit.
  const work = async (): Promise<PreparedOutreachComposite | null> => {
    enterPhase("MEDIA_CONFIGURATION");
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
    enterPhase("LOGO_RESOLUTION");
    if (!input.omitOutreachLogo) {
      try {
        const logoSignal =
          input.stage === "INITIAL"
            ? AbortSignal.any([
                signal,
                AbortSignal.timeout(
                  Math.max(1, Math.floor(effectiveTimeoutMs / 4)),
                ),
              ])
            : signal;
        const candidate = await resolveOptionalLogo(
          () => deps.logo(input.shopId),
          logoSignal,
        );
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
      } catch (error) {
        logger.warn("recovery.outreach.optional_logo_failed", {
          ...fields,
          error,
        });
      }
    }
    enterPhase("SOURCE_REVALIDATION");
    if (signal.aborted || !(await product.validateBeforeBinding()))
      return omitted("SOURCE_IDENTITY_INVALID", "SOURCE");
    enterPhase("COMPOSITE_PREPARATION");
    const render = (
      imageLogo: ConversationPreparedBrandImage | null,
      renderBudget: typeof budget,
    ) =>
      deps.prepare(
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
            commonReferenceHash: outreachCompositeHash(
              canonicalJson(reference),
            ),
          },
          profile,
          profileSha256,
          logo: imageLogo,
          product: source,
          publicOrigin,
          bucketName: snapshot.value.bucketName,
          r2: loadShopBrandR2Credentials(credentials),
          ...renderBudget,
        },
        compositeObservers,
      );
    let result;
    if (logo && input.stage === "INITIAL") {
      // Reserve time for the same layout without a logo if its bytes cannot
      // be fetched or rendered. Both renders share the original deadline.
      const logoBudgetMs = Math.max(
        1,
        Math.floor((deadlineAt - Date.now() - 1_000) / 2),
      );
      result = await render(logo, {
        ...budget,
        deadlineAt: Date.now() + logoBudgetMs + 1_000,
        signal: AbortSignal.any([signal, AbortSignal.timeout(logoBudgetMs)]),
      });
      if (
        result.kind === "OMITTED" &&
        !signal.aborted &&
        (result.stage === "SOURCE" ||
          result.stage === "TRANSFORM" ||
          result.reason === "MEDIA_DEADLINE")
      ) {
        logger.warn("recovery.outreach.optional_logo_render_fallback", {
          ...fields,
          mediaStage: result.stage,
          reason: result.reason,
        });
        result = await render(null, budget);
      }
    } else {
      result = await render(logo, budget);
    }
    if (result.kind !== "READY")
      return omitted(
        result.reason,
        result.stage,
        "deadlinePreflight" in result ? result.deadlinePreflight : undefined,
      );
    enterPhase("FINAL_SOURCE_REVALIDATION");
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
    const result = await Promise.race([
      work(),
      new Promise<null>((resolve) => {
        onAbort = () => resolve(omitted("MEDIA_DEADLINE", "PREPARATION"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }),
    ]);
    if (result)
      logger.info?.("recovery.outreach.composite_prepared", {
        ...fields,
        ...timing(),
        logoIncluded: result.image.provenance.logo !== null,
      });
    return result;
  } catch (error) {
    logger.error("recovery.outreach.composite_failed", { ...fields, error });
    return omitted("PREPARATION_FAILED", "PREPARATION");
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
