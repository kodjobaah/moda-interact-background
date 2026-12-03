import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import {
  encryptCredential,
  parseCredentialKeyring,
} from "@modainteract/moda-interact-shared/security/credentials/node";
import type { RecoveryCheckoutSeed } from "../../../src/events/checkout-events.js";
import { ShopifyCheckoutConsentMaterializationService } from "../../../src/services/shopify-checkout-consent-materialization.service.js";

/**
 * Seed consent through the current signed-checkout path, not the legacy
 * projection writer. All credentials here are disposable test fixtures.
 */
export async function seedShopifyInitialOutreachConsent(input: {
  database: PrismaClient;
  shopId: string;
  shopifyCustomerId: string;
  seed: RecoveryCheckoutSeed;
}) {
  const { database, shopId, shopifyCustomerId, seed } = input;
  if (!seed.cartToken || !seed.checkoutUrl) {
    throw new Error("Signed consent fixture requires a cart and checkout URL");
  }

  const now = new Date(seed.detectedAt);
  const keyId = "consent-test-key";
  const secret = JSON.stringify({
    [keyId]: Buffer.alloc(32, 7).toString("base64"),
  });
  const keyring = parseCredentialKeyring(secret);
  const digest = createHash("sha256")
    .update(seed.cartToken.split("?", 1)[0]!.trim(), "utf8")
    .digest("base64url");
  const claims = [
    1,
    shopId,
    "c",
    digest,
    "G",
    "1",
    "en-GB",
    Math.floor(now.getTime() / 1000),
    shopifyCustomerId,
  ];
  const envelope = encryptCredential({
    keyring,
    activeKeyId: keyId,
    plaintext: JSON.stringify(claims),
    aad: JSON.stringify(["moda-shopify-wa-consent", 1, shopId, "c", digest]),
  });
  const receipt = [
    "v1",
    envelope.keyId,
    Buffer.from(envelope.nonce).toString("base64url"),
    Buffer.from(envelope.ciphertext).toString("base64url"),
    Buffer.from(envelope.authTag).toString("base64url"),
  ].join(".");

  const materializer = new ShopifyCheckoutConsentMaterializationService(
    () => secret,
    () => now,
    undefined,
    database,
  );
  return materializer.materialize({
    candidate: {
      shopId,
      shopDomain: seed.shop,
      checkoutToken: seed.checkoutToken,
      cartToken: seed.cartToken,
      abandonedCheckoutUrl: seed.checkoutUrl,
      checkoutCreatedAt: seed.detectedAt,
    },
    checkout: {
      shopifyAbandonedCheckoutId: null,
      abandonedCheckoutUrl: seed.checkoutUrl,
      createdAt: seed.detectedAt,
      completedAt: null,
      shopifyPlus: false,
      consentReceiptAttribute: { kind: "VALUE", value: receipt },
      billingPhone: null,
      shippingPhone: null,
      currencyCode: seed.currency,
      totalPrice: seed.totalPrice,
      internationalContext: {
        languageTag: "en-GB",
        languageSource: null,
        countryCode: "GB",
        currencyCode: "GBP",
        timeZone: null,
        ...seed.internationalContext,
      },
      customer: seed.customer,
      lineItems: seed.lineItems.map((line) => ({
        ...line,
        sku: line.sku ?? null,
      })),
      authoritativeCheckoutAttributes: { kind: "available", values: [] },
    },
    seed,
  });
}
