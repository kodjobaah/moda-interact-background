import { CommerceHostError } from "./mcp-client.js";
const referralText: Record<string, string> = {
  en: "Please contact the store directly for help with this question:",
  fr: "Veuillez contacter directement la boutique pour obtenir de l’aide sur cette question :",
  de: "Bitte wenden Sie sich bei dieser Frage direkt an den Shop:",
  es: "Contacta directamente con la tienda para obtener ayuda con esta pregunta:",
  it: "Contatta direttamente il negozio per ricevere assistenza su questa domanda:",
  pt: "Entre em contato diretamente com a loja para obter ajuda com esta pergunta:",
  nl: "Neem voor hulp bij deze vraag rechtstreeks contact op met de winkel:",
};
export function renderStoreReferral(domain: string, languageTag: string) {
  // Shop.domain comes from the verified recovery owner, never from tool/model text.
  if (
    !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(domain)
  )
    throw new CommerceHostError("INVALID_INPUT");
  const tag = new Intl.Locale(languageTag).language;
  return `${referralText[tag] ?? referralText.en} https://${domain}`;
}
