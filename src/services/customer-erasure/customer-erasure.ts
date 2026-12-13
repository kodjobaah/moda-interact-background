import { randomUUID } from "node:crypto";
import type { CustomerErasure, Prisma, PrismaClient } from "@prisma/client";
import type { Queue } from "bullmq";
import {
  hasPublicMediaReference,
  inventoryPublicMedia,
  publicMediaKeyOwner,
} from "../shop-removal/public-media-cleanup.js";
import { inventoryShopQueueJobs } from "../shop-removal/queue-cleanup.js";
import type { CleanupLocator } from "../shop-removal/cleanup-steps.js";
import {
  removeOwnedQueueJob,
  removeVerifiedObject,
} from "../shop-removal/external-cleanup.js";
import { pendingRecoveryCandidateService } from "../pending-recovery-candidate.service.js";
import { purgeCustomerRows } from "./database-cleanup.js";
import type { S3Client } from "@aws-sdk/client-s3";

type Storage = {
  client: Pick<S3Client, "send">;
  config: { bucketName: string; publicOrigin: string };
  close(): void;
};

class ReviewRequired extends Error {}

function selectorsFor(row: CustomerErasure) {
  const data = row.selectors;
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new ReviewRequired();
  const string = (key: string) => {
    const value = data[key];
    return typeof value === "string" && value.trim() ? value : null;
  };
  return {
    customerId: string("resolvedCustomerId"),
    platformId: string("platformCustomerId"),
    phone: string("phone"),
    email: string("email"),
    orderIds: Array.isArray(data.orderIds)
      ? data.orderIds.filter((id): id is string => typeof id === "string")
      : [],
  };
}

export class CustomerErasureWorker {
  constructor(
    private readonly db: PrismaClient,
    private readonly queues: ReadonlyMap<string, Queue>,
    private readonly openStorage: () => Promise<Storage>,
    private readonly log: (event: string, code?: string) => void,
  ) {}

