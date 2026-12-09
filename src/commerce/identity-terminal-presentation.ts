import {
  createInternationalizationRuntime,
  type ModaSupportedLanguageTag,
} from "@modainteract/moda-interact-shared/internationalization";
import { BRIEF_PRODUCT_COPY } from "./brief-product-list.js";
import {
  canonicalJson,
  CommerceProductSchema,
  type CommerceFinalResponse,
  type CommerceTurnIdentity,
  type Digest,
} from "@modainteract/moda-interact-shared/commerce";
import {
  CommerceVerifiedPresentationSchema,
  formatObservedMoney,
  verifyCommerceProductFacts,
  verifyCommerceOptionFacts,
  renderCommerceProductFacts,
  type CommerceVerifiedPresentation,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import type {
  TerminalDecisionBinding,
  TerminalDecisionInput,
  TerminalDecisionResult,
} from "@modainteract/moda-interact-shared/commerce/runner";
const OPTION_STOCK_LIMITATION: Record<ModaSupportedLanguageTag, string> = {
  "zh-Hans": "列出的选项不代表有库存。",
  "zh-Hant": "列出的選項不代表有庫存。",
  cs: "Uvedené možnosti nepotvrzují dostupnost zboží.",
  da: "De viste valgmuligheder bekræfter ikke lagerstatus.",
  de: "Die aufgeführten Optionen bestätigen keinen Lagerbestand.",
  en: "The listed options do not confirm which variants are in stock.",
  es: "Las opciones indicadas no confirman qué variantes están en stock.",
  fi: "Luetellut vaihtoehdot eivät vahvista varastosaldoa.",
  fr: "Les options indiquées ne confirment pas quelles variantes sont en stock.",
  it: "Le opzioni elencate non confermano quali varianti sono disponibili.",
  ja: "表示されているオプションだけでは在庫の有無は確認できません。",
  ko: "표시된 옵션만으로는 재고 여부를 확인할 수 없습니다.",
  nb: "Alternativene som vises, bekrefter ikke lagerstatus.",
  nl: "De getoonde opties bevestigen niet welke varianten op voorraad zijn.",
  pl: "Wymienione opcje nie potwierdzają dostępności wariantów.",
  "pt-BR": "As opções listadas não confirmam quais variantes estão em estoque.",
  "pt-PT": "As opções apresentadas não confirmam quais as variantes em stock.",
  sv: "De angivna alternativen bekräftar inte vilka varianter som finns i lager.",
  th: "ตัวเลือกที่แสดงไม่ได้ยืนยันว่ารุ่นใดมีสินค้าในสต็อก",
  tr: "Listelenen seçenekler hangi varyantların stokta olduğunu doğrulamaz.",
};
export type RecoveryIdentityMode = "PRODUCT_DETAILS" | "PRODUCT_OPTIONS";
export function recoveryIdentityMode(
  toolName: string,
): RecoveryIdentityMode | null {
  return toolName === "recovery_complete_details"
    ? "PRODUCT_DETAILS"
    : toolName === "recovery_complete_options"
      ? "PRODUCT_OPTIONS"
      : null;
}
export type RecoveryIdentityDecisionReceipt = Readonly<{
  binding: TerminalDecisionBinding;
  mode: RecoveryIdentityMode;
  canonicalSha256: string;
}>;
export function captureRecoveryIdentityDecision(
  input: TerminalDecisionInput,
  result: TerminalDecisionResult,
  digest: Digest,
): RecoveryIdentityDecisionReceipt | null {
  const mode = recoveryIdentityMode(input.call.name);
  return mode && result.kind === "decision"
    ? Object.freeze({
        binding: input.binding,
        mode,
        canonicalSha256: digest(canonicalJson(result.value)),
      })
    : null;
}
/** Called only after the host has independently refreshed/verified facts. Raw
 * provider transport and ordinary model replies are never changed by this. */
export function renderRefreshedRecoveryIdentityDecision(input: {
  receipt: RecoveryIdentityDecisionReceipt;
  original: CommerceFinalResponse;
  turn: CommerceTurnIdentity;
  responseContractHash: string;
  presentation: CommerceVerifiedPresentation;
  currentProducts: readonly unknown[];
  digest: Digest;
}): string {
  const { receipt } = input;
  if (
    canonicalJson(receipt.binding.turn) !== canonicalJson(input.turn) ||
    receipt.binding.responseContractHash !== input.responseContractHash ||
    receipt.canonicalSha256 !== input.digest(canonicalJson(input.original)) ||
    input.original.answerKind !== "ANSWER"
  )
    throw new Error("IDENTITY_DECISION_BINDING_INVALID");
  const p = CommerceVerifiedPresentationSchema.parse(input.presentation);
  if (p.disposition !== receipt.mode)
    throw new Error("IDENTITY_DECISION_PRESENTATION_INVALID");
  const field =
    receipt.mode === "PRODUCT_DETAILS"
      ? "productDetailSelections"
      : "productOptionSelections";
  const selected = input.original.details[field];
  const facts =
    receipt.mode === "PRODUCT_DETAILS" ? p.productFacts : p.optionFacts;
  if (
    !Array.isArray(selected) ||
    !selected.length ||
    canonicalJson(selected.map((pair) => [pair.productId, pair.variantId])) !==
      canonicalJson(facts.map((pair) => [pair.productId, pair.variantId]))
  )
    throw new Error("IDENTITY_DECISION_PAIR_INVALID");
  if (receipt.mode === "PRODUCT_OPTIONS") {
    const proof = verifyCommerceOptionFacts(selected, input.currentProducts);
    if (
      proof.kind !== "verified" ||
      canonicalJson(proof.optionFacts) !== canonicalJson(p.optionFacts)
    )
      throw new Error("IDENTITY_DECISION_FACTS_INVALID");
    const stock = verifyCommerceProductFacts(selected, input.currentProducts);
    if (stock.kind !== "verified")
      throw new Error("IDENTITY_DECISION_FACTS_INVALID");
    const rendered = renderCommerceProductFacts(stock.productFacts, p.locale);
    const limitation = OPTION_STOCK_LIMITATION[p.locale];
    const listsOtherOptions = stock.productFacts.some((fact) =>
      fact.options.items.some((option) => option.values.length > 1),
    );
    return listsOtherOptions && !rendered.includes(limitation)
      ? `${rendered}\n\n${limitation}`
      : rendered;
  }
  const proof = verifyCommerceProductFacts(selected, input.currentProducts);
  if (
    proof.kind !== "verified" ||
    canonicalJson(proof.productFacts) !== canonicalJson(p.productFacts)
  )
    throw new Error("IDENTITY_DECISION_FACTS_INVALID");
  const runtime = createInternationalizationRuntime({
    locale: p.locale,
    catalogue: {},
  });
  return p.productFacts
    .map((fact) => {
      const parsed = CommerceProductSchema.safeParse(
        input.currentProducts.find(
          (product) =>
            product &&
            typeof product === "object" &&
            "productId" in product &&
            "variantId" in product &&
            product.productId === fact.productId &&
            product.variantId === fact.variantId,
        ),
      );
      if (!parsed.success) throw new Error("IDENTITY_DECISION_PRODUCT_INVALID");
      const product = parsed.data;
      const body = renderCommerceProductFacts([fact], p.locale);
      if (product.unitPrice === null || product.currency === null) return body;
      const money = formatObservedMoney(
        product.unitPrice,
        product.currency,
        runtime,
      );
      if (money === null) throw new Error("IDENTITY_DECISION_PRICE_INVALID");
      return `${body}\n${BRIEF_PRODUCT_COPY[p.locale][1]}: ${money} ${product.currency}`;
    })
    .join("\n\n");
}
