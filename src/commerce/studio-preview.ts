import type { InitialOutreachEvaluationResult } from "@modainteract/moda-interact-shared/commerce/outreach";
import prisma from "../lib/db.js";
import { automatedRecoveryTemplateService } from "../services/recovery-template-integration/automated-recovery-template.service.js";
import { PrismaConversationWrapperReadRepository } from "../services/conversation-wrappers/repository.js";
import type { CommercePresentationInput } from "../services/conversation-wrappers/contracts.js";
import { ConversationWrapperService } from "../services/conversation-wrappers/service.js";
import { composeAiOutbound } from "../services/conversation-wrappers/compose-ai-outbound.js";
import { sendConversationPayload } from "../services/send-conversation-payload.js";
import { WhatsAppService } from "../services/whatsapp.service.js";

export const studioPreviewContractVersion = 1;
const recipient = "15550100000";

function captureTransport() {
  const messages: unknown[] = [];
  const provider = new WhatsAppService(async (_url, request) => {
    if (request?.method !== "POST" || typeof request.body !== "string")
      throw new Error("INVALID_PREVIEW_TRANSPORT_OPERATION");

    const { to, ...message } = JSON.parse(request.body);
    if (to !== recipient)
      throw new Error("INVALID_PREVIEW_TRANSPORT_RECIPIENT");
    messages.push(message);
    return Response.json({
      messages: [{ id: `wamid.studio-preview-${messages.length}` }],
    });
  });
  return { messages, provider };
}

export async function previewInitialReminder(input: {
  shopId: string;
  recoveryId: string;
  evaluation: Extract<InitialOutreachEvaluationResult, { kind: "ready" }>;
  signal: AbortSignal;
}) {
  input.signal.throwIfAborted();
  const result = await automatedRecoveryTemplateService.prepareForStudio(input);
  input.signal.throwIfAborted();
  if (result.kind === "unavailable")
    return { kind: "refused" as const, reason: result.reason };
  const { prepared } = result;
  const registration = await prisma.whatsAppTemplateMetaRegistration.findUnique(
    {
      where: { id: prepared.registrationId },
      select: {
        localeId: true,
        componentsSnapshot: true,
        parameterBindingsSnapshot: true,
      },
    },
  );
  if (!registration || !prepared.renderedText)
    return {
      kind: "refused" as const,
      reason: "TEMPLATE_CONTENT_UNRENDERABLE",
    };
  const components = registration.componentsSnapshot;
  const buttons = Array.isArray(components)
    ? components.find(
        (component) =>
          typeof component === "object" &&
          component !== null &&
          "type" in component &&
          component.type === "BUTTONS",
      )
    : null;
  const buttonLabels =
    buttons &&
    typeof buttons === "object" &&
    "buttons" in buttons &&
    Array.isArray(buttons.buttons)
      ? buttons.buttons.flatMap((button) =>
          button &&
          typeof button === "object" &&
          "text" in button &&
          typeof button.text === "string"
            ? [button.text]
            : [],
        )
      : [];
  const bindings = registration.parameterBindingsSnapshot;
  const role =
    bindings && typeof bindings === "object" && "headerMediaRole" in bindings
      ? bindings.headerMediaRole
      : null;
  const { provider, messages } = captureTransport();
  input.signal.throwIfAborted();
  await provider.sendWhatsAppTemplate({ ...result.send, to: recipient });
  return {
    kind: "ready" as const,
    renderedText: prepared.renderedText,
    templateId: prepared.variantId,
    localeId: registration.localeId,
    languageTag: prepared.canonicalLanguageTag,
    buttonLabels,
    headerPreview: result.send.imageHeader
      ? {
          shopId: input.shopId,
          status: "READY",
          kind: "R2_DERIVATIVE",
          role,
          httpsUrl: result.send.imageHeader.link,
        }
      : null,
    payload: messages[0],
  };
}

export async function previewShopperReply(input: {
  shopId: string;
  recoveryId: string;
  conversationId: string;
  messageId: string;
  languageTag: string;
  commercePresentation: CommercePresentationInput;
  deadlineAt: number;
  signal: AbortSignal;
}) {
  input.signal.throwIfAborted();
  const repository = new PrismaConversationWrapperReadRepository();
  const wrapper = new ConversationWrapperService({
    onMissingSlot: "passthrough",
    repository: {
      loadContext: (conversationId) =>
        conversationId === input.conversationId
          ? repository.loadCheckoutPreviewContext(input)
          : Promise.resolve("TENANT_MISMATCH"),
      loadSlots: () => repository.loadSlots(),
    },
  });
  const composed = await composeAiOutbound(wrapper, {
    conversationId: input.conversationId,
    messageId: input.messageId,
    generatedResponse: input.commercePresentation.envelope.replyText,
    commercePresentation: input.commercePresentation,
    mediaDeadlineAt: input.deadlineAt,
  });
  if (composed.kind === "refused") return composed;

  const { messages, provider } = captureTransport();
  if (composed.multipartPlan) {
    for (const { plan } of composed.multipartPlan.parts) {
      input.signal.throwIfAborted();
      await sendConversationPayload(provider, {
        to: recipient,
        outboundText: plan.body,
        plan,
      });
    }
  } else {
    input.signal.throwIfAborted();
    await sendConversationPayload(provider, {
      to: recipient,
      outboundText: composed.text,
      plan: composed.deliveryPlan,
    });
  }
  return {
    kind: "ready" as const,
    body: composed.text,
    wrapper: composed.wrapper
      ? {
          definitionId: composed.wrapper.wrapperDefinitionId,
          localeId: composed.wrapper.localeId,
          contentHash: composed.wrapper.contentHash,
          slotEditVersion: composed.wrapper.slotEditVersion,
        }
      : null,
    presentedPairs: composed.presentedPairs,
    payloads: messages,
  };
}
