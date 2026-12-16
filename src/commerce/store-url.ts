import { isIP } from "node:net";
import { CommerceHostError } from "./mcp-client.js";

export function safeStoreUrl(domain: string): string {
  // Shop domains are trusted database fields but still reject control characters before URL parsing.
  // eslint-disable-next-line no-control-regex
  if (!domain || domain.length > 2_048 || /[\u0000-\u001f\u007f]/.test(domain))
    throw new CommerceHostError("INVALID_INPUT");
  const input = /^https:\/\//i.test(domain) ? domain : `https://${domain}`;
  let url: URL;
  try {
    url = new URL(input);
  } catch (error) {
    throw new CommerceHostError("INVALID_INPUT", false, undefined, error);
  }
  const authority = input.match(/^https:\/\/([^/?#]+)/i)?.[1] ?? "";
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    authority.includes("@") ||
    authority.includes(":") ||
    /[?#]/.test(input) ||
    url.port ||
    url.search ||
    url.hash ||
    !url.hostname ||
    isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0 ||
    url.hostname === "localhost" ||
    url.hostname.endsWith(".localhost")
  ) {
    throw new CommerceHostError("INVALID_INPUT");
  }
  const safeUrl = url.toString().replace(/\/$/, "");
  if (safeUrl.length > 2_048) throw new CommerceHostError("INVALID_INPUT");
  return safeUrl;
}
