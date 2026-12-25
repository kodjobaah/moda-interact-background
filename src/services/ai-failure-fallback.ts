import type { PrismaClient } from "@prisma/client";
import {
  resolveModaConfigurationLocale,
  type ModaSupportedLanguageTag,
} from "@modainteract/moda-interact-shared/internationalization";
import prisma from "../lib/db.js";
import { CommerceHostError } from "../commerce/mcp-client.js";
import { mcpAvailabilityCode } from "../commerce/mcp-availability.js";
import { readFallbackBasketProduct } from "../commerce/fallback-basket-product.js";
import type { ConversationVerifiedProducts } from "@modainteract/moda-interact-shared/commerce/presentation";
import { PrismaConversationWrapperReadRepository } from "./conversation-wrappers/repository.js";
import type { WrapperReadPort } from "./conversation-wrappers/contracts.js";
import { selectedCommonLayout } from "./recovery-multipart/composition.js";
import { formatWholeCheckoutItemsSummary } from "./recovery-template-preparation/recovery-template-items-summary.js";

export const AI_FAILURE_DELIVERY_RESERVE_MS = 15_000;
export const AI_FAILURE_MIN_PREPARATION_SEND_MS = 10_000;
export class GenerationBudgetTimeout extends Error {
  constructor(cause?: unknown) {
    super("AI generation budget exhausted", { cause });
    this.name = "GenerationBudgetTimeout";
  }
}
/** Abort generation at its child deadline; the parent claim is never renewed. */
export async function withGenerationBudget<T>(
  deadlineAt: number,
  run: (signal: AbortSignal) => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  const remaining = deadlineAt - now();
  if (!Number.isFinite(remaining) || remaining <= 0)
    throw new GenerationBudgetTimeout();
  const signal = AbortSignal.timeout(Math.ceil(remaining));
  try {
    return await run(signal);
  } catch (error) {
    if (
      signal.aborted &&
      (error === signal.reason ||
        (error instanceof CommerceHostError &&
          error.diagnostic?.stage === "host.lifecycle" &&
          ["HOST_CANCELLED", "HOST_DEADLINE_EXCEEDED"].includes(
            error.diagnostic.reasonCode,
          )))
    )
      throw new GenerationBudgetTimeout(error);
    throw error;
  }
}
/** This is an application recovery decision, not a relaxation of the runner. */
export function eligibleGenerationFailure(error: unknown): boolean {
  if (error instanceof GenerationBudgetTimeout) return true;
  if (!(error instanceof CommerceHostError)) return false;
  if (mcpReplyFallbackMode(error)) return true;
  const diagnostic = error.diagnostic;
  if (
    [401, 403].includes(
      error.sourceFailure?.httpStatus ?? diagnostic?.statusCode ?? 0,
    )
  )
    return false;
  if (
    !diagnostic ||
    [
      "DENIED",
      "CANCELLED",
      "INVALID_INPUT",
      "CONFIGURATION",
      "INCOMPATIBLE_VERSION",
    ].includes(error.code)
  )
    return false;
  if (
    [
      "host.authorization",
      "host.turn_state",
      "host.grant",
      "host.release",
      "configuration",
      "presentation.verify",
    ].includes(diagnostic.stage)
  )
    return false;
  if (diagnostic.stage === "host.lifecycle")
    return diagnostic.reasonCode === "HOST_DEADLINE_EXCEEDED";
  if (diagnostic.stage === "host.runner_result")
    return (
      diagnostic.reasonCode === "HOST_UNSAFE_MODEL_REPLY" ||
      (diagnostic.reasonCode === "HOST_RUNNER_FAILURE" &&
        !/DENIED|CANCEL|STALE|AUTHORIZ|LEASE/u.test(
          diagnostic.runnerDiagnostic?.reasonCode ?? "",
        ))
    );
  // Only actual tool execution/transport failures, never authentication or grants.
  return (
    ["mcp.tool_call", "mcp.tool_result"].includes(diagnostic.stage) &&
    ![
      "MCP_HTTP_UNAUTHENTICATED",
      "MCP_HTTP_FORBIDDEN",
      "HOST_TOOL_GRANT_MISMATCH",
      "HOST_TOOL_NOT_GRANTED",
    ].includes(diagnostic.reasonCode)
  );
}

