import { readDeliveryTimeout } from "../../platform-configuration/delivery-timeouts.js";
import { prepareAutomatedTemplateInput } from "../../conversation-moderation/automated-template-input.js";
import type { ScheduledFollowUpRetryScope } from "../follow-up-eligibility.js";
import type { Ports } from "./ports.js";
import type { Recovery } from "./queries.js";
import { held } from "./types.js";

type LanguageTag = NonNullable<Recovery["conversation"]>["languageTag"];
type Policy = Awaited<ReturnType<Ports["policy"]["resolve"]>>;

export async function prepareFollowUpRetryTemplate(
  ports: Ports,
  scope: ScheduledFollowUpRetryScope,
  policy: Policy,
  conversationLanguageTag: LanguageTag,
  recipient: string,
) {
  // Use the ordinary scheduled-follow-up resolver. Supplying an attempt
  // ID would select the merchant-command-only offer verification path.
  const selected = await ports.template.prepare({
    shopId: scope.shopId,
    recoveryId: scope.recoveryId,
    stage: "FOLLOW_UP",
    textOnly: true,
    policy,
    conversationLanguageTag,
  });
  if (selected.kind !== "prepared") return held(`template:${selected.reason}`);
  const registration = selected.send.templateRegistration;
  if (
    !registration ||
    registration.shopId !== scope.shopId ||
    !registration.purpose.startsWith("FOLLOW_UP_") ||
    registration.providerTemplateName !== selected.send.templateName ||
    registration.providerLanguageCode !== selected.send.languageCode ||
    registration.senderWabaId !== (await ports.provider.getProviderAccountId())
  )
    return held("template-registration-unavailable");
  // The existing moderated body snapshots text and URLs, but not an
  // image link. Do not regenerate an unfrozen media payload on restart.
  if (selected.send.imageHeader)
    return held("follow-up-retry-media-unsupported");
  const prepared = prepareAutomatedTemplateInput({
    ...selected.send,
    to: recipient,
  });
  if (
    selected.admissionToken &&
    !(await ports.template.validateAdmission(
      selected.admissionToken,
      AbortSignal.timeout(
        await readDeliveryTimeout("recoveryRetryVerificationTimeoutMs"),
      ),
    ))
  )
    return held("offer-admission-stale");
  return { kind: "ready", selected, registration, prepared } as const;
}

type ReadyTemplate = Extract<
  Awaited<ReturnType<typeof prepareFollowUpRetryTemplate>>,
  { kind: "ready" }
>;

export async function revalidateFollowUpRetryTemplate(
  ports: Ports,
  clock: () => Date,
  scope: ScheduledFollowUpRetryScope,
  conversationLanguageTag: LanguageTag,
  recipient: string,
  template: ReadyTemplate,
) {
  const { selected, registration, prepared } = template;
  if (
    selected.admissionToken &&
    !(await ports.template.validateAdmission(
      selected.admissionToken,
      AbortSignal.timeout(
        await readDeliveryTimeout("recoveryRetryVerificationTimeoutMs"),
      ),
    ))
  )
    return held("offer-admission-stale-after-funding");
  // The ordinary scheduled path has no merchant-offer admission token.
  // Re-resolve a promised discount just before the permit; if any frozen
  // parameter or registration changes, hold rather than rewrite the opener.
  if (
    selected.send.recoveryPromise?.kind !== undefined &&
    selected.send.recoveryPromise.kind !== "NO_OFFER"
  ) {
    const currentPolicy = await ports.policy.resolve(scope.shopId, clock());
    if (!currentPolicy.followUpEnabled) return held("follow-up-disabled");
    const current = await ports.template.prepare({
      shopId: scope.shopId,
      recoveryId: scope.recoveryId,
      stage: "FOLLOW_UP",
      textOnly: true,
      policy: currentPolicy,
      conversationLanguageTag,
    });
    if (
      current.kind !== "prepared" ||
      current.send.imageHeader ||
      current.send.templateRegistration?.registrationId !==
        registration.registrationId ||
      current.send.templateRegistration?.bindingFingerprint !==
        registration.bindingFingerprint ||
      prepareAutomatedTemplateInput({
        ...current.send,
        to: recipient,
      }).effectiveText !== prepared.effectiveText ||
      (current.admissionToken &&
        !(await ports.template.validateAdmission(
          current.admissionToken,
          AbortSignal.timeout(
            await readDeliveryTimeout("recoveryRetryVerificationTimeoutMs"),
          ),
        )))
    )
      return held("follow-up-offer-or-template-changed");
  }
  return { kind: "ready" } as const;
}
