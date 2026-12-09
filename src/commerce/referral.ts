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
const catalogueReferralText: Record<string, string> = {
  en: "I couldn’t verify a matching product in this shop. Please contact the store to check:",
  fr: "Je n’ai pas pu vérifier qu’un produit correspond à votre demande. Veuillez vous renseigner auprès de la boutique :",
  de: "Ich konnte kein passendes Produkt bestätigen. Bitte fragen Sie direkt beim Shop nach:",
  es: "No pude verificar un producto que coincida con tu solicitud. Consulta directamente con la tienda:",
  it: "Non ho potuto verificare un prodotto corrispondente. Chiedi direttamente al negozio:",
  pt: "Não consegui verificar um produto correspondente. Consulte diretamente a loja:",
  nl: "Ik kon geen passend product verifiëren. Neem rechtstreeks contact op met de winkel:",
};

export function renderStoreReferral(
  domain: string,
  languageTag: string,
  catalogueSearch = false,
) {
  // Shop.domain comes from the verified recovery owner, never from tool/model text.
  if (
    !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(domain)
  )
    throw new CommerceHostError("INVALID_INPUT");
  const tag = new Intl.Locale(languageTag).language;
  const text =
    (catalogueSearch ? catalogueReferralText[tag] : undefined) ??
    referralText[tag] ??
    referralText.en;
  return `${text} https://${domain}`;
}
