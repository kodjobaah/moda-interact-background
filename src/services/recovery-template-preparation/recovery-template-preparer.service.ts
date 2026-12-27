import {
  prepareOutreachCompositeForBinding,
  type PreparedOutreachComposite,
} from "../recovery-product-media/outreach-composite-preparation.js";
import {
  readMetaCommonReference,
  currentMetaCommonReference,
} from "./recovery-template-common.js";
import {
  renderInitialOutreachPreview,
  InitialOutreachRenderInputSchema,
  type InitialOutreachRenderInput,
} from "@modainteract/moda-interact-shared/commerce/outreach";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { resolveModaConfigurationLocale } from "@modainteract/moda-interact-shared/internationalization";
import { supportedOutreachLocale } from "../recovery-template-integration/customer-outreach-locale.js";
import { whatsAppService } from "../whatsapp.service.js";
import {
  BindingUnavailable,
  RecoveryVariableResolver,
} from "./recovery-template-brand.js";
import { createProductionShopBrandMediaAdapter } from "../shop-brand-media-runtime/resolver.js";
import {
  createProductionRecoveryProductImageResolver,
  type OutreachProductImageRequest,
  type PreparedOutreachProductMedia,
  type RecoveryProductImageResolver,
} from "../recovery-product-media/recovery-product-image-resolver.js";
import { prepareInitialBasketImage } from "../recovery-product-media/initial-basket-image.js";
import {
  prepareFrozenComponents,
  verifyFrozenTemplate,
} from "./recovery-template-bindings.js";
import { decideInitialCheckoutItemsBinding } from "./initial-checkout-items-policy.js";
import { PrismaRecoveryTemplateRepository } from "./recovery-template-repository.js";
import {
  purposeFor,
  recoveryAssignmentFormat,
  selectRecoveryAssignment,
  type SelectedAssignment,
} from "./recovery-template-selection.js";
import type {
  BrandMediaResolver,
  MediaApprovedHosts,
  PreparedRecoveryTemplate,
  PreparationResult,
  RecoveryTemplatePreparationInput,
  RecoveryTemplatePurpose,
  RecoveryTemplateRepository,
  TemplateUnavailable,
  TemplateUnavailableReason,
} from "./recovery-template.types.js";

export type {
  RecoveryTemplatePreparationInput,
  PreparationResult,
  PreparedRecoveryTemplate,
  TemplateUnavailable,
  TemplateUnavailableReason,
  RecoveryTemplateRepository,
  ReadyBrandMedia,
  BrandMediaResolver,
} from "./recovery-template.types.js";

const defaultLogger = createLogger({
  serviceName: "moda-recovery-worker",
  environment: resolveDeploymentEnvironmentName(),
});

/**
 * Purely read-only template preparation facade. An approved provider template
 * is NOT permission to send: consent/STOP, moderation, credits and the final
 * database send fence are still independently enforced by later BG006/BG007.
 */
export class RecoveryTemplatePreparer {
  constructor(
    private readonly repository: RecoveryTemplateRepository = new PrismaRecoveryTemplateRepository(),
    private readonly resolveConfiguredSenderWaba: () => Promise<
      string | null
    > = () => whatsAppService.getProviderAccountId(),
    private readonly resolveReadyShopBrandMedia?: BrandMediaResolver,
    /** Test-injectable allowlist; production derives hosts from Admin publicMedia. */
    private readonly approvedMediaHosts?: MediaApprovedHosts,
    private readonly clock: () => Date = () => new Date(),
    private readonly logger: Pick<StructuredLogger, "warn" | "error"> &
      Partial<Pick<StructuredLogger, "info">> = defaultLogger,
    private readonly createProductImageResolver: () => Pick<
      RecoveryProductImageResolver,
      "prepareForBinding"
    > = createProductionRecoveryProductImageResolver,
    private readonly commonReferenceCurrent: typeof currentMetaCommonReference = currentMetaCommonReference,
    private readonly prepareComposite: typeof prepareOutreachCompositeForBinding = prepareOutreachCompositeForBinding,
  ) {}

