import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { CleanupLocator } from "./cleanup-steps.js";
import { ownedConversations } from "./database-cleanup.js";
import type { ShopPurgeScope } from "./purge-shop-generation.js";

type PublicMediaConfiguration = { bucketName: string; publicOrigin: string };

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") {
    return Object.values(value).flatMap(strings);
  }
  return [];
}

export function publicMediaKeyOwner(
  key: string,
  scope: Pick<ShopPurgeScope, "shopId" | "domain">,
): string | null {
  const parts = key.split("/");
  const tenantHash = createHash("sha256").update(scope.shopId).digest("hex");
  const sha = /^[a-f0-9]{64}$/;
  const jpeg = /^[a-f0-9]{64}\.jpg$/;
  if (
    parts[0] === "conversation-products" &&
    parts[1] === "v1" &&
    parts.length === 5 &&
    parts[2] === tenantHash &&
    sha.test(parts[3]!) &&
    jpeg.test(parts[4]!)
  )
    return scope.shopId;

  if (
    parts[0] === "shop-brands" &&
    parts.length === 4 &&
    parts[1] === scope.domain &&
    ["logo", "square_logo", "cover_image"].includes(parts[2]!) &&
    /^sha256-[a-f0-9]{64}\.(jpg|png)$/.test(parts[3]!)
  )
    return scope.shopId;

  const attemptId = /^[A-Za-z0-9_-]{1,128}$/;
  const dated = (offset: number) =>
    /^\d{4}$/.test(parts[offset]!) &&
    /^\d{2}$/.test(parts[offset + 1]!) &&
    /^\d{2}$/.test(parts[offset + 2]!);
  if (
    parts[0] === "outreach-composites" &&
    parts[1] === "v1" &&
    parts[2] === "shopify" &&
    parts.length === 11 &&
    dated(4) &&
    attemptId.test(parts[7]!) &&
    parts[8] === tenantHash &&
    sha.test(parts[9]!) &&
    jpeg.test(parts[10]!)
  )
    return parts[7]!;

  if (
    parts[0] === "outreach-products" &&
    parts[1] === "shopify" &&
    parts.length === 10 &&
    dated(3) &&
    attemptId.test(parts[6]!) &&
    /^p-[a-f0-9]{64}$/.test(parts[7]!) &&
    /^v-(none|[a-f0-9]{64})$/.test(parts[8]!) &&
    /^sha256-[a-f0-9]{64}\.jpg$/.test(parts[9]!)
  )
    return parts[6]!;

  return null;
}

export async function inventoryPublicMedia(
  tx: Pick<
    Prisma.TransactionClient,
    | "shopBrand"
    | "conversationMessage"
    | "conversationDeliveryPart"
    | "commerceConversationProductContext"
    | "recoveryOutreachAttempt"
  >,
  scope: Pick<ShopPurgeScope, "shopId" | "domain">,
  config: PublicMediaConfiguration,
  customerScope?: {
    recovery: Prisma.CheckoutRecoveryWhereInput;
    conversation: Prisma.ConversationWhereInput;
  },
): Promise<CleanupLocator[]> {
  const where = { shopId: scope.shopId };
  const conversation =
    customerScope?.conversation ?? ownedConversations(scope.shopId);
  const [brand, presentations, parts, productContexts, attempts] =
    await Promise.all([
      customerScope
        ? null
        : tx.shopBrand.findUnique({
            where,
            select: {
              logoUrl: true,
              squareLogoUrl: true,
              coverImageUrl: true,
              whatsAppMedia: true,
            },
          }),
      tx.conversationMessage.findMany({
        where: { conversation },
        select: { outboundPresentation: true },
      }),
      tx.conversationDeliveryPart.findMany({
        where: { message: { conversation } },
        select: { payload: true, sourceIdentity: true },
      }),
      tx.commerceConversationProductContext.findMany({
        where: { ...where, ...(customerScope ? { conversation } : {}) },
        select: { references: true },
      }),
      tx.recoveryOutreachAttempt.findMany({
        where: { checkoutRecovery: customerScope?.recovery ?? where },
        select: { id: true, offerSnapshot: true },
      }),
    ]);

  const owners = new Set([scope.shopId, ...attempts.map(({ id }) => id)]);
  const keys = new Set<string>();
  const prefix = `${new URL(config.publicOrigin).origin}/`;
  for (const value of strings([
    brand,
    presentations,
    parts,
    productContexts,
    attempts,
  ])) {
    const key = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    const owner = publicMediaKeyOwner(key, scope);
    if (owner && owners.has(owner)) keys.add(key);
  }
  return [...keys].map((key) => ({
    kind: "r2-object",
    bucket: config.bucketName,
    key,
  }));
}

// Keys have an ASCII allowlist. Match a substring conservatively so historical
// presentations that embed references inside strings can keep an object alive.
export async function hasPublicMediaReference(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  key: string,
): Promise<boolean> {
  const [result] = await db.$queryRaw<{ referenced: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM commerce."ShopBrand" AS brand
        WHERE strpos(to_jsonb(brand)::text, ${key}) > 0
      UNION ALL
      SELECT 1 FROM whatsapp."ConversationDeliveryPart"
        WHERE strpos(payload::text, ${key}) > 0 OR strpos("sourceIdentity"::text, ${key}) > 0
      UNION ALL
      SELECT 1 FROM whatsapp."ConversationMessage"
        WHERE strpos(content, ${key}) > 0 OR strpos("outboundPresentation"::text, ${key}) > 0
      UNION ALL
      SELECT 1 FROM whatsapp."CommerceConversationProductContext"
        WHERE strpos("references"::text, ${key}) > 0
      UNION ALL
      SELECT 1 FROM commerce."RecoveryOutreachAttempt"
        WHERE strpos("offerSnapshot"::text, ${key}) > 0
    ) AS referenced
  `;
  return result?.referenced !== false;
}
