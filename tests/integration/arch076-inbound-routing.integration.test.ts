import { processRoutedInboundMessage } from "../../src/services/whatsapp-inbound-processing.service.js";
import { ConversationTurnProcessor } from "../../src/services/conversation-turn-processor.service.js";
import { ModerationTurnGate } from "../../src/services/conversation-moderation/moderation-turn-gate.js";
import { conversationService } from "../../src/services/conversation.service.js";
import { PrismaConversationWrapperReadRepository } from "../../src/services/conversation-wrappers/repository.js";
import { canonicalJson } from "@modainteract/moda-interact-shared/commerce";
import { sha256 } from "../../src/services/recovery-multipart/frozen.js";
import { WhatsAppProviderStatusService } from "../../src/services/whatsapp-provider-status.service.js";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { RecoveryRoutingService } from "../../src/services/recovery-routing.service.js";
import { WhatsAppContactOptOutService } from "../../src/services/whatsapp-contact-opt-out.service.js";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { RecoverySenderPoolService } from "../../src/services/recovery-sender-pool/sender-pool.service.js";
import {
  checkDispatchSender,
  readRecoveryDispatchSender,
} from "../../src/services/recovery-sender-pool/dispatch-sender.js";
import {
  checkDispatchWindow,
  lockEligibleRecoveryContext,
} from "../../src/services/recovery-conversation/outbound-send-fence/eligibility.js";
import {
  resolveSenderInbound,
  quotedOwner,
  canProcessConversation,
  type InboundOwnerEvidence,
} from "../../src/services/recovery-sender-pool/inbound-authority.js";
import { persistVerifiedInbound } from "../../src/services/recovery-sender-pool/inbound-writer.js";
import { CrossStoreRouting } from "../../src/services/recovery-sender-pool/cross-store-routing.js";
import type { RoutingPolicySnapshot } from "../../src/services/recovery-sender-pool/routing-policy.js";
import {
  persistRoutingHandoff,
  type RoutingPersistencePolicy,
} from "../../src/services/recovery-sender-pool/routing-handoff.js";
import type { WhatsAppInboundEvent } from "../../src/integration/whatsapp/types.js";
const suite =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1" &&
  process.env.TEST_DATABASE_URL
    ? describe
    : describe.skip;