  async prepare(
    input: RecoveryTemplatePreparationInput,
  ): Promise<PreparationResult> {
    let purpose: RecoveryTemplatePurpose | null = null;
    const unavailable = (
      reason: TemplateUnavailableReason,
    ): TemplateUnavailable => {
      this.logger.warn("recovery_template.prepare.unavailable", {
        shopId: typeof input?.shopId === "string" ? input.shopId : "unknown",
        purpose: purpose ?? "unknown",
        reason,
      });
      return { outcome: "unavailable", reason, purpose };
    };

    try {
      if (
        !input ||
        typeof input.shopId !== "string" ||
        !input.shopId.trim() ||
        typeof input.senderWabaId !== "string" ||
        !input.senderWabaId.trim() ||
        !["INITIAL", "FOLLOW_UP"].includes(input.stage) ||
        !["NO_OFFER", "CODE_OFFER", "AUTOMATIC_OFFER"].includes(
          input.offerPresentation,
        ) ||
        (input.stage === "INITIAL" &&
          !["CHECKOUT", "ALTERNATIVE_PRODUCT"].includes(
            String(input.promotionTarget),
          ))
      ) {
        return unavailable("INVALID_REQUEST");
      }
      const snapshotOnly = input.selection?.kind === "CHECKOUT_SNAPSHOT";
      const textOnly =
        input.selection?.kind === "TEXT_ONLY" ||
        (input.selection?.kind === "CHECKOUT_SNAPSHOT" &&
          input.selection.textOnly === true);
      if (
        input.selection &&
        !(
          input.selection.kind === "TEXT_ONLY" ||
          (snapshotOnly &&
            input.stage === "INITIAL" &&
            input.offerPresentation === "NO_OFFER" &&
            !input.verifiedOffer &&
            !input.promotionalProduct) ||
          (input.selection.kind === "EXACT" &&
            input.stage === "FOLLOW_UP" &&
            typeof input.selection.templateName === "string" &&
            input.selection.templateName.trim() &&
            typeof input.selection.languageCode === "string" &&
            input.selection.languageCode.trim())
        )
      ) {
        return unavailable("INVALID_REQUEST");
      }
      if (input.stage === "INITIAL" && input.promotionTarget !== "CHECKOUT")
        return unavailable("OUTSIDE_CHECKOUT");
      purpose = purposeFor(input.stage, input.offerPresentation);
      // This trust check is required even though the caller passes a resolved
      // WABA. No request-supplied string can select another provider account.
      const configuredSender = await this.resolveConfiguredSenderWaba();
      if (!configuredSender) return unavailable("SENDER_UNAVAILABLE");
      if (configuredSender !== input.senderWabaId)
        return unavailable("SENDER_MISMATCH");

      const catalogue = await this.repository.readCatalogue({
        shopId: input.shopId,
        senderWabaId: configuredSender,
        purpose,
      });
      if (!catalogue.shop || catalogue.shop.status !== "ACTIVE")
        return unavailable("SHOP_UNAVAILABLE");

      const shopDomain = catalogue.shop.domain;
      const proactive =
        input.proactiveLanguageFallback === true &&
        input.selection?.kind !== "EXACT";
      const merchantLocale = proactive
        ? supportedOutreachLocale(catalogue.shop.defaultLanguageTag)
        : catalogue.shop.defaultLanguageTag;
      const fallbackLocale = proactive
        ? resolveModaConfigurationLocale(merchantLocale)
        : (input.platformFallbackLanguageTag ?? null);
      const selectionInput = {
        shop: { ...catalogue.shop, defaultLanguageTag: merchantLocale },
        shopId: input.shopId,
        senderWabaId: configuredSender,
        purpose,
        stage: input.stage,
        offer: input.offerPresentation,
        hasCustomerFirstName: Boolean(input.customerFirstName?.trim()),
        offerCount: input.verifiedOffer?.codes?.length ?? 1,
        ...(input.promotionTarget
          ? { promotionTarget: input.promotionTarget }
          : {}),
        conversationLanguageTag: input.conversationLanguageTag,
        merchantLanguageTag: proactive
          ? supportedOutreachLocale(input.merchantLanguageTag)
          : input.merchantLanguageTag,
        platformFallbackEnabled:
          proactive || (input.platformFallbackEnabled ?? false),
        platformFallbackLanguageTag: fallbackLocale,
        logger: this.logger,
      } as const;
      const requested =
        input.selection?.kind === "EXACT" ? input.selection : undefined;
      const automatic =
        input.selection === undefined ||
        input.selection.kind === "CHECKOUT_SNAPSHOT";
      const initialImageFirst =
        automatic &&
        !textOnly &&
        input.stage === "INITIAL" &&
        (snapshotOnly || input.initialImageFirst === true);
      let variants = catalogue.variants;
      let selectedFormat: "TEXT" | "IMAGE" = textOnly ? "TEXT" : "IMAGE";
      if (requested) {
        if (
          catalogue.shop.id !== input.shopId ||
          catalogue.variants.some(
            (row) =>
              row.shopId !== input.shopId ||
              row.providerAccountId !== configuredSender ||
              row.purpose !== purpose ||
              row.status !== "APPROVED" ||
              !row.enabled,
          )
        ) {
          return unavailable("IDENTITY_MISMATCH");
        }
        const matches = catalogue.variants.filter(
          (row) =>
            row.providerTemplateName === requested.templateName &&
            row.providerLanguageCode === requested.languageCode,
        );
        if (matches.length !== 1)
          return unavailable(
            matches.length ? "AMBIGUOUS_ASSIGNMENT" : "NO_APPROVED_ASSIGNMENT",
          );
        const format = recoveryAssignmentFormat(matches[0]!);
        if (!format)
          return unavailable(
            matches[0]!.metaRegistration
              ? "BINDINGS_INVALID"
              : "LEGACY_ASSIGNMENT",
          );
        selectedFormat = format;
        if (catalogue.shop.platform === "WOOCOMMERCE") {
          // The merchant has resolved the tie by choosing a unique provider identity.
          variants = matches;
        }
      }
      const selectWith = (
        headerFormat: "TEXT" | "IMAGE",
        languageSelection = selectionInput,
        productHeaderAvailable = input.initialProductImages !== undefined
          ? input.initialProductImages.length > 0
          : Boolean(input.productImage) || (initialImageFirst && !snapshotOnly),
      ) =>
        selectRecoveryAssignment({
          ...languageSelection,
          variants,
          headerFormat,
          checkoutProductHeaderAvailable:
            input.stage === "INITIAL" && productHeaderAvailable,
          outreachCompositeHeaderAvailable: productHeaderAvailable,
        });
      const shopperFallback = proactive
        ? supportedOutreachLocale(input.shopperLanguageFallbackTag ?? null)
        : null;
      const select = (
        format: "TEXT" | "IMAGE",
        productHeaderAvailable?: boolean,
      ) => {
        if (
          !shopperFallback ||
          shopperFallback === input.conversationLanguageTag
        )
          return selectWith(format, selectionInput, productHeaderAvailable);

        // Keep the shared registration checks for each language. A missing
        // assignment can advance to the next locale; a rejected slot cannot.
        for (const locale of [input.conversationLanguageTag, shopperFallback]) {
          if (!locale) continue;
          const match = selectWith(
            format,
            {
              ...selectionInput,
              shop: { ...selectionInput.shop, defaultLanguageTag: null },
              conversationLanguageTag: locale,
              merchantLanguageTag: null,
              platformFallbackEnabled: false,
              platformFallbackLanguageTag: null,
            },
            productHeaderAvailable,
          );
          if (
            match.outcome === "selected" ||
            match.reason !== "NO_APPROVED_ASSIGNMENT"
          )
            return match;
        }
        return selectWith(
          format,
          { ...selectionInput, conversationLanguageTag: null },
          productHeaderAvailable,
        );
      };
      const languagePriority = (assignment: SelectedAssignment) => {
        if (
          assignment.selectionSource !== "exact" &&
          assignment.selectionSource !== "base"
        )
          return 2;
        if (!shopperFallback) return 0;
        const preferred = supportedOutreachLocale(
          input.conversationLanguageTag,
        );
        return preferred &&
          (assignment.canonicalLanguageTag === preferred ||
            assignment.canonicalLanguageTag ===
              new Intl.Locale(preferred).language)
          ? 0
          : 1;
      };
      let selected = select(selectedFormat);
      let imageSelectionFailure: TemplateUnavailableReason | undefined;
      if (
        automatic &&
        !textOnly &&
        selected.outcome === "unavailable" &&
        (!initialImageFirst || selected.reason === "NO_APPROVED_ASSIGNMENT")
      ) {
        if (selected.reason === "IDENTITY_MISMATCH")
          return unavailable(selected.reason);
        imageSelectionFailure = selected.reason;
        selected = select("TEXT");
        selectedFormat = "TEXT";
      } else if (
        automatic &&
        !textOnly &&
        !initialImageFirst &&
        selected.outcome === "selected" &&
        input.conversationLanguageTag &&
        languagePriority(selected.value) > 0
      ) {
        const text = select("TEXT");
        if (
          text.outcome === "selected" &&
          languagePriority(text.value) < languagePriority(selected.value)
        ) {
          selected = text;
          selectedFormat = "TEXT";
        }
      }
      if (selected.outcome === "unavailable")
        return unavailable(selected.reason);
      if (
        requested &&
        (selected.value.variant.providerTemplateName !==
          requested.templateName ||
          selected.value.variant.providerLanguageCode !==
            requested.languageCode)
      )
        return unavailable("NO_APPROVED_ASSIGNMENT");
      let productMedia: PreparedOutreachProductMedia | undefined;
      let outreachComposite: PreparedOutreachComposite | undefined;

      let selectedAssignment = selected.value;
      let registration = selectedAssignment.variant.metaRegistration!;
      let checkoutItemsDecision = decideInitialCheckoutItemsBinding({
        stage: input.stage,
        parameterBindingsSnapshot: registration.parameterBindingsSnapshot,
      });
      if (!checkoutItemsDecision.ok)
        return unavailable(checkoutItemsDecision.reason);
      // Lazy operation-scoped adapter: TEXT-only messages never read publicMedia,
      // and no platform config is cached across separate preparations.
      const productionMedia =
        !this.resolveReadyShopBrandMedia || !this.approvedMediaHosts
          ? createProductionShopBrandMediaAdapter()
          : null;
      const variablesFor = (
        readyProduct?: PreparedOutreachProductMedia,
        composite?: PreparedOutreachComposite,
      ) =>
        new RecoveryVariableResolver(
          input,
          (shopId) => this.repository.readShopBrand(shopId),
          this.resolveReadyShopBrandMedia ?? productionMedia!.resolve,
          this.approvedMediaHosts ?? productionMedia!.approvedHosts,
          this.clock,
          (shopId, languageTag) =>
            this.repository.readShopCategory(shopId, languageTag),
          selectedAssignment.canonicalLanguageTag,
          readyProduct?.result.kind === "READY"
            ? readyProduct.result.publicImageUrl
            : undefined,
          readyProduct?.result.kind === "READY"
            ? readyProduct.validateBeforeBinding
            : undefined,
          shopDomain,
          composite && readyProduct
            ? {
                publicUrl: composite.image.publicUrl,
                validateBeforeBinding: readyProduct.validateBeforeBinding,
              }
            : undefined,
        );
      let commonLayout:
        import("./recovery-template-common.js").MetaCommonIdentity | undefined;
      let renderedText: string | undefined;
      let headerFailureStage:
        | "PRODUCT_SOURCE_MISSING"
        | "COMPOSITE_PREPARATION"
        | "HEADER_BINDING"
        | undefined;
      const prepareSelected = async (
        readyProduct?: PreparedOutreachProductMedia,
        productRequest = input.productImage,
        mediaSignal?: AbortSignal,
      ) => {
        headerFailureStage = undefined;
        let variables = variablesFor(readyProduct);
        outreachComposite = undefined;
        const common = readMetaCommonReference(registration.locale.localeAst);
        if (
          common.kind === "invalid" ||
          (common.kind === "present" &&
            !(await this.commonReferenceCurrent(common.reference)))
        )
          throw new BindingUnavailable("BINDINGS_INVALID");
        commonLayout = undefined;
        if (common.kind === "present") variables.useCommonLayout();
        const role = (
          registration.parameterBindingsSnapshot as {
            headerMediaRole?: import("./recovery-template.types.js").RecoveryTemplateHeaderMediaRole;
          } | null
        )?.headerMediaRole;
        if (role === "OUTREACH_COMPOSITE") {
          verifyFrozenTemplate(registration);
          if (common.kind !== "present" || !shopDomain)
            throw new BindingUnavailable("BINDINGS_INVALID");
          if (productRequest) {
            const compositeProduct =
              readyProduct ??
              (await this.createProductImageResolver().prepareForBinding({
                ...productRequest,
                stage: input.stage,
              }));
            readyProduct = compositeProduct;
            outreachComposite =
              (await this.prepareComposite(
                {
                  input: { ...input, productImage: productRequest },
                  registration,
                  reference: common.reference,
                  product: compositeProduct,
                  shopName: await variables.resolve("shop.name"),
                  shopSite: shopDomain,
                  ...(mediaSignal ? { signal: mediaSignal } : {}),
                },
                this.logger,
              )) ?? undefined;
          }
          if (!outreachComposite || !readyProduct) {
            headerFailureStage = productRequest
              ? "COMPOSITE_PREPARATION"
              : "PRODUCT_SOURCE_MISSING";
            throw new BindingUnavailable("MEDIA_NOT_READY");
          }
          variables = variablesFor(readyProduct, outreachComposite);
          variables.useCommonLayout();
        }
        const captureCommon = async (
          components: readonly import("./recovery-template.types.js").PreparedMetaComponent[],
        ) => {
          if (common.kind === "present")
            commonLayout = {
              reference: common.reference,
              variables: {
                "shop.name": await variables.resolve("shop.name"),
                "shop.websiteUrl": await variables.resolve("shop.websiteUrl"),
                "checkout.url": variables.checkout(),
              },
              parameters: {
                header: components
                  .filter((c) => c.type === "header")
                  .flatMap((c) =>
                    c.parameters
                      .filter((p) => p.type === "text")
                      .map((p) => (p as { text: string }).text),
                  ),
                body: components
                  .filter((c) => c.type === "body")
                  .flatMap((c) => c.parameters.map((p) => p.text)),
              },
            };
        };
        if (input.stage !== "INITIAL" || snapshotOnly) {
          if (
            input.stage === "INITIAL" &&
            !variables.checkout().startsWith("https://")
          )
            throw new BindingUnavailable("CHECKOUT_UNTRUSTED");
          const prepared = await prepareFrozenComponents({
            registration,
            variables,
            onImageHeaderUnavailable: () => {
              headerFailureStage = "HEADER_BINDING";
            },
          });
          await captureCommon(prepared.components);
          return prepared;
        }
        // Shared still renders and verifies the final initial projection. This
        // local immutable check precedes optional IMAGE availability decisions.
        if (selectedFormat === "IMAGE") verifyFrozenTemplate(registration);
        if (
          !input.outreachEvaluation ||
          input.outreachEvaluation.shopId !== input.shopId
        )
          throw new BindingUnavailable("INVALID_REQUEST");
        if (
          !input.checkoutItems ||
          input.checkoutItems.shopId !== input.shopId ||
          !Array.isArray(input.checkoutItems.lineItems) ||
          input.checkoutItems.lineItems.length === 0
        )
          throw new BindingUnavailable("BINDING_VALUE_UNAVAILABLE");
        const evaluated = input.outreachEvaluation;
        const basketItems = input.checkoutItems.lineItems;
        const verifiedByKey = evaluated.basketVerification
          ? new Map(evaluated.lines.map((line) => [line.lineKey, line]))
          : null;
        const bindingsToVerify = basketItems.map((raw, index) => ({
          raw,
          verified: verifiedByKey
            ? verifiedByKey.get(`line-${String(index + 1).padStart(4, "0")}`)
            : evaluated.lines[index],
        })).filter(({ verified }) => !verifiedByKey || Boolean(verified));
        if (
          bindingsToVerify.length !== evaluated.lines.length ||
          bindingsToVerify.some(({ raw, verified }) => {
            const line =
              raw && typeof raw === "object"
                ? (raw as Record<string, unknown>)
                : null;
            return (
              !line ||
              !verified ||
              !Number.isSafeInteger(line.quantity) ||
              Number(line.quantity) <= 0 ||
              line.quantity !== verified.quantity ||
              (typeof line.productId === "string" &&
                line.productId !== verified.productId) ||
              ((typeof line.variantId === "string" ||
                line.variantId === null) &&
                line.variantId !== verified.variantId)
            );
          })
        )
          throw new BindingUnavailable("BINDING_VALUE_UNAVAILABLE");
        const savedItems = verifiedByKey ? basketItems.flatMap((raw) => {
          const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : null;
          if (!item || typeof item.title !== "string" || item.title.length > 160 ||
              !Number.isSafeInteger(item.quantity) || Number(item.quantity) <= 0) return [];
          return [{
            title: item.title,
            quantity: item.quantity as number,
            variantTitle: typeof item.variantTitle === "string" && item.variantTitle.length <= 160
              ? item.variantTitle
              : null,
          }];
        }) : undefined;
        // Preserve host-owned mandatory saved-brand/media validation. Shared's
        // generic shopName cannot supply a missing required semantic binding.
        const bindings = registration.parameterBindingsSnapshot as {
          header?: { variable: string }[];
          body?: { variable: string }[];
        };
        for (const binding of [
          ...(bindings.header ?? []),
          ...(bindings.body ?? []),
        ]) {
          if (binding.variable !== "checkout.itemsSummary")
            await variables.resolve(
              binding.variable as Parameters<typeof variables.resolve>[0],
            );
        }
        const checkoutUrl = variables.checkout();
        if (
          !URL.canParse(checkoutUrl) ||
          new URL(checkoutUrl).protocol !== "https:"
        )
          throw new BindingUnavailable("CHECKOUT_UNTRUSTED");
        const preparedBrand = await variables.preparedBrand();
        const textKeys = new Set(
          [...(bindings.header ?? []), ...(bindings.body ?? [])].map(
            (binding) => binding.variable,
          ),
        );
        const preparedBrandMedia = {
          logo: textKeys.has("shopBrand.logoUrl")
            ? await variables.preparedBrandMedia("LOGO")
            : null,
          squareLogo: textKeys.has("shopBrand.squareLogoUrl")
            ? await variables.preparedBrandMedia("SQUARE_LOGO")
            : null,
          coverImage: textKeys.has("shopBrand.coverImageUrl")
            ? await variables.preparedBrandMedia("COVER_IMAGE")
            : null,
        };
        let headerMedia: InitialOutreachRenderInput["headerMedia"] = null;
        try {
          if (selectedFormat === "IMAGE" && role)
            headerMedia = {
              shopId: input.shopId,
              role,
              status: "READY",
              kind: "R2_DERIVATIVE",
              httpsUrl: await variables.imageHeader(role),
            };
        } catch (error) {
          if (
            error instanceof BindingUnavailable &&
            error.reason === "MEDIA_NOT_READY"
          )
            headerFailureStage = "HEADER_BINDING";
          throw error;
        }
        const projection = JSON.parse(JSON.stringify(selectedAssignment));
        // Local authoring provenance is validated separately; the published
        // provider projection remains its exact existing strict contract.
        delete projection.variant.metaRegistration.locale.localeAst;
        const renderInput = {
          schemaVersion: 1,
          evaluation: input.outreachEvaluation,
          preparedProjection:
            projection as InitialOutreachRenderInput["preparedProjection"],
          preparedBrand,
          preparedBrandMedia,
          variables: {
            ...(savedItems?.length ? { savedItems } : {}),
            shopName: await variables.resolve("shop.name"),
            ...(textKeys.has("shop.websiteUrl")
              ? { shopWebsiteUrl: await variables.resolve("shop.websiteUrl") }
              : {}),
            customerFirstName: input.customerFirstName ?? null,
            checkoutUrl,
            shopCategory: JSON.stringify(
              registration.parameterBindingsSnapshot,
            ).includes("shop.categoryName")
              ? await variables.resolve("shop.categoryName")
              : null,
          },
          headerMedia,
        } as const;
        const checkedInput =
          InitialOutreachRenderInputSchema.safeParse(renderInput);
        if (!checkedInput.success)
          throw new BindingUnavailable(
            checkedInput.error.issues.some(
              (issue) =>
                issue.path.includes("componentsSnapshot") ||
                issue.path.includes("parameterBindingsSnapshot"),
            )
              ? "BINDINGS_INVALID"
              : "INVALID_REQUEST",
          );
        const rendered = renderInitialOutreachPreview(checkedInput.data);
        if (rendered.kind !== "ready")
          throw new BindingUnavailable(rendered.reasonCode);
        await captureCommon(rendered.parameters);
        renderedText = rendered.renderedText;
        return {
          components: rendered.parameters,
          bindingFingerprint: rendered.templateProvenance.bindingFingerprint,
        };
      };
      const prepareAlternative = (
        assignment: SelectedAssignment,
        format: "IMAGE" | "TEXT",
      ) => {
        selectedAssignment = assignment;
        selectedFormat = format;
        registration = assignment.variant.metaRegistration!;
        checkoutItemsDecision = decideInitialCheckoutItemsBinding({
          stage: input.stage,
          parameterBindingsSnapshot: registration.parameterBindingsSnapshot,
        });
        if (!checkoutItemsDecision.ok)
          throw new BindingUnavailable(checkoutItemsDecision.reason);
        return prepareSelected();
      };
      let preparedBindings:
        | Awaited<ReturnType<typeof prepareFrozenComponents>>
        | undefined;
      try {
        const initialHeaderRole =
          selectedFormat === "IMAGE" && input.stage === "INITIAL"
            ? (
                registration.parameterBindingsSnapshot as {
                  headerMediaRole?: string;
                }
              ).headerMediaRole
            : undefined;
        const bindBasketImage = async (
          request: OutreachProductImageRequest,
          product: PreparedOutreachProductMedia,
          signal: AbortSignal,
        ) => {
          try {
            return await prepareSelected(product, request, signal);
          } catch (error) {
            if (
              error instanceof BindingUnavailable &&
              error.reason === "MEDIA_NOT_READY" &&
              headerFailureStage
            )
              return null;
            throw error;
          }
        };
        if (
          input.initialProductImages &&
          (initialHeaderRole === "CHECKOUT_PRODUCT" ||
            initialHeaderRole === "OUTREACH_COMPOSITE")
        ) {
          verifyFrozenTemplate(registration);
          preparedBindings =
            (await prepareInitialBasketImage(
              input.initialProductImages,
              this.createProductImageResolver(),
              bindBasketImage,
              this.logger,
            )) ?? undefined;
        } else if (
          initialHeaderRole === "CHECKOUT_PRODUCT" &&
          input.productImage
        ) {
          verifyFrozenTemplate(registration);
          productMedia =
            await this.createProductImageResolver().prepareForBinding(
              input.productImage,
            );
        }
        preparedBindings ??= await prepareSelected(productMedia);
      } catch (error) {
        if (
          !automatic ||
          selectedFormat !== "IMAGE" ||
          !(error instanceof BindingUnavailable) ||
          error.reason !== "MEDIA_NOT_READY" ||
          !headerFailureStage
        )
          throw error;
        const imageDiagnostic = {
          recoveryId: (input.initialProductImages?.[0] ?? input.productImage)
            ?.checkoutRecoveryId,
          outreachAttemptId:
            (input.initialProductImages?.[0] ?? input.productImage)
              ?.outreachAttemptId ?? input.outreachEvaluation?.runId,
          stage: input.stage,
          imageVariantId: selectedAssignment.variant.id,
          imageRegistrationId: registration.id,
          imageReason: error.reason,
          headerFailureStage,
          headerMediaRole:
            (
              registration.parameterBindingsSnapshot as {
                headerMediaRole?: string;
              } | null
            )?.headerMediaRole ?? null,
          productSourcePresent:
            Boolean(input.initialProductImages?.length) ||
            Boolean(input.productImage),
        };
        if (
          initialImageFirst &&
          (imageDiagnostic.headerMediaRole === "CHECKOUT_PRODUCT" ||
            imageDiagnostic.headerMediaRole === "OUTREACH_COMPOSITE")
        ) {
          const companyHeader = select("IMAGE", false);
          if (companyHeader.outcome === "selected") {
            try {
              preparedBindings = await prepareAlternative(
                companyHeader.value,
                "IMAGE",
              );
            } catch (companyError) {
              if (
                !(companyError instanceof BindingUnavailable) ||
                companyError.reason !== "MEDIA_NOT_READY" ||
                headerFailureStage !== "HEADER_BINDING"
              )
                throw companyError;
              this.logger.warn("recovery_template.prepare.company_header_unavailable", {
                shopId: input.shopId,
                purpose,
                ...imageDiagnostic,
                error: companyError.cause ?? companyError,
              });
            }
          } else if (companyHeader.reason !== "NO_APPROVED_ASSIGNMENT") {
            return unavailable(companyHeader.reason);
          }
        }
        if (!preparedBindings) {
          const textFallback = select("TEXT");
          if (textFallback.outcome !== "selected") {
            this.logger.warn(
              "recovery_template.prepare.text_fallback_unavailable",
              {
                shopId: input.shopId,
                purpose,
                ...imageDiagnostic,
                textReason: textFallback.reason,
              },
            );
            return unavailable(
              textFallback.reason === "NO_APPROVED_ASSIGNMENT"
                ? error.reason
                : textFallback.reason,
            );
          }
          preparedBindings = await prepareAlternative(
            textFallback.value,
            "TEXT",
          );
          this.logger.warn("recovery_template.prepare.text_fallback_selected", {
            shopId: input.shopId,
            purpose,
            ...imageDiagnostic,
            textVariantId: textFallback.value.variant.id,
            languageTag: textFallback.value.canonicalLanguageTag,
          });
        }
      }
      if (
        imageSelectionFailure &&
        imageSelectionFailure !== "NO_APPROVED_ASSIGNMENT"
      ) {
        this.logger.warn("recovery_template.prepare.text_fallback_selected", {
          shopId: input.shopId,
          purpose,
          imageReason: imageSelectionFailure,
          textVariantId: selectedAssignment.variant.id,
          languageTag: selectedAssignment.canonicalLanguageTag,
        });
      }
      if (outreachComposite) {
        const image = (outreachComposite as PreparedOutreachComposite).image;
        this.logger.info?.("recovery_template.prepare.composite_header_ready", {
          shopId: input.shopId,
          recoveryId: image.provenance.checkoutRecoveryId,
          outreachAttemptId: image.provenance.outreachAttemptId,
          stage: input.stage,
          registrationId: registration.id,
          objectKey: image.objectKey,
          contentSha256: image.contentSha256,
          logoIncluded: image.provenance.logo !== null,
        });
      }
      return {
        ...(renderedText !== undefined ? { renderedText } : {}),
        outcome: "prepared",
        shopId: input.shopId,
        senderWabaId: configuredSender,
        purpose,
        variantId: selectedAssignment.variant.id,
        registrationId: registration.id,
        definitionId: registration.locale.definition.id,
        providerTemplateId: registration.providerTemplateId!,
        providerTemplateName: registration.providerTemplateName,
        providerLanguageCode: registration.providerLanguageCode,
        canonicalLanguageTag: selectedAssignment.canonicalLanguageTag,
        selectionSource: selectedAssignment.selectionSource,
        submittedContentHash: registration.submittedContentHash,
        bindingFingerprint: preparedBindings.bindingFingerprint,
        ...(commonLayout ? { commonLayout } : {}),
        ...(outreachComposite ? { outreachComposite } : {}),
        initialCheckoutItemsBodyPosition: checkoutItemsDecision.bodyPosition,
        template: {
          name: registration.providerTemplateName,
          language: { code: registration.providerLanguageCode },
          components: preparedBindings.components,
        },
      } satisfies PreparedRecoveryTemplate;
    } catch (error) {
      if (error instanceof BindingUnavailable) {
        // This is a typed business rejection, not a swallowed operational
        // error. The reason (never the customer, offer or checkout URL) is logged.
        this.logger.warn("recovery_template.prepare.binding_unavailable", {
          shopId: typeof input?.shopId === "string" ? input.shopId : "unknown",
          purpose: purpose ?? "unknown",
          reason: error.reason,
          errorType: error.name,
          errorMessage: error instanceof Error ? error.message : String(error),
          error: error,
        });
        return { outcome: "unavailable", reason: error.reason, purpose };
      }
      // Unexpected DB, sender-config, integrity or media-reader exceptions
      // must remain retryable upstream. Do not log exception.message/stack:
      // arbitrary external errors can include PII, checkout links or tokens.
      this.logger.error("recovery_template.prepare.failed", {
        shopId: typeof input?.shopId === "string" ? input.shopId : "unknown",
        purpose: purpose ?? "unknown",
        errorType: error instanceof Error ? error.name : "unknown",
        // The Shared logger performs bounded, stack-free Error serialization.
        // Do not duplicate arbitrary provider/database messages into fields.
        error: error,
      });
      throw error;
    }
  }
}

export const recoveryTemplatePreparer = new RecoveryTemplatePreparer();