  async runOnce(): Promise<void> {
    const rows = await this.db.$queryRaw<{ id: string; shopId: string }[]>`
      SELECT id, "shopId" FROM commerce."CustomerErasure" e
      WHERE (
        (status = 'PENDING' AND "nextAttemptAt" <= CURRENT_TIMESTAMP)
        OR (status = 'RUNNING' AND "leaseExpiresAt" <= CURRENT_TIMESTAMP)
      ) AND NOT EXISTS (
        SELECT 1 FROM commerce."CustomerErasure" r
        WHERE r."shopId" = e."shopId" AND r.status = 'RUNNING' AND r.id <> e.id
      )
      ORDER BY "deadlineAt", id LIMIT 25
    `;
    for (const candidate of rows) {
      const token = randomUUID();
      const row = await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT commerce.lock_customer_erasure_shop(${candidate.shopId})`;
        const [claimed] = await tx.$queryRaw<CustomerErasure[]>`
          UPDATE commerce."CustomerErasure" e
          SET status = 'RUNNING', "leaseToken" = ${token}::uuid,
              "leaseExpiresAt" = CURRENT_TIMESTAMP + INTERVAL '5 minutes',
              "attemptCount" = "attemptCount" + 1
          WHERE id = ${candidate.id} AND (
            (status = 'PENDING' AND "nextAttemptAt" <= CURRENT_TIMESTAMP)
            OR (status = 'RUNNING' AND "leaseExpiresAt" <= CURRENT_TIMESTAMP)
          ) AND NOT EXISTS (
            SELECT 1 FROM commerce."CustomerErasure" r
            WHERE r."shopId" = e."shopId" AND r.status = 'RUNNING' AND r.id <> e.id
          )
          RETURNING e.*
        `;
        return claimed;
      });
      if (!row) continue;

      try {
        await this.purge(row, token);
        this.log("customer_erasure.completed");
      } catch (error) {
        const review = error instanceof ReviewRequired;
        const reason = review
          ? "ERASURE_SCOPE_REVIEW"
          : "ERASURE_CLEANUP_RETRY";
        await this.db.customerErasure.updateMany({
          where: { id: row.id, status: "RUNNING", leaseToken: token },
          data: {
            status: review ? "NEEDS_REVIEW" : "PENDING",
            leaseToken: null,
            leaseExpiresAt: null,
            lastFailureCode: reason,
            nextAttemptAt: new Date(
              Date.now() +
                Math.min(900_000, 15_000 * 2 ** Math.min(row.attemptCount, 6)),
            ),
          },
        });
        this.log("customer_erasure.incomplete", reason);
      }
    }
  }

  private async lockClaim(
    tx: Prisma.TransactionClient,
    row: CustomerErasure,
    token: string,
  ) {
    await tx.$queryRaw`SELECT commerce.lock_customer_erasure_shop(${row.shopId})`;
    const [claimed] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM commerce."CustomerErasure"
      WHERE id = ${row.id} AND status = 'RUNNING' AND "leaseToken" = ${token}::uuid
        AND "leaseExpiresAt" > CURRENT_TIMESTAMP
      FOR UPDATE
    `;
    if (!claimed) throw new Error("CUSTOMER_ERASURE_CLAIM_LOST");
  }

  private async purge(row: CustomerErasure, token: string): Promise<void> {
    const signal = AbortSignal.timeout(240_000);
    const selector = selectorsFor(row);
    const shop = await this.db.shop.findUnique({
      where: { id: row.shopId },
      select: { id: true, domain: true, platform: true },
    });
    if (!shop || shop.platform !== row.source) throw new ReviewRequired();
    if (
      row.source === "WOOCOMMERCE" &&
      !(await this.db.wooCommerceInstallation.findFirst({
        where: { id: row.installationId ?? "", shopId: row.shopId },
        select: { id: true },
      }))
    )
      throw new ReviewRequired();

    const scope = { shopId: row.shopId, domain: shop.domain };
    const recovery = {
      shopId: row.shopId,
      customerId: selector.customerId ?? "",
    };
    const conversation: Prisma.ConversationWhereInput = {
      OR: [
        { shopId: row.shopId, customerId: recovery.customerId },
        { checkoutRecovery: recovery },
      ],
    };
    let storage: Storage | undefined;
    try {
      const done = await this.db.customerErasureStep.findUnique({
        where: { erasureId_name: { erasureId: row.id, name: "database" } },
      });
      let objects: CleanupLocator[] = [];
      if (done?.doneAt) {
        if (!Array.isArray(done.checkpoint)) throw new ReviewRequired();
        objects = done.checkpoint as CleanupLocator[];
      } else {
        if (selector.customerId) {
          const subject = await this.db.customer.findFirst({
            where: { id: selector.customerId, shopId: row.shopId },
            select: { createdAt: true },
          });
          if (subject && subject.createdAt >= row.requestedAt)
            throw new ReviewRequired();
          const found = await this.db.checkoutRecovery.findMany({
            where: recovery,
            select: { checkoutToken: true },
          });
          const checkoutTokens = found.map(
            ({ checkoutToken }) => checkoutToken,
          );
          const jobs = await inventoryShopQueueJobs(
            this.db,
            scope,
            this.queues,
            {
              recovery,
              conversation,
              checkoutTokens,
              customerId: selector.customerId,
            },
          );
          for (const checkoutToken of checkoutTokens)
            if (row.source === "SHOPIFY")
              await pendingRecoveryCandidateService.cancelCandidateByCheckout({
                shopId: row.shopId,
                checkoutToken,
              });
          for (const job of jobs) {
            if (
              job.kind !== "queue-job" ||
              !(await removeOwnedQueueJob(this.queues, job, scope, signal))
            )
              throw new Error("CUSTOMER_ERASURE_QUEUE_RETRY");
          }

          if (
            found.length ||
            (await this.db.conversation.count({ where: conversation }))
          ) {
            storage = await this.openStorage();
            objects = await inventoryPublicMedia(
              this.db,
              scope,
              storage.config,
              { recovery, conversation },
            );
          }
        }

        await this.db.$transaction(
          async (tx) => {
            await this.lockClaim(tx, row, token);
            const customer = selector.customerId
              ? await tx.customer.findFirst({
                  where: { id: selector.customerId, shopId: row.shopId },
                  select: {
                    id: true,
                    createdAt: true,
                    email: true,
                    shopifyCustomerId: true,
                  },
                })
              : null;
            if (customer && customer.createdAt >= row.requestedAt)
              throw new ReviewRequired();

            if (customer) {
              const [result] = await tx.$queryRaw<{ purged: boolean }[]>`
              SELECT commerce.purge_customer_consent(${row.id}, ${token}::uuid) AS purged
            `;
              if (result?.purged !== true)
                throw new Error("CUSTOMER_ERASURE_CONSENT_RETRY");
              await purgeCustomerRows(tx, recovery, conversation);
            }

            if (row.source === "SHOPIFY") {
              const ids = [
                selector.platformId,
                customer?.shopifyCustomerId,
              ].flatMap((value) => {
                if (!value) return [];
                const id = value.replace(/^gid:\/\/shopify\/Customer\//, "");
                return [id, `gid://shopify/Customer/${id}`];
              });
              const emails = [selector.email, customer?.email].filter(
                (value): value is string => Boolean(value),
              );
              await tx.shopifyCustomerDataRequest.deleteMany({
                where: {
                  shopId: row.shopId,
                  OR: [
                    { shopifyCustomerId: { in: ids } },
                    ...emails.map((email) => ({
                      customerEmail: {
                        equals: email,
                        mode: "insensitive" as const,
                      },
                    })),
                    { orderIds: { hasSome: selector.orderIds } },
                  ],
                },
              });
            }
            if (
              selector.customerId &&
              ((await tx.customer.count({
                where: { shopId: row.shopId, id: selector.customerId },
              })) ||
                (await tx.checkoutRecovery.count({ where: recovery })) ||
                (await tx.conversation.count({ where: conversation })))
            )
              throw new Error("CUSTOMER_ERASURE_DATABASE_RETRY");

            await tx.customerErasureStep.create({
              data: {
                erasureId: row.id,
                name: "database",
                doneAt: new Date(),
                checkpoint: objects as Prisma.InputJsonValue,
              },
            });
          },
          { timeout: 30_000 },
        );
      }

      if (objects.length) {
        storage ??= await this.openStorage();
        for (const object of objects) {
          if (
            object.kind !== "r2-object" ||
            object.bucket !== storage.config.bucketName ||
            !publicMediaKeyOwner(object.key, scope)
          )
            throw new ReviewRequired();
          await this.db.$transaction(async (tx) => {
            await this.lockClaim(tx, row, token);
          });
          if (
            !(await hasPublicMediaReference(this.db, object.key)) &&
            !(await removeVerifiedObject(storage.client, object, signal))
          )
            throw new Error("CUSTOMER_ERASURE_MEDIA_RETRY");
        }
      }

      await this.db.$transaction(async (tx) => {
        await this.lockClaim(tx, row, token);
        await tx.customerErasure.delete({ where: { id: row.id } });
      });
    } finally {
      storage?.close();
    }
  }
}