suite("ARCH076 exact incoming sender generations", () => {
  const db = new PrismaClient({
    datasourceUrl: process.env.TEST_DATABASE_URL!,
  });
  let senderConfiguration: { id: string; version: number };
  let policy: RoutingPersistencePolicy;
  const account = "91001",
    phone = "81001",
    past = new Date(Date.now() - 1000);
  const event = (
    recipient: string,
    quote: string | null = null,
    id = randomUUID(),
  ): WhatsAppInboundEvent => ({
    schemaVersion: 1,
    provider: "whatsapp",
    providerAccountId: account,
    providerPhoneNumberId: phone,
    providerMessageId: id,
    customerPhone: recipient,
    contextMessageId: quote,
    occurredAt: new Date().toISOString(),
    content: { type: "text", text: "Can it arrive Friday?" },
  });
  beforeAll(async () => {
    senderConfiguration = await db.platformConfiguration.upsert({
      where: {
        environment_key: { environment: "test", key: "messaging.sender" },
      },
      create: {
        environment: "test",
        key: "messaging.sender",
        value: { fixture: true },
      },
      update: {},
      select: { id: true, version: true },
    });
    const p = await db.platformConfiguration.upsert({
      where: {
        environment_key: { environment: "test", key: "recovery.routingAgent" },
      },
      create: {
        environment: "test",
        key: "recovery.routingAgent",
        value: { fixture: true },
      },
      update: {},
    });
    policy = {
      rowId: p.id,
      version: p.version,
      environment: "test",
      decisionTTLms: 60000,
      retentionMs: 120000,
      configurationSnapshot: {
        schemaVersion: 1,
        policyRowId: p.id,
        policyVersion: p.version,
      },
    };
    await db.backgroundRuntimeConfig.upsert({
      where: { id: "default" },
      create: { id: "default", checkoutRecoveryLifetimeDays: 30 },
      update: { checkoutRecoveryLifetimeDays: 30 },
    });
    await db.whatsAppPoolSender.create({
      data: {
        providerAccountId: account,
        providerPhoneNumberId: phone,
        verifiedAt: past,
        allocationEnabled: true,
      },
    });
  });
  afterAll(() => db.$disconnect());
  async function fixture(
    recipient: string,
    shopId?: string,
    platform: "SHOPIFY" | "WOOCOMMERCE" = "SHOPIFY",
    lineage?: { checkoutToken: string; generation: number },
  ) {
    const shop = shopId
      ? await db.shop.findUniqueOrThrow({ where: { id: shopId } })
      : await db.shop.create({
          data: { domain: `${randomUUID()}.test`, platform },
        });
    const r = await db.checkoutRecovery.create({
      data: {
        shopId: shop.id,
        checkoutToken: lineage?.checkoutToken ?? randomUUID(),
        generation: lineage?.generation ?? 1,
        status: "MESSAGE_SENT",
        lastExternalActivityAt: past,
      },
    });
    const c = await db.conversation.create({
      data: { shopId: shop.id, checkoutRecoveryId: r.id, type: "RECOVERY" },
    });
    const pool = new RecoverySenderPoolService(
      db,
      () => new Date(),
      async () => ({
        rowId: senderConfiguration.id,
        version: senderConfiguration.version,
        environment: "test",
        accountId: account,
      }),
    );
    const allocated = await pool.allocate({
      conversationId: c.id,
      canonicalRecipient: recipient,
    });
    if (allocated.kind !== "assigned") throw Error("allocation");
    const m = await db.conversationMessage.create({
      data: {
        conversationId: c.id,
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "DELIVERED",
        deliveredAt: past,
        content: "reminder",
        providerMessageId: randomUUID(),
        sentAt: past,
        providerDispatchKey: randomUUID(),
        providerDispatchAdmittedAt: past,
        providerDispatchControlRevision: 0,
        dispatchProviderAccountId: account,
        dispatchProviderPhoneNumberId: phone,
      },
    });
    const a = await db.recoveryOutreachAttempt.create({
      data: {
        checkoutRecoveryId: r.id,
        sequence: 1,
        recipient,
        trigger: "INITIAL",
        configuredOfferMode: "NONE",
        status: "WAITING_FOR_RESPONSE",
        sentAt: past,
        outboundMessageId: m.id,
      },
    });
    return { shop, r, c, m, a, sender: allocated.sender, pool };
  }
  async function owner(e: WhatsAppInboundEvent) {
    const r = await resolveSenderInbound(db, e);
    expect(r.kind).toBe("owned");
    if (r.kind !== "owned") throw Error("owner");
    return r;
  }
  it("routes a clear question or offers numbered choices across live and released baskets", async () => {
    const recipient = "447700909070";
    const woo = await fixture(recipient, undefined, "WOOCOMMERCE");
    await db.checkoutRecovery.update({
      where: { id: woo.r.id },
      data: { status: "CANCELLED", messageSentAt: past },
    });
    await db.checkoutRecoveryStatusHistory.create({
      data: {
        checkoutRecoveryId: woo.r.id,
        fromStatus: "MESSAGE_SENT",
        toStatus: "CANCELLED",
        reason: "CHECKOUT_RESUMED",
        source: "woocommerce.checkout",
      },
    });
    await woo.pool.release(woo.c.id);
    const question = event(recipient);
    const initialOwner = await owner(question);
    const shopify = await fixture(recipient);
    const router = new RecoveryRoutingService(db, {
      isShopExecutionActive: async () => true,
    });
    expect(await router.resolveInboundMessage(question)).toEqual({
      kind: "guidance",
      reason: "AMBIGUOUS_REMINDER",
    });
    await expect(
      persistVerifiedInbound(db, question, initialOwner.evidence, "active"),
    ).rejects.toThrow("INBOUND_REMINDER_REFERENCE_REQUIRED");
    expect(
      await db.conversationMessage.findUnique({
        where: { providerMessageId: question.providerMessageId },
      }),
    ).toBeNull();

    expect(await owner(event(recipient, woo.m.providerMessageId))).toMatchObject({
      evidence: { conversationId: woo.c.id },
    });
    expect(await owner(event(recipient, shopify.m.providerMessageId))).toMatchObject({
      evidence: { conversationId: shopify.c.id },
    });

    await db.checkoutRecovery.update({
      where: { id: woo.r.id },
      data: { lineItems: [{ title: "Beanie", quantity: 1 }] },
    });
    await db.checkoutRecovery.update({
      where: { id: shopify.r.id },
      data: { lineItems: [{ title: "Ski Wax", quantity: 1 }] },
    });
    const classify = vi.fn();
    classify.mockResolvedValueOnce({
      kind: "decision",
      decision: {
        role: "NEW_QUESTION",
        selectedConversationId: woo.c.id,
        selectedRouteId: woo.sender.routeId,
      },
    }).mockResolvedValueOnce({ kind: "decision", decision: { role: "CLARIFY" } });
    const send = vi.fn(async () => ({ kind: "sent" as const, providerMessageId: randomUUID() }));
    const enqueue = vi.fn(async () => {});
    const crossStore = new CrossStoreRouting(db, {
      classify,
      send,
      activeShop: async () => true,
      moderate: async () => true,
      recordReachability: async () => undefined,
      policy: async () => ({
        decisionTTLms: 60_000,
        environment: "test",
        verifiedShopId: null,
        policy: {
          enabled: true,
          modelBinding: { kind: "FIXED_CATALOGUE" },
          input: { maxCandidates: 8, maxHistoryMessages: 8 },
        },
      }) as RoutingPolicySnapshot,
    });
    const beanieQuestion = {
      ...event(recipient),
      content: { type: "text" as const, text: "How many beanies are left?" },
    };
    expect(await crossStore.handleQuestion(beanieQuestion, enqueue)).toBe(true);
    expect(classify.mock.calls[0]?.[0].candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ conversationId: woo.c.id, facts: expect.objectContaining({
        lineItems: [{ title: "Beanie", quantity: 1 }],
      }) }),
      expect.objectContaining({ conversationId: shopify.c.id }),
    ]));
    expect(send).not.toHaveBeenCalled();
    expect(await db.conversationMessage.findUnique({
      where: { providerMessageId: beanieQuestion.providerMessageId },
    })).toMatchObject({ conversationId: woo.c.id });

    const unclear = event(recipient);
    expect(await crossStore.handleQuestion(unclear, enqueue)).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    const domains = [woo.shop.domain, shopify.shop.domain].sort((a, b) => a.localeCompare(b));
    const number = String(domains.indexOf(shopify.shop.domain) + 1);
    expect(await crossStore.handleSelection({
      ...event(recipient),
      content: { type: "text", text: number },
    }, enqueue)).toBe(true);
    expect(await db.conversationMessage.findUnique({
      where: { providerMessageId: unclear.providerMessageId },
    })).toMatchObject({ conversationId: shopify.c.id });
  });
  it.each([
    { platform: "WOOCOMMERCE", recipient: "447700909068", source: "woocommerce.checkout" },
    { platform: "SHOPIFY", recipient: "447700909069", source: "shopify.checkout" },
  ] as const)("answers $platform checkout replies until the next reminder is sent", async ({ platform, recipient, source }) => {
    const f = await fixture(recipient, undefined, platform);
    const checkoutUrl = platform === "SHOPIFY"
      ? `https://${f.shop.domain}/checkouts/demo/recover?key=fixture`
      : `https://${f.shop.domain}/?moda_interact_resume=1&r=${f.r.id}&t=fixture`;
    const wrapper = new PrismaConversationWrapperReadRepository(db);
    await db.checkoutRecovery.update({
      where: { id: f.r.id },
      data: { status: "CANCELLED", messageSentAt: past, checkoutUrl },
    });
    await db.checkoutRecoveryStatusHistory.create({
      data: {
        checkoutRecoveryId: f.r.id,
        fromStatus: "MESSAGE_SENT",
        toStatus: "CANCELLED",
        reason: "CHECKOUT_RESUMED",
        source,
      },
    });
    await f.pool.release(f.c.id);
    const newer = await db.checkoutRecovery.create({
      data: {
        shopId: f.shop.id,
        checkoutToken: f.r.checkoutToken,
        generation: f.r.generation + 1,
        status: "DETECTED",
        lastExternalActivityAt: past,
      },
    });

    expect(await owner(event(recipient))).toMatchObject({
      mode: "active",
      evidence: { conversationId: f.c.id },
    });
    await db.checkoutRecovery.update({
      where: { id: newer.id },
      data: { status: "CANCELLED" },
    });
    const cancellation = await db.checkoutRecoveryStatusHistory.create({
      data: {
        checkoutRecoveryId: newer.id,
        fromStatus: "DETECTED",
        toStatus: "CANCELLED",
        reason: "CHECKOUT_RESUMED",
        source,
      },
    });

    const question = {
      ...event(recipient),
      content: { type: "text" as const, text: "What does the Album cost?" },
    };
    const routed = await owner(question);
    expect(routed).toMatchObject({
      mode: "active",
      evidence: { conversationId: f.c.id, routeId: f.sender.routeId },
    });
    expect(await owner(event(recipient, f.m.providerMessageId))).toMatchObject({
      mode: "active",
      evidence: { conversationId: f.c.id },
    });
    expect(await wrapper.loadContext(f.c.id, true)).toMatchObject({
      checkoutAvailable: true,
      variables: { "checkout.url": checkoutUrl },
    });
    expect(await wrapper.loadContext(f.c.id)).toMatchObject({
      checkoutAvailable: false,
    });
    expect(await readRecoveryDispatchSender(f.c.id, recipient, f.r.id)).toEqual({
      providerAccountId: account,
      providerPhoneNumberId: phone,
    });
    const enqueue = vi.fn(async () => {});
    const pipeline = {
      router: new RecoveryRoutingService(db, {
        isShopExecutionActive: async () => true,
      }),
      stop: { handleInbound: async () => false },
      abuse: { admitRaw: async () => ({ kind: "allowed" as const }) },
      reachability: { fromRoutedInbound: async () => {} },
    };
    const log = createLogger({
      serviceName: "fixture",
      environment: "test",
      sink: () => {},
    });
    await processRoutedInboundMessage(question, {}, log, enqueue, pipeline);
    const saved = await db.conversationMessage.findUniqueOrThrow({
      where: { providerMessageId: question.providerMessageId },
    });
    expect(saved).toMatchObject({
      conversationId: f.c.id,
      content: question.content.text,
      inReplyToProviderId: null,
      processableAt: expect.any(Date),
    });
    const { inboundVersion } = await conversationService.getTurnState(f.c.id);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(f.c.id, inboundVersion);
    expect(await canProcessConversation(db, f.c.id)).toBe(true);
    expect(
      await db.checkoutRecovery.findUniqueOrThrow({ where: { id: f.r.id } }),
    ).toMatchObject({ status: "CANCELLED", lastExternalActivityAt: past });

    const now = () => new Date();
    const reply = {
      senderType: "AGENT",
      deliveryKind: "TEXT",
      conversationId: f.c.id,
      shopId: f.shop.id,
      recoveryId: f.r.id,
      recipient,
      expectedControlRevision: 0,
      expectedInboundVersion: inboundVersion,
      turnLease: {
        conversationId: f.c.id,
        inboundVersion,
        claimedAt: now(),
      },
      now: now(),
    } as const;
    const { turnLease: _turnLease, ...replyIdentity } = reply;
    const multipartContinuation = {
      ...replyIdentity,
      multipartPartId: "prepared-reply-part",
      expectedSender: {
        providerAccountId: account,
        providerPhoneNumberId: phone,
      },
      expectedContent: "The Album costs £15.",
    };
    await db.$transaction(async (tx) => {
      const eligible = await lockEligibleRecoveryContext(tx, reply, now);
      expect(eligible).toMatchObject({ kind: "ready", resumedCheckoutReply: true });
      if (eligible.kind !== "ready") throw Error("reply eligibility");
      expect(await checkDispatchWindow(tx, reply, eligible.context, null, now))
        .toMatchObject({ kind: "ready" });
      expect(
        await lockEligibleRecoveryContext(tx, multipartContinuation, now),
      ).toMatchObject({ kind: "ready", resumedCheckoutReply: true });
      expect(await lockEligibleRecoveryContext(tx, replyIdentity, now))
        .toMatchObject({ kind: "suppressed", reason: "terminal-recovery" });
      const senderInput = {
        snapshot: {
          rowId: senderConfiguration.id,
          version: senderConfiguration.version,
          environment: "test",
          providerAccountId: account,
          providerPhoneNumberId: phone,
        },
        conversationId: f.c.id,
        recipient,
        recovery: true,
      };
      expect(await checkDispatchSender(tx, senderInput)).toBeNull();
      expect(
        await checkDispatchSender(tx, {
          ...senderInput,
          allowReleasedReply: true,
        }),
      ).toEqual({ providerAccountId: account, providerPhoneNumberId: phone });
      expect(
        await lockEligibleRecoveryContext(
          tx,
          { ...reply, senderType: "AUTOMATION", deliveryKind: "TEMPLATE" },
          now,
        ),
      ).toMatchObject({ kind: "suppressed", reason: "terminal-recovery" });
    });

    const answer = "The Album costs £15.";
    const reserved = {
      kind: "admitted" as const,
      shopId: f.shop.id,
      conversationId: f.c.id,
      messageId: randomUUID(),
      terminal: false,
      executionScope: "recovery" as const,
    };
    const sendToWhatsApp = vi.fn(
      async (_recipient: string, _text: string) => reserved,
    );
    const turn = new ConversationTurnProcessor({
      queue: { add: async () => {} },
      currentRouteActive: (id) => canProcessConversation(db, id),
      conversation: conversationService,
      admission: {
        reserve: async () => reserved,
        sendPreparedText: async ({ to, text, turnLease }) => {
          if (!turnLease) throw new Error("Reply was prepared without a turn lease");
          const result = await db.$transaction((tx) =>
            lockEligibleRecoveryContext(tx, { ...reply, turnLease }, now),
          );
          expect(result).toMatchObject({
            kind: "ready",
            resumedCheckoutReply: true,
          });
          return sendToWhatsApp(to, text);
        },
        failPrepared: async () => {
          throw new Error("Reply delivery failed");
        },
      },
      abuseAdmission: { admitSettledTurn: async () => ({ kind: "allowed" }) },
      loadTurn: async () => ({
        shopId: f.shop.id,
        to: recipient,
        customerPhone: recipient,
        conversationType: "RECOVERY",
        checkoutRecoveryId: f.r.id,
        hasReplyContext: true,
        context: {},
        languageMessage: saved.content,
      }),
      runAgent: async () => ({
        replyText: answer,
        detectedLanguageTag: null,
        detectedLanguageConfidence: null,
      }),
      getResult: (result) => result,
      aiWrapper: {
        renderConversationResponse: async ({ responseBody }) => ({
          kind: "no-wrapper",
          body: responseBody,
          reason: "NOT_CONFIGURED",
        }),
      },
      runtimeConfig: {
        current: () => ({
          conversationQuietWindowMs: 0,
          conversationMaxSettleWindowMs: 0,
        }),
      } as never,
      logger: log,
    });
    await turn.process({ conversationId: f.c.id, observedVersion: inboundVersion });
    expect(sendToWhatsApp).toHaveBeenCalledExactlyOnceWith(recipient, answer);

    await db.checkoutRecoveryStatusHistory.update({
      where: { id: cancellation.id },
      data: { reason: "MERCHANT_CANCELLED" },
    });
    expect(await resolveSenderInbound(db, event(recipient))).toEqual({
      kind: "invalid",
    });
    await db.checkoutRecoveryStatusHistory.update({
      where: { id: cancellation.id },
      data: { reason: "CHECKOUT_RESUMED" },
    });

    const successor = await fixture(recipient, f.shop.id, platform, {
      checkoutToken: f.r.checkoutToken,
      generation: newer.generation + 1,
    });
    await db.checkoutRecovery.update({
      where: { id: successor.r.id },
      data: { messageSentAt: past },
    });
    const blocked = await db.$transaction((tx) =>
      lockEligibleRecoveryContext(tx, multipartContinuation, now),
    );
    expect(blocked).toMatchObject({
      kind: "suppressed",
      reason: "terminal-recovery",
    });
    expect(await owner(event(recipient))).toMatchObject({
      mode: "active",
      evidence: { conversationId: successor.c.id },
    });
    expect(await owner(event(recipient, f.m.providerMessageId))).toMatchObject({
      mode: "historical",
    });
    expect(await canProcessConversation(db, f.c.id)).toBe(false);
    expect(await wrapper.loadContext(f.c.id, true)).toMatchObject({
      checkoutAvailable: false,
    });
    await expect(readRecoveryDispatchSender(f.c.id, recipient, f.r.id))
      .rejects.toThrow("RECOVERY_DISPATCH_ASSIGNMENT_UNAVAILABLE");
    enqueue.mockClear();
    await processRoutedInboundMessage(
      event(recipient, f.m.providerMessageId),
      {},
      log,
      enqueue,
      pipeline,
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(sendToWhatsApp).toHaveBeenCalledTimes(1);
  });
  it("drained sender remains exact owner, unrelated WABA/recipient/phone refuse", async () => {
    const f = await fixture("447700900001");
    await db.whatsAppPoolSender.update({
      where: { providerPhoneNumberId: phone },
      data: { allocationEnabled: false },
    });
    expect(
      (await owner(event(f.sender.canonicalRecipient))).evidence.conversationId,
    ).toBe(f.c.id);
    expect(
      (
        await resolveSenderInbound(db, {
          ...event(f.sender.canonicalRecipient),
          providerAccountId: "999",
        })
      ).kind,
    ).toBe("invalid");
    expect(
      (
        await resolveSenderInbound(
          db,
          event("447700900999", f.m.providerMessageId),
        )
      ).kind,
    ).toBe("invalid");
    await db.whatsAppPoolSender.update({
      where: { providerPhoneNumberId: phone },
      data: { allocationEnabled: true },
    });
  });
  it("two shops or multiple same-shop baskets hand off before any transcript effect", async () => {
    const f = await fixture("447700900002");
    await fixture(f.sender.canonicalRecipient);
    const handoff = await resolveSenderInbound(
      db,
      event(f.sender.canonicalRecipient),
    );
    expect(handoff).toEqual({ kind: "ambiguous" });
    const g = await fixture("447700900003");
    await fixture(g.sender.canonicalRecipient, g.shop.id);
    expect(
      await resolveSenderInbound(db, event(g.sender.canonicalRecipient)),
    ).toMatchObject({ kind: "routing", scope: { routeId: g.sender.routeId } });
  });
  it("routes quotes to separate baskets when two Shopify customers share a number", async () => {
    const first = await fixture("447700900004");
    const recipient = first.sender.canonicalRecipient;
    const second = await fixture(recipient, first.shop.id);
    for (const [index, basket] of [first, second].entries()) {
      const customer = await db.customer.create({
        data: {
          shopId: basket.shop.id,
          shopifyCustomerId: String(125678912345 + index),
          phones: {
            create: {
              phone: `+${recipient}`,
              whatsappCanonicalPhone: recipient,
            },
          },
        },
      });
      await db.checkoutRecovery.update({
        where: { id: basket.r.id },
        data: { customerId: customer.id },
      });
      expect(
        (await owner(event(recipient, basket.m.providerMessageId))).evidence
          .conversationId,
      ).toBe(basket.c.id);
    }
    expect(await resolveSenderInbound(db, event(recipient))).toMatchObject({
      kind: "routing",
      scope: { routeId: first.sender.routeId },
    });
  });
  it("definitive failed initial is not contacted ownership", async () => {
    const f = await fixture("447700900005");
    await db.conversationMessage.update({
      where: { id: f.m.id },
      data: {
        status: "FAILED",
        failedAt: new Date(),
        providerFailureCode: "131049",
      },
    });
    expect(
      await resolveSenderInbound(db, event(f.sender.canonicalRecipient)),
    ).toMatchObject({ kind: "routing" });
    expect(
      (
        await resolveSenderInbound(
          db,
          event(f.sender.canonicalRecipient, f.m.providerMessageId),
        )
      ).kind,
    ).toBe("invalid");
    expect(await canProcessConversation(db, f.c.id)).toBe(false);
  });
  it.each([
    ["SHOPIFY", "447700900006"],
    ["WOOCOMMERCE", "447700900056"],
  ] as const)("%s text persistence is atomic, stamps readiness and replays one version", async (platform, recipient) => {
    const f = await fixture(recipient, undefined, platform),
      e = {
        ...event(f.sender.canonicalRecipient),
        occurredAt: new Date(past.getTime() + 1).toISOString(),
      },
      r = await owner(e);
    const saved = await persistVerifiedInbound(db, e, r.evidence, "active");
    const state = await db.conversation.findUniqueOrThrow({
      where: { id: f.c.id },
    });
    expect(saved.message.createdAt).toEqual(new Date(e.occurredAt));
    expect(saved.message.processableAt).toEqual(state.pendingTurnStartedAt);
    expect(saved.message.processableAt).toEqual(state.lastInboundAt);
    expect(saved.message.processableAt!.getTime()).toBeGreaterThan(
      saved.message.createdAt.getTime(),
    );
    const assessText = vi.fn(async () => ({ kind: "allow" as const }));
    const gate = new ModerationTurnGate({ assessText } as never);
    expect(
      await gate.moderatePending(f.c.id, state.pendingTurnStartedAt!),
    ).toBe("allowed");
    expect(assessText).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: { kind: "CUSTOMER_MESSAGE", messageId: saved.message.id },
        effectiveText: "Can it arrive Friday?",
      }),
    );
    const duplicate = await persistVerifiedInbound(
      db,
      { ...e, contextMessageId: randomUUID() },
      r.evidence,
      "active",
    );
    expect(duplicate.duplicate).toBe(true);
    expect(duplicate.version).toBe(saved.version);
    expect(duplicate.message.processableAt).toEqual(saved.message.processableAt);
    expect(saved.message).toMatchObject({
      dispatchProviderAccountId: account,
      dispatchProviderPhoneNumberId: phone,
    });
    expect(
      (await owner({ ...e, contextMessageId: randomUUID() })).evidence
        .conversationId,
    ).toBe(f.c.id);
  });
  it("released/expired generations stay historical and cannot acquire a newer route", async () => {
    const f = await fixture("447700900007");
    await db.checkoutRecovery.update({
      where: { id: f.r.id },
      data: { status: "EXPIRED", expiredAt: new Date() },
    });
    await f.pool.release(f.c.id);
    const g = await fixture(f.sender.canonicalRecipient, f.shop.id);
    expect(g.sender.routeId).not.toBe(f.sender.routeId);
    const old = await owner(
      event(f.sender.canonicalRecipient, f.m.providerMessageId),
    );
    expect(old.mode).toBe("historical");
    expect(old.evidence.routeId).toBe(f.sender.routeId);
    await expect(
      persistVerifiedInbound(
        db,
        event(f.sender.canonicalRecipient),
        old.evidence,
        "active",
      ),
    ).rejects.toThrow("INBOUND_SENDER_OWNER_CHANGED");
  });
  it("unknown originals persist outside transcript, replay pins generation and payload", async () => {
    const f = await fixture("447700900008");
    await fixture(f.sender.canonicalRecipient);
    const e = event(f.sender.canonicalRecipient),
      r = await resolveSenderInbound(db, e);
    if (r.kind !== "routing") throw Error("handoff");
    const saved = await persistRoutingHandoff(db, e, r.scope, policy);
    expect(saved.kind).toBe("persisted");
    expect(
      await db.conversationMessage.count({
        where: { providerMessageId: e.providerMessageId },
      }),
    ).toBe(0);
    await persistRoutingHandoff(
      db,
      { ...e, content: { type: "text", text: "changed" } },
      r.scope,
      policy,
    );
    expect(
      (
        await db.recoveryBasketRoutingTurn.findUniqueOrThrow({
          where: { inboundProviderMessageId: e.providerMessageId },
        })
      ).inputJson,
    ).toEqual(e);
  });
  it("shared provider-ID lock serializes routing versus merchant text writers", async () => {
    const f = await fixture("447700900009"),
      e = event(f.sender.canonicalRecipient),
      r = await owner(e);
    const scope = { ...r.evidence, threadId: r.evidence.threadId! };
    const results = await Promise.allSettled([
      persistRoutingHandoff(db, e, scope, policy),
      persistVerifiedInbound(db, e, r.evidence, "active"),
    ]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((x) => x.status === "rejected");
    expect(rejected?.status).toBe("rejected");
    if (rejected?.status === "rejected")
      expect(String(rejected.reason)).toMatch(
        /INBOUND_ROUTING_TURN_OWNS_PROVIDER_ID|MERCHANT_TRANSCRIPT_OWNS_PROVIDER_ID/,
      );
    expect(
      (await db.recoveryBasketRoutingTurn.count({
        where: { inboundProviderMessageId: e.providerMessageId },
      })) +
        (await db.conversationMessage.count({
          where: { providerMessageId: e.providerMessageId },
        })),
    ).toBe(1);
  });
  it("final persistence rechecks expiry and does not revive lifetime/activity", async () => {
    const f = await fixture("447700900010"),
      e = event(f.sender.canonicalRecipient),
      r = await owner(e);
    const expired = new Date(Date.now() - 31 * 86400000);
    await db.checkoutRecovery.update({
      where: { id: f.r.id },
      data: { lastExternalActivityAt: expired },
    });
    await expect(
      persistVerifiedInbound(db, e, r.evidence, "active"),
    ).rejects.toThrow();
    expect(
      (await db.checkoutRecovery.findUniqueOrThrow({ where: { id: f.r.id } }))
        .lastExternalActivityAt,
    ).toEqual(expired);
    expect(
      await db.conversationMessage.count({
        where: { providerMessageId: e.providerMessageId },
      }),
    ).toBe(0);
  });
  it("audio reservation uses the same ownership/id boundary without creating a turn", async () => {
    const f = await fixture("447700900011"),
      e = event(f.sender.canonicalRecipient),
      r = await owner(e);
    const audio = {
      ...e,
      content: {
        type: "audio" as const,
        mediaId: "fixture-media",
        mimeType: "audio/ogg",
        sha256: null,
      },
    };
    const saved = await persistVerifiedInbound(db, audio, r.evidence, "active");
    expect(saved.message.contentType).toBe("AUDIO");
    expect(saved.message.transcriptionStatus).toBe("PENDING");
    expect(saved.message.processableAt).toBeNull();
    expect(saved.version).toBe(0);
    await expect(
      persistRoutingHandoff(
        db,
        audio,
        { ...r.evidence, threadId: r.evidence.threadId! },
        policy,
      ),
    ).rejects.toThrow("MERCHANT_TRANSCRIPT_OWNS_PROVIDER_ID");
  });
  it("absent/stale policy holds instead of guessing router business defaults", async () => {
    const f = await fixture("447700900012"),
      e = event(f.sender.canonicalRecipient),
      r = await owner(e),
      scope = { ...r.evidence, threadId: r.evidence.threadId! };
    expect((await persistRoutingHandoff(db, e, scope, null)).kind).toBe("held");
    await expect(
      persistRoutingHandoff(db, e, scope, { ...policy, version: 999 }),
    ).rejects.toThrow("ROUTING_POLICY_CHANGED");
  });
  it("recipient/account forged replay cannot claim another transcript or pending turn", async () => {
    const f = await fixture("447700900013"),
      e = event(f.sender.canonicalRecipient),
      r = await owner(e);
    await persistVerifiedInbound(db, e, r.evidence, "active");
    expect(
      (await resolveSenderInbound(db, { ...e, customerPhone: "447700900999" }))
        .kind,
    ).toBe("invalid");
    expect(
      await quotedOwner(db, f.m.providerMessageId, {
        ...e,
        providerAccountId: "999",
      }),
    ).toBeNull();
    const foreign: InboundOwnerEvidence = {
      ...r.evidence,
      canonicalRecipient: "447700900999",
    };
    await expect(
      persistVerifiedInbound(db, e, foreign, "active"),
    ).rejects.toThrow();
  });
  it("HTTP acceptance alone is not contacted and exact router ignores foreign sender", async () => {
    const f = await fixture("447700900014");
    await db.conversationMessage.update({
      where: { id: f.m.id },
      data: { status: "SENT", deliveredAt: null },
    });
    const service = new RecoveryRoutingService(
      db,
      { isShopExecutionActive: async () => true },
      {
        resolveSender: async () => {
          throw Error("singleton forbidden");
        },
      },
    );
    expect(
      (await service.resolveInboundMessage(event(f.sender.canonicalRecipient)))
        .kind,
    ).toBe("routing");
    expect(
      (
        await service.resolveInboundMessage({
          ...event(f.sender.canonicalRecipient),
          providerAccountId: "999",
        })
      ).kind,
    ).toBe("ignored");
    expect(
      await quotedOwner(
        db,
        f.m.providerMessageId!,
        event(f.sender.canonicalRecipient),
      ),
    ).toBe(f.c.id);
    const quoted = await service.resolveInboundMessage(
      event(f.sender.canonicalRecipient, f.m.providerMessageId),
    );
    expect(quoted).toMatchObject({
      kind: "resolved",
      mode: "active",
      conversationId: f.c.id,
    });
    if (quoted.kind !== "resolved" || !quoted.senderEvidence)
      throw Error("quote");
    await persistVerifiedInbound(
      db,
      event(f.sender.canonicalRecipient, f.m.providerMessageId),
      quoted.senderEvidence,
      "active",
    );
    expect(
      (await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } }))
        .inboundVersion,
    ).toBe(1);
  });
  it("actual router sends confirmed prompt references and single remaining candidate selections to handoff", async () => {
    const f = await fixture("447700900015"),
      q = event(f.sender.canonicalRecipient),
      at = new Date();
    const saved = await persistRoutingHandoff(
      db,
      q,
      { ...f.sender, routeId: null },
      policy,
    );
    if (saved.kind !== "persisted") throw Error("prompt original");
    const promptId = randomUUID();
    await db.recoveryBasketRoutingTurn.update({
      where: { inboundProviderMessageId: q.providerMessageId },
      data: {
        state: "PROMPT_ADMITTED",
        promptText: "Which basket?",
        promptAdmittedAt: at,
        promptSentAt: at,
        promptProviderMessageId: promptId,
      },
    });
    const service = new RecoveryRoutingService(
      db,
      { isShopExecutionActive: async () => true },
      {
        resolveSender: async () => {
          throw Error("singleton forbidden");
        },
      },
    );
    expect(
      await service.resolveInboundMessage({
        ...event(f.sender.canonicalRecipient, promptId),
        content: { type: "text", text: "2" },
      }),
    ).toMatchObject({
      kind: "routing",
      scope: { threadId: f.sender.threadId, routeId: null },
    });
    expect(
      await service.resolveInboundMessage({
        ...event(f.sender.canonicalRecipient),
        content: { type: "text", text: "2" },
      }),
    ).toMatchObject({ kind: "routing" });
    expect(
      (await service.resolveInboundMessage(event("447700900999", promptId)))
        .kind,
    ).toBe("ignored");
  });
  it("actual pooled STOP scopes exact confirmed quote and rejects foreign receiving account", async () => {
    const f = await fixture("14155550101"),
      g = await fixture(f.sender.canonicalRecipient);
    const customer = await db.customer.create({
        data: { shopId: f.shop.id, phone: "+" + f.sender.canonicalRecipient },
      }),
      other = await db.customer.create({
        data: { shopId: g.shop.id, phone: "+" + f.sender.canonicalRecipient },
      });
    const first = await db.customerPhone.create({
        data: {
          customerId: customer.id,
          phone: "+" + f.sender.canonicalRecipient,
          whatsappCanonicalPhone: f.sender.canonicalRecipient,
        },
      }),
      second = await db.customerPhone.create({
        data: {
          customerId: other.id,
          phone: "+" + f.sender.canonicalRecipient,
          whatsappCanonicalPhone: f.sender.canonicalRecipient,
        },
      });
    const service = new WhatsAppContactOptOutService(db, async () => {
      throw Error("singleton forbidden");
    });
    const stop = {
      ...event(f.sender.canonicalRecipient, f.m.providerMessageId),
      content: { type: "text" as const, text: "STOP" },
    };
    expect(
      await service.handleInbound({ ...stop, providerAccountId: "999" }),
    ).toBe(true);
    expect(
      (await db.customerPhone.findUniqueOrThrow({ where: { id: first.id } }))
        .whatsappNoContact,
    ).toBe(false);
    expect(await service.handleInbound(stop)).toBe(true);
    expect(
      (await db.customerPhone.findUniqueOrThrow({ where: { id: first.id } }))
        .whatsappNoContact,
    ).toBe(true);
    expect(
      (await db.customerPhone.findUniqueOrThrow({ where: { id: second.id } }))
        .whatsappNoContact,
    ).toBe(false);
  });
  it("actual status application rejects foreign or NULL sender before post-commit effects", async () => {
    const f = await fixture("447700900017");
    let effects = 0;
    const service = new WhatsAppProviderStatusService(
      db,
      createLogger({
        serviceName: "fixture",
        environment: "test",
        sink: () => {},
      }),
      3,
      {
        reconcile: async () => {
          effects++;
        },
      },
      {
        afterCorrection: async () => {
          effects++;
        },
      },
      {
        fromProviderDelivery: async () => {
          effects++;
        },
      },
      {
        notify: async () => {
          effects++;
        },
      },
    );
    const callback = {
      schemaVersion: 3,
      providerAccountId: "999",
      providerPhoneNumberId: phone,
      providerMessageId: f.m.providerMessageId!,
      status: "FAILED",
      occurredAt: new Date().toISOString(),
      failure: { providerCode: "131049" },
    };
    expect(await service.process(callback)).toBe("ignored");
    expect(effects).toBe(0);
    expect(
      (
        await db.conversationMessage.findUniqueOrThrow({
          where: { id: f.m.id },
        })
      ).status,
    ).toBe("DELIVERED");
    const nullRoot = await db.conversationMessage.create({
      data: {
        conversationId: f.c.id,
        direction: "OUTBOUND",
        senderType: "AGENT",
        status: "SENT",
        content: "old null proof",
        providerMessageId: randomUUID(),
        sentAt: past,
      },
    });
    expect(
      await service.process({
        ...callback,
        providerAccountId: account,
        providerMessageId: nullRoot.providerMessageId!,
      }),
    ).toBe("ignored");
    expect(effects).toBe(0);
  });
  it("never converts historical unassigned sender proof into a pooled conversation", async () => {
    const to = "14155550102",
      phoneId = "81002";
    const shop = await db.shop.create({
      data: { domain: `${randomUUID()}.test` },
    });
    const customer = await db.customer.create({
      data: { shopId: shop.id, phone: "+" + to },
    });
    const recovery = await db.checkoutRecovery.create({
      data: {
        shopId: shop.id,
        customerId: customer.id,
        checkoutToken: randomUUID(),
        status: "MESSAGE_SENT",
        lastExternalActivityAt: past,
      },
    });
    const conversation = await db.conversation.create({
      data: {
        shopId: shop.id,
        customerId: customer.id,
        checkoutRecoveryId: recovery.id,
        type: "RECOVERY",
      },
    });
    const root = await db.conversationMessage.create({
      data: {
        conversationId: conversation.id,
        direction: "OUTBOUND",
        senderType: "AUTOMATION",
        status: "SENT",
        content: "old test message",
        providerMessageId: randomUUID(),
        sentAt: past,
        dispatchProviderAccountId: account,
        dispatchProviderPhoneNumberId: phoneId,
      },
    });
    const service = new RecoveryRoutingService(db, {
      isShopExecutionActive: async () => true,
    });
    const incoming = {
      ...event(to, root.providerMessageId),
      providerPhoneNumberId: phoneId,
    };
    expect(await service.resolveInboundMessage(incoming)).toEqual({
      kind: "ignored",
    });
    await db.whatsAppPoolSender.create({
      data: {
        providerAccountId: account,
        providerPhoneNumberId: phoneId,
        verifiedAt: past,
        allocationEnabled: false,
      },
    });
    expect(await service.resolveInboundMessage(incoming)).toEqual({
      kind: "ignored",
    });
    expect(await canProcessConversation(db, conversation.id)).toBe(false);
    expect(
      await db.recoverySenderAssignment.count({
        where: { conversationId: conversation.id },
      }),
    ).toBe(0);
  });
  it("confirmed child quote follows frozen actual root/shop/sender instead of current presentation geometry", async () => {
    const f = await fixture("447700900018");
    const root = await db.conversationMessage.create({
      data: {
        conversationId: f.c.id,
        direction: "OUTBOUND",
        senderType: "AGENT",
        status: "PENDING",
        content: "product reply",
      },
    });
    const source = {
      schemaVersion: 1,
      kind: "RECOVERY_MULTIPART_PREPARATION",
      messageId: root.id,
      body: root.content,
      recipient: f.sender.canonicalRecipient,
      sender: { providerAccountId: account, providerPhoneNumberId: phone },
      receipt: { shopId: f.shop.id, conversationId: f.c.id },
      retiredGeometry: "not re-rendered",
    };
    await db.conversationMessage.update({
      where: { id: root.id },
      data: { outboundPresentation: source },
    });
    const payload = { kind: "TEXT", body: "product reply" },
      part = await db.conversationDeliveryPart.create({
        data: {
          messageId: root.id,
          ordinal: 0,
          role: "ANSWER",
          payload,
          payloadDigest: sha256(canonicalJson(payload)),
          sourceIdentity: {
            schemaVersion: 1,
            sourceDigest: sha256(canonicalJson(source)),
            shopId: f.shop.id,
            conversationId: f.c.id,
          },
          deadlineAt: new Date(Date.now() + 60000),
          providerAccountId: account,
          providerPhoneNumberId: phone,
          state: "DELIVERED",
          providerDispatchKey: randomUUID(),
          providerDispatchAdmittedAt: past,
          providerMessageId: randomUUID(),
          acknowledgedAt: past,
          deliveredAt: past,
        },
      });
    expect(
      await quotedOwner(
        db,
        part.providerMessageId!,
        event(f.sender.canonicalRecipient),
      ),
    ).toBe(f.c.id);
    expect(
      await quotedOwner(db, part.providerMessageId!, event("447700900999")),
    ).toBeNull();
    expect(
      (await owner(event(f.sender.canonicalRecipient, part.providerMessageId)))
        .evidence.conversationId,
    ).toBe(f.c.id);
  });
  it("exhausted conversation message count never removes the original basket candidate", async () => {
    const f = await fixture("447700900019");
    await db.conversationMessage.createMany({
      data: Array.from({ length: 20 }, () => ({
        conversationId: f.c.id,
        direction: "OUTBOUND" as const,
        senderType: "AGENT" as const,
        status: "SENT" as const,
        content: "prior allowance consumption",
        providerMessageId: randomUUID(),
        sentAt: past,
      })),
    });
    expect(
      (await owner(event(f.sender.canonicalRecipient))).evidence.conversationId,
    ).toBe(f.c.id);
    expect(await canProcessConversation(db, f.c.id)).toBe(true);
  });
  it("actual quote-before-callback pipeline records exact question and one deterministic logical AI job", async () => {
    const f = await fixture("447700900020");
    await db.conversationMessage.update({
      where: { id: f.m.id },
      data: { status: "SENT", deliveredAt: null },
    });
    const router = new RecoveryRoutingService(
        db,
        { isShopExecutionActive: async () => true },
        {
          resolveSender: async () => {
            throw Error("singleton forbidden");
          },
        },
      ),
      jobs = new Map<string, unknown>();
    const add = vi.fn(
      async (
        _name: string,
        payload: unknown,
        options: {
          jobId: string;
        },
      ) => {
        jobs.set(options.jobId, payload);
      },
    );
    const runAgent = vi.fn(async () => {
      throw Error("model must not execute in enqueue fixture");
    });
    const processor = new ConversationTurnProcessor({
      queue: { add } as never,
      conversation: conversationService,
      admission: {} as never,
      loadTurn: async () => {
        throw Error("context must not load during enqueue");
      },
      runAgent,
      getResult: (x) => x as never,
      runtimeConfig: {
        current: () => ({
          conversationQuietWindowMs: 100,
          conversationMaxSettleWindowMs: 200,
        }),
      } as never,
      now: () => new Date(Date.now() + 1000),
    });
    const incoming = {
      ...event(f.sender.canonicalRecipient, f.m.providerMessageId),
      content: {
        type: "text" as const,
        text: "Can this exact basket arrive Friday?",
      },
    };
    const ports = {
      router,
      conversation: conversationService,
      stop: { handleInbound: async () => false },
      abuse: { admitRaw: async () => ({ kind: "allowed" as const }) },
      reachability: { fromRoutedInbound: async () => {} },
    };
    const log = createLogger({
        serviceName: "fixture",
        environment: "test",
        sink: () => {},
      }),
      enqueue = (id: string, version: number) => processor.enqueue(id, version);
    await processRoutedInboundMessage(incoming, {}, log, enqueue, ports);
    await processRoutedInboundMessage(
      { ...incoming, contextMessageId: randomUUID() },
      {},
      log,
      enqueue,
      ports,
    );
    expect(
      await db.conversationMessage.count({
        where: { providerMessageId: incoming.providerMessageId },
      }),
    ).toBe(1);
    const saved = await db.conversationMessage.findUniqueOrThrow({
      where: { providerMessageId: incoming.providerMessageId },
    });
    expect(saved.content).toBe(incoming.content.text);
    expect(saved.conversationId).toBe(f.c.id);
    expect(
      (await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } }))
        .inboundVersion,
    ).toBe(1);
    expect([...jobs.values()]).toEqual([
      { conversationId: f.c.id, observedVersion: 1 },
    ]);
    expect(runAgent).not.toHaveBeenCalled();
    expect(
      (
        await db.conversationMessage.findUniqueOrThrow({
          where: { id: f.m.id },
        })
      ).deliveredAt,
    ).toBeNull();
  });
  it("Woo completed successor generation excludes stale old basket while exact old quote stays historical", async () => {
    // The active-generation constraint remains enabled: model a stale predecessor
    // after a later generation completed, rather than fabricate two active rows.
    const f = await fixture("447700900021");
    await db.shop.update({
      where: { id: f.shop.id },
      data: { platform: "WOOCOMMERCE" },
    });
    await db.checkoutRecovery.create({
      data: {
        shopId: f.shop.id,
        checkoutToken: f.r.checkoutToken,
        generation: f.r.generation + 1,
        status: "COMPLETED",
        completedAt: new Date(),
        lastExternalActivityAt: new Date(),
      },
    });
    expect(
      (await resolveSenderInbound(db, event(f.sender.canonicalRecipient))).kind,
    ).toBe("routing");
    expect(
      (await owner(event(f.sender.canonicalRecipient, f.m.providerMessageId)))
        .mode,
    ).toBe("historical");
    expect(await canProcessConversation(db, f.c.id)).toBe(false);
  });
  it("actual router respects inactive shop before transcript effects", async () => {
    const f = await fixture("447700900022"),
      service = new RecoveryRoutingService(
        db,
        { isShopExecutionActive: async () => false },
        {
          resolveSender: async () => {
            throw Error("singleton forbidden");
          },
        },
      ),
      incoming = event(f.sender.canonicalRecipient, f.m.providerMessageId);
    expect(await service.resolveInboundMessage(incoming)).toEqual({
      kind: "ignored",
    });
    expect(
      await db.conversationMessage.count({
        where: { providerMessageId: incoming.providerMessageId },
      }),
    ).toBe(0);
  });
  it("actual historical quote pipeline cannot schedule commerce or refresh expired activity", async () => {
    const f = await fixture("447700900023");
    await db.checkoutRecovery.update({
      where: { id: f.r.id },
      data: { status: "EXPIRED", expiredAt: new Date() },
    });
    await f.pool.release(f.c.id);
    const router = new RecoveryRoutingService(
        db,
        { isShopExecutionActive: async () => true },
        {
          resolveSender: async () => {
            throw Error("singleton forbidden");
          },
        },
      ),
      enqueue = vi.fn(),
      incoming = event(f.sender.canonicalRecipient, f.m.providerMessageId);
    await processRoutedInboundMessage(
      incoming,
      {},
      createLogger({
        serviceName: "fixture",
        environment: "test",
        sink: () => {},
      }),
      enqueue,
      {
        router,
        conversation: conversationService,
        stop: { handleInbound: async () => false },
        abuse: { admitRaw: async () => ({ kind: "allowed" as const }) },
        reachability: { fromRoutedInbound: async () => {} },
      },
    );
    expect(enqueue).not.toHaveBeenCalled();
    expect(
      (await db.conversation.findUniqueOrThrow({ where: { id: f.c.id } }))
        .inboundVersion,
    ).toBe(0);
    expect(
      (await db.checkoutRecovery.findUniqueOrThrow({ where: { id: f.r.id } }))
        .lastExternalActivityAt,
    ).toEqual(past);
    expect(
      await db.conversationMessage.count({
        where: { providerMessageId: incoming.providerMessageId },
      }),
    ).toBe(1);
  });
  it("a failed earlier quoted witness does not mask a valid later authenticated contact", async () => {
    const f = await fixture("447700900024");
    await db.conversationMessage.update({
      where: { id: f.m.id },
      data: { status: "SENT", deliveredAt: null },
    });
    const quoted = async () =>
      db.conversationMessage.create({
        data: {
          conversationId: f.c.id,
          direction: "OUTBOUND",
          senderType: "AGENT",
          status: "SENT",
          content: "basket answer",
          providerMessageId: randomUUID(),
          sentAt: past,
          providerDispatchKey: randomUUID(),
          providerDispatchAdmittedAt: past,
          providerDispatchControlRevision: 0,
          dispatchProviderAccountId: account,
          dispatchProviderPhoneNumberId: phone,
        },
      });
    const first = await quoted(),
      firstEvent = event(f.sender.canonicalRecipient, first.providerMessageId),
      firstOwner = await owner(firstEvent);
    await persistVerifiedInbound(db, firstEvent, firstOwner.evidence, "active");
    await db.conversationMessage.update({
      where: { id: first.id },
      data: { status: "FAILED", failedAt: new Date() },
    });
    const second = await quoted(),
      secondEvent = event(
        f.sender.canonicalRecipient,
        second.providerMessageId,
      ),
      secondOwner = await owner(secondEvent);
    await persistVerifiedInbound(
      db,
      secondEvent,
      secondOwner.evidence,
      "active",
    );
    expect(await canProcessConversation(db, f.c.id)).toBe(true);
    expect(
      (await owner(event(f.sender.canonicalRecipient))).evidence.conversationId,
    ).toBe(f.c.id);
  });
});