export function mcpReplyFallbackMode(
  error: unknown,
): "saved-text" | "acknowledgement" | undefined {
  if (!(error instanceof CommerceHostError)) return;
  if (mcpAvailabilityCode(error)) return "saved-text";
  const diagnostic = error.diagnostic;
  if (
    (diagnostic?.stage === "mcp.authorization" && error.code === "DENIED") ||
    diagnostic?.reasonCode === "HOST_MANIFEST_GRANT_MISMATCH"
  )
    return "acknowledgement";
}

// Application-owned copy. The locale is the selected saved common locale, never
// a failed model's language guess. Entries describe a historical saved snapshot.
export const FAILURE_COPY: Readonly<Record<ModaSupportedLanguageTag, string>> =
  {
    en: "Unfortunately, I’m unable to answer your question right now.",
    fr: "Malheureusement, je ne peux pas répondre à votre question pour le moment.",
    de: "Leider kann ich Ihre Frage gerade nicht beantworten.",
    es: "Lamentablemente, no puedo responder a tu pregunta en este momento.",
    it: "Purtroppo non riesco a rispondere alla tua domanda in questo momento.",
    nl: "Helaas kan ik je vraag momenteel niet beantwoorden.",
    da: "Desværre kan jeg ikke besvare dit spørgsmål lige nu.",
    fi: "Valitettavasti en voi vastata kysymykseesi juuri nyt.",
    nb: "Dessverre kan jeg ikke svare på spørsmålet ditt akkurat nå.",
    sv: "Tyvärr kan jag inte besvara din fråga just nu.",
    cs: "Bohužel teď nemohu odpovědět na vaši otázku.",
    pl: "Niestety nie mogę teraz odpowiedzieć na Twoje pytanie.",
    "pt-BR": "Infelizmente, não consigo responder à sua pergunta agora.",
    "pt-PT":
      "Infelizmente, não consigo responder à sua pergunta neste momento.",
    tr: "Ne yazık ki şu anda sorunuzu yanıtlayamıyorum.",
    ja: "申し訳ありませんが、現在ご質問にお答えできません。",
    ko: "죄송하지만 지금은 질문에 답변할 수 없습니다.",
    "zh-Hans": "很抱歉，我现在无法回答您的问题。",
    "zh-Hant": "很抱歉，我現在無法回答您的問題。",
    th: "ขออภัย ขณะนี้ฉันไม่สามารถตอบคำถามของคุณได้",
  };
