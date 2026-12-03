import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { sha256 } from "../../src/services/recovery-multipart/frozen.js";
import {
  assertCurrentRoutingPolicy,
  readRoutingPolicy,
  type RoutingAgentPolicy,
} from "../../src/services/recovery-sender-pool/routing-policy.js";

const suite =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" &&
  process.env.TEST_DATABASE_URL &&
  process.env.REDIS_URL
    ? describe
    : describe.skip;

suite("routing transaction lifetime and human dispatcher polling", () => {
  it("keeps the shared Prisma client usable after committed and rolled-back routing revalidations", async () => {
    // Use the actual process singleton, not a separate Prisma client for the
    // poll: the production router and dispatcher run in the same worker.
    expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
    const { default: db } = await import("../../src/lib/db.js");
    const { connectionRedis } = await import("../../src/lib/redis.js");
    const { HumanCommandDispatcherService, createHumanDispatcherDependencies } =
      await import("../../src/services/recovery-conversation/human-command-dispatcher.service.js");
    const provider = {
      sendWhatsAppText: vi.fn(),
      sendWhatsAppTemplate: vi.fn(),
      sendWhatsAppImage: vi.fn(),
    };
    const dispatcher = new HumanCommandDispatcherService({
      ...createHumanDispatcherDependencies(),
      provider,
    });
    try {
      // This suite is run on its own disposable database. No live command can
      // be claimed, and even an unexpected provider path cannot send to Meta.
      expect(await db.merchantConversationSendCommand.count()).toBe(0);
      const admin = await db.platformAdmin.create({
        data: { email: `${randomUUID()}@example.test`, role: "SUPER_ADMIN" },
      });
      const shop = await db.shop.create({
        data: { domain: `${randomUUID()}.routing.test`, status: "ACTIVE" },
      });
      const availability =
        (await db.commerceModelAvailability.findFirst({
          where: { scope: "PLATFORM", shopId: null },
        })) ??
        (await db.commerceModelAvailability.create({
          data: { scope: "PLATFORM", enabled: true },
        }));
      expect(availability.enabled).toBe(true);
      const model = await db.commerceModelCatalogueEntry.create({
        data: {
          availabilityId: availability.id,
          provider: "openai",
          providerModelId: "gpt-4o-mini",
          displayName: "Routing transaction fixture",
          configurationSchemaVersion: 1,
          configuration: { temperature: 0.1 },
          enabled: true,
          createdByAdminId: admin.id,
          updatedByAdminId: admin.id,
        },
      });
      const prompt =
        (await db.commerceAgentPrompt.findFirst({
          where: { scope: "PLATFORM", shopId: null },
        })) ??
        (await db.commerceAgentPrompt.create({ data: { scope: "PLATFORM" } }));
      const latest = await db.commerceAgentPromptRevision.findFirst({
        where: { promptId: prompt.id },
        orderBy: { revisionNumber: "desc" },
        select: { revisionNumber: true },
      });
      const promptText = "Choose an eligible basket or clarify.";
      const revision = await db.commerceAgentPromptRevision.create({
        data: {
          promptId: prompt.id,
          revisionNumber: (latest?.revisionNumber ?? 0) + 1,
          status: "PUBLISHED",
          promptText,
          contentHash: sha256(promptText),
          sourceContext: { schemaVersion: 1, purpose: "RECOVERY_ROUTING" },
          publishedAt: new Date(),
        },
      });
      await db.commerceAgentConfiguration.create({
        data: {
          environment: "TEST",
          scope: "SHOP",
          shopId: shop.id,
          modelId: model.id,
        },
      });
      await dispatcher.poll();
      const variants: Pick<RoutingAgentPolicy, "enabled" | "modelBinding">[] = [
        {
          enabled: true,
          modelBinding: {
            kind: "FIXED_CATALOGUE",
            modelCatalogueEntryId: model.id,
          },
        },
        { enabled: true, modelBinding: { kind: "VERIFIED_SHOP_INHERIT" } },
        { enabled: false, modelBinding: { kind: "VERIFIED_SHOP_INHERIT" } },
      ];
      for (const variant of variants) {
        const value: RoutingAgentPolicy = {
          ...variant,
          schemaVersion: 1,
          promptRevisionId: revision.id,
          wrapperAudience: "ROUTER",
          confidenceThreshold: 80,
          budget: { deadlineMs: 20000, outputTokens: 512, toolCalls: 1 },
          retry: { maxAttempts: 3, backoffMs: 1000 },
          input: {
            maxHistoryMessages: 12,
            maxInputCharacters: 16000,
            maxCandidates: 8,
          },
          decisionTTLms: 300000,
          retentionMs: 1800000,
        };
        await db.platformConfiguration.upsert({
          where: {
            environment_key: {
              environment: "test",
              key: "recovery.routingAgent",
            },
          },
          create: { environment: "test", key: "recovery.routingAgent", value },
          update: { value, version: { increment: 1 } },
        });
        const snapshot = await readRoutingPolicy(db, {
          environment: "test",
          verifiedShopId: shop.id,
        });
        expect(snapshot).not.toBeNull();
        expect(snapshot!.model?.resolved.catalogueEntryId ?? null).toBe(
          variant.enabled ? model.id : null,
        );
        // Run the real revalidation inside Prisma's interactive transaction.
        // Exercise both commit and rollback; the same root client must remain
        // usable for the next read and the production SQL poll operations.
        for (const rollback of [false, true, false]) {
          const deliberateRollback = new Error("fixture rollback");
          const transaction = db.$transaction(async (tx) => {
            await assertCurrentRoutingPolicy(tx, snapshot!);
            expect(await tx.$queryRawUnsafe("SELECT 1 AS ok")).toEqual([
              { ok: 1 },
            ]);
            if (rollback) throw deliberateRollback;
          });
          if (rollback) {
            await expect(transaction).rejects.toBe(deliberateRollback);
          } else {
            await transaction;
          }
          expect(await db.$queryRawUnsafe("SELECT 1 AS ok")).toEqual([
            { ok: 1 },
          ]);
          await dispatcher.poll();
          await dispatcher.poll();
          expect(await db.merchantConversationSendCommand.count()).toBe(0);
        }
      }
      expect(provider.sendWhatsAppText).not.toHaveBeenCalled();
      expect(provider.sendWhatsAppTemplate).not.toHaveBeenCalled();
      expect(provider.sendWhatsAppImage).not.toHaveBeenCalled();
    } finally {
      await dispatcher.close();
      connectionRedis.disconnect();
      await db.$disconnect();
    }
  }, 60000);
});
