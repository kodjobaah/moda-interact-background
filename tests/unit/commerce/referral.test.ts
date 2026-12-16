import { describe, expect, it } from "vitest";
import { renderStoreReferral } from "../../../src/commerce/referral.js";

describe("store referrals", () => {
  it.each([
    ["example.myshopify.com", "https://example.myshopify.com"],
    ["https://shop.example.com", "https://shop.example.com"],
    ["https://example.com/store/", "https://example.com/store"],
  ])("links back to the verified store %s", (domain, url) => {
    expect(renderStoreReferral(domain, "en-GB")).toBe(
      `Please contact the store directly for help with this question: ${url}`,
    );
  });

  it.each([
    "http://shop.example.com",
    "https://shop.example.com@other.example.com",
    "https://shop.example.com/?destination=other",
    "https://127.0.0.1",
  ])("rejects an invalid store address %s", (url) => {
    expect(() => renderStoreReferral(url, "en-GB")).toThrow("INVALID_INPUT");
  });
});