const SAVED_BASKET_LABEL: Readonly<Record<ModaSupportedLanguageTag, string>> = {
  en: "Saved basket snapshot",
  fr: "Panier enregistré",
  de: "Gespeicherter Warenkorb",
  es: "Carrito guardado",
  it: "Carrello salvato",
  nl: "Opgeslagen winkelmandje",
  da: "Gemt kurv",
  fi: "Tallennettu ostoskori",
  nb: "Lagret handlekurv",
  sv: "Sparad varukorg",
  cs: "Uložený košík",
  pl: "Zapisany koszyk",
  "pt-BR": "Carrinho salvo",
  "pt-PT": "Carrinho guardado",
  tr: "Kaydedilmiş sepet",
  ja: "保存されたカート",
  ko: "저장된 장바구니",
  "zh-Hans": "已保存的购物车快照",
  "zh-Hant": "已儲存的購物車快照",
  th: "ข้อมูลตะกร้าที่บันทึกไว้",
};
export type AiFailureFallback = Readonly<{
  replyText: string;
  basketProduct?: ConversationVerifiedProducts;
}>;
export type AiFailureFallbackInput = Readonly<{
  conversationId: string;
  shopId: string;
  checkoutRecoveryId: string | null;
  deadlineAt: number;
  inboundVersion?: number;
  mode?: ReturnType<typeof mcpReplyFallbackMode>;
}>;
export class AiFailureFallbackService {
  constructor(
    private readonly db: Pick<PrismaClient, "conversation"> = prisma,
    private readonly wrappers: WrapperReadPort = new PrismaConversationWrapperReadRepository(),
    private readonly now: () => number = Date.now,
    private readonly readBasketProduct = readFallbackBasketProduct,
  ) {}
  async prepare(
    input: AiFailureFallbackInput,
  ): Promise<AiFailureFallback | null> {
    // Leave a real delivery budget within the ORIGINAL claim. No renewed lease.
    if (
      !Number.isSafeInteger(input.deadlineAt) ||
      !input.checkoutRecoveryId ||
      input.deadlineAt - this.now() < AI_FAILURE_MIN_PREPARATION_SEND_MS
    )
      return null;
    const context = await this.wrappers.loadContext(input.conversationId);
    if (
      !context ||
      context === "TENANT_MISMATCH" ||
      context.shopId !== input.shopId ||
      !context.checkoutAvailable
    )
      return null;
    const selected = selectedCommonLayout(
      await this.wrappers.loadSlots(),
      context,
    );
    const row = await this.db.conversation.findUnique({
      where: { id: input.conversationId },
      select: {
        shopId: true,
        customerId: true,
        checkoutRecoveryId: true,
        checkoutRecovery: {
          select: {
            id: true,
            shopId: true,
            customerId: true,
            status: true,
            lineItems: true,
            shop: { select: { platform: true } },
          },
        },
      },
    });
    const recovery = row?.checkoutRecovery;
    if (
      !row ||
      (row.shopId !== null && row.shopId !== input.shopId) ||
      row.checkoutRecoveryId !== input.checkoutRecoveryId ||
      !recovery ||
      recovery.id !== input.checkoutRecoveryId ||
      recovery.shopId !== input.shopId ||
      !recovery.customerId ||
      (row.customerId !== null && row.customerId !== recovery.customerId) ||
      !["DETECTED", "MESSAGE_SENT", "ENGAGED"].includes(recovery.status)
    )
      return null;
    const language =
      selected?.reference.languageTag ??
      resolveModaConfigurationLocale(
        context.conversationLanguageTag ?? context.merchantLanguageTag,
      );
    const tag = language as ModaSupportedLanguageTag;
    const copy = FAILURE_COPY[tag];
    if (!copy) return null;
    if (input.mode === "acknowledgement") return { replyText: copy };
    const basket = formatWholeCheckoutItemsSummary(
      recovery.lineItems,
      language,
    );
    let basketProduct: ConversationVerifiedProducts | undefined;
    const platform = recovery.shop?.platform;
    const lookupBudget = Math.min(
      2000,
      input.deadlineAt - this.now() - AI_FAILURE_MIN_PREPARATION_SEND_MS,
    );
    if (
      basket &&
      (platform === "SHOPIFY" || platform === "WOOCOMMERCE") &&
      input.mode !== "saved-text" &&
      input.inboundVersion !== undefined &&
      lookupBudget > 0
    ) {
      try {
        basketProduct = await this.readBasketProduct(
          {
            contractVersion: "commerce.v1",
            shopId: input.shopId,
            conversationId: input.conversationId,
            checkoutRecoveryId: recovery.id,
            inboundVersion: input.inboundVersion,
          },
          recovery.lineItems,
          platform,
          AbortSignal.timeout(lookupBudget),
        );
      } catch {
        // Product lookup is optional. Keep the complete saved text.
      }
    }
    if (input.deadlineAt - this.now() < AI_FAILURE_MIN_PREPARATION_SEND_MS)
      return null;
    return {
      ...(basketProduct && { basketProduct }),
      replyText: basket
        ? `${copy}\n\n${SAVED_BASKET_LABEL[tag]}\n${basket}`
        : copy,
    };
  }
}
