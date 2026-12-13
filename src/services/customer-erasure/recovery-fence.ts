import type { Prisma } from "@prisma/client";

/** Share the intake lock and keep it through the recovery insert. */
export async function isRecoveryErasurePending(
  tx: Prisma.TransactionClient,
  shopId: string,
  source: "SHOPIFY" | "WOOCOMMERCE",
  customerId: string | null,
  installationId: string | null = null,
): Promise<boolean> {
  await tx.$queryRaw`SELECT commerce.lock_customer_erasure_shop(${shopId})`;
  const [result] = await tx.$queryRaw<{ blocked: boolean }[]>`
    SELECT EXISTS (
      SELECT 1
      FROM commerce."CustomerErasure" e
      JOIN commerce."Customer" c ON c.id = ${customerId} AND c."shopId" = e."shopId"
      WHERE e."shopId" = ${shopId}
        AND e.source::text = ${source}
        AND e."installationId" IS NOT DISTINCT FROM ${installationId}::text
        AND (
          e.selectors ->> 'resolvedCustomerId' = c.id
          OR e.selectors ->> 'platformCustomerId' =
             regexp_replace(c."shopifyCustomerId", '^gid://shopify/Customer/', '')
          OR e.selectors ->> 'email' = lower(c.email)
          OR e.selectors ->> 'phone' = ltrim(c.phone, '+')
          OR EXISTS (
            SELECT 1 FROM commerce."CustomerPhone" p
            WHERE p."customerId" = c.id
              AND p."whatsappCanonicalPhone" = e.selectors ->> 'phone'
              AND p."endedAt" IS NULL
          )
        )
    ) AS blocked
  `;
  return result?.blocked !== false;
}
