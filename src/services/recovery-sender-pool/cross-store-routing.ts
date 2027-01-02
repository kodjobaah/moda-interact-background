import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import prisma from "../../lib/db.js";
import { connectionRedis } from "../../lib/redis.js";
import type { WhatsAppInboundEvent } from "../../integration/whatsapp/types.js";
import { resolveDeploymentEnvironmentName } from "../../runtime/deployment-environment.js";
import { shopExecutionEligibilityService } from "../shop-execution-eligibility.service.js";
import { sendRoutingGuidance } from "../routing-guidance.service.js";
import { customerWindow } from "../recovery-conversation/recovery-follow-up-policy.service.js";
import { recipientReachabilityPositiveService } from "../recipient-reachability-positive.service.js";
import {
  readEligibleReplyOwners,
  recipientDigits,
  sameEligibleReplyOwners,
  type InboundOwnerEvidence,
} from "./inbound-authority.js";
import { persistVerifiedInbound } from "./inbound-writer.js";
import type { RoutingCandidate } from "./routing-classifier.js";
import { readRoutingPolicy, type RoutingPolicySnapshot } from "./routing-policy.js";
import { classifyConfiguredRouting, moderateRoutingText } from "./routing-runtime.js";
import { safeRoutingItems } from "./routing-store.js";
import { crossStoreChoiceBody } from "./routing-clarification-copy.js";

const questionSchema = z.object({
  schemaVersion: z.literal(1),
  provider: z.literal("whatsapp"),
  providerAccountId: z.string(),
  providerPhoneNumberId: z.string(),
  providerMessageId: z.string(),
  customerPhone: z.string(),
  contextMessageId: z.null(),
  occurredAt: z.string(),
  content: z.object({ type: z.literal("text"), text: z.string() }),
});
const optionSchema = z.object({
  label: z.string(),
  candidateIds: z.array(z.string()).min(1),
});
const promptSchema = z.object({
  question: questionSchema,
  options: z.array(optionSchema).min(2),
  candidateIds: z.array(z.string()).min(2),
  messageId: z.string().nullable(),
  offeredAt: z.number(),
  expiresAt: z.number(),
});
type Question = z.infer<typeof questionSchema>;
type Option = z.infer<typeof optionSchema>;
type Prompt = z.infer<typeof promptSchema>;
type Candidate = RoutingCandidate & {
  shopLabel: string;
  basketLabel: string;
  facts: Prisma.JsonObject & { lineItems: Prisma.JsonValue };
};
type Enqueue = (conversationId: string, version: number) => Promise<unknown>;
const CUSTOMER_WINDOW_MS = 24 * 60 * 60 * 1_000;

const UPDATE_PROMPT = [
  "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end",
  "if ARGV[2] == '' then return redis.call('DEL', KEYS[1]) end",
  "return redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL') and 1",
].join("\n");

type Dependencies = {
  cache: Pick<typeof connectionRedis, "get" | "set" | "eval">;
  policy: typeof readRoutingPolicy;
  moderate: (text: string) => Promise<unknown>;
  classify: typeof classifyConfiguredRouting;
  activeShop: (shopId: string) => Promise<boolean>;
  send: typeof sendRoutingGuidance;
  persist: typeof persistVerifiedInbound;
  recordReachability: typeof recipientReachabilityPositiveService.fromRoutedInbound;
};
const defaults: Dependencies = {
  cache: connectionRedis,
  policy: readRoutingPolicy,
  moderate: moderateRoutingText,
  classify: classifyConfiguredRouting,
  activeShop: (shopId) => shopExecutionEligibilityService.isShopExecutionActive(shopId, "recovery"),
  send: sendRoutingGuidance,
  persist: persistVerifiedInbound,
  recordReachability: (input) => recipientReachabilityPositiveService.fromRoutedInbound(input),
};

function cleanLabel(value: string): string {
  return value.replace(/[\s\u0000-\u001f\u007f]+/gu, " ").trim().slice(0, 128);
}

function savedProductTitles(lineItems: Prisma.JsonValue): string[] {
  if (!Array.isArray(lineItems)) return [];
  return lineItems.flatMap((item) =>
    item && typeof item === "object" && !Array.isArray(item) &&
    typeof item.title === "string" ? [item.title] : [],
  );
}

function productWords(value: string): string[] {
  return value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

function regularPlural(word: string): string {
  if (!/^[a-z]{3,}$/.test(word)) return word;
  if (/[^aeiou]y$/.test(word)) return word.slice(0, -1) + "ies";
  return word + (/(?:[sxz]|ch|sh)$/.test(word) ? "es" : "s");
}

function matchingBaskets(text: string, candidates: readonly Candidate[]): Candidate[] {
  const words = productWords(text.replace(/https?:\/\/[^\s<>"']+/giu, " "));
  const matches = new Map<number, { end: number; ids: Set<string> }>();
  for (const candidate of candidates) {
    for (const title of savedProductTitles(candidate.facts.lineItems)) {
      const titleWords = productWords(title);
      if (!titleWords.length) continue;
      for (let start = 0; start + titleWords.length <= words.length; start++) {
        const matchesTitle = titleWords.every((word, offset) => {
          const spoken = words[start + offset]!;
          return (
            word === spoken ||
            regularPlural(word) === spoken ||
            regularPlural(spoken) === word
          );
        });
        if (!matchesTitle) continue;
        const end = start + titleWords.length;
        const previous = matches.get(start);
        if (!previous || end > previous.end)
          matches.set(start, { end, ids: new Set([candidate.conversationId]) });
        else if (end === previous.end)
          previous.ids.add(candidate.conversationId);
      }
    }
  }

  const ids = new Set<string>();
  let previousEnd = 0;
  // Keep a complete name such as "Navy Beanie" ahead of a shorter name
  // inside the same mention. Separate product mentions still count.
  for (const [, match] of [...matches.entries()].sort(([a], [b]) => a - b)) {
    if (match.end <= previousEnd) continue;
    previousEnd = match.end;
    for (const id of match.ids) ids.add(id);
  }
  return candidates.filter(({ conversationId }) => ids.has(conversationId));
}

function choiceOptions(candidates: readonly Candidate[]): Option[] {
  const byShop = new Map<string, Option>();
  for (const candidate of candidates) {
    const option = byShop.get(candidate.shopId) ?? {
      label: candidate.shopLabel,
      candidateIds: [],
    };
    option.candidateIds.push(candidate.conversationId);
    byShop.set(candidate.shopId, option);
  }
  if (byShop.size > 1)
    return [...byShop.values()].sort((a, b) => a.label.localeCompare(b.label));
  return candidates.map((candidate) => ({
    label: candidate.basketLabel,
    candidateIds: [candidate.conversationId],
  }));
}

function questionKey(question: Question): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([
      question.providerAccountId,
      question.providerPhoneNumberId,
      recipientDigits(question.customerPhone),
    ]))
    .digest("hex");
  return [
    "moda", resolveDeploymentEnvironmentName(), "whatsapp", "store-choice", digest,
  ].join(":");
}

export class CrossStoreRouting {
  private readonly deps: Dependencies;
  constructor(
    private readonly db: PrismaClient = prisma,
    dependencies: Partial<Dependencies> = {},
  ) {
    this.deps = { ...defaults, ...dependencies };
  }

  private async readCandidates(
    event: WhatsAppInboundEvent,
    maxHistoryMessages: number,
  ): Promise<{ owners: InboundOwnerEvidence[]; candidates: Candidate[] }> {
    const recipient = recipientDigits(event.customerPhone);
    if (!recipient) return { owners: [], candidates: [] };
    const owners = await readEligibleReplyOwners(this.db, event, recipient);
    if (owners.length === 0) return { owners, candidates: [] };

    const active = new Set(await Promise.all(
      [...new Set(owners.map(({ shopId }) => shopId))].map(async (shopId) =>
        (await this.deps.activeShop(shopId)) ? shopId : null,
      ),
    ));
    const eligible = owners.filter(({ shopId }) => active.has(shopId));
    const historyPerBasket = Math.floor(
      maxHistoryMessages / Math.max(1, eligible.length),
    );
    const rows = await this.db.conversation.findMany({
      where: { id: { in: eligible.map(({ conversationId }) => conversationId) } },
      orderBy: { id: "asc" },
      select: {
        id: true,
        checkoutRecovery: {
          select: {
            id: true,
            shopId: true,
            shop: { select: { domain: true } },
            lineItems: true,
            lastExternalActivityAt: true,
          },
        },
        messages: {
          where: {
            dispatchProviderAccountId: event.providerAccountId,
            dispatchProviderPhoneNumberId: event.providerPhoneNumberId,
            providerMessageId: { not: null },
            failedAt: null,
            status: { in: ["SENT", "DELIVERED", "READ"] },
            OR: [
              { contentType: "TEXT" },
              { contentType: "AUDIO", transcriptionStatus: "COMPLETED" },
            ],
          },
          take: historyPerBasket,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { direction: true, content: true },
        },
      },
    });
    const byId = new Map(eligible.map((owner) => [owner.conversationId, owner]));
    const candidates = rows.flatMap((row) => {
      const owner = byId.get(row.id);
      const recovery = row.checkoutRecovery;
      if (
        !owner?.routeId || !recovery ||
        recovery.id !== owner.checkoutRecoveryId ||
        recovery.shopId !== owner.shopId
      )
        return [];
      const lineItems = safeRoutingItems(recovery.lineItems);
      const titles = savedProductTitles(lineItems);
      const shopLabel = cleanLabel(recovery.shop.domain);
      return [{
        optionKey: row.id,
        conversationId: row.id,
        shopId: owner.shopId,
        routeId: owner.routeId,
        shopLabel,
        basketLabel: cleanLabel(titles.join(", ")) || shopLabel,
        facts: {
          shopLabel,
          lineItems,
          lastExternalActivityAt: recovery.lastExternalActivityAt.toISOString(),
          recentMessages: [...row.messages].reverse().map((message) => ({
            role: message.direction === "INBOUND" ? "user" : "assistant",
            content: message.content
              .replace(/https?:\/\/[^\s<>"']+/giu, "[link]")
              .slice(0, 700),
          })),
        },
      }];
    });
    return { owners, candidates };
  }

  private async compare(
    question: Question,
    candidates: readonly Candidate[],
    policy: RoutingPolicySnapshot,
  ): Promise<Candidate | undefined> {
    if (!policy.policy.enabled || candidates.length > policy.policy.input.maxCandidates)
      return undefined;
    const classify = async (
      scoped: readonly Candidate[],
      scopePolicy: RoutingPolicySnapshot,
      scope: "platform" | "shop",
    ) => {
      const result = await this.deps.classify({
        currentTurnId: question.providerMessageId,
        text: question.content.text,
        verifiedShopId: scopePolicy.verifiedShopId,
        basketComparison: scope,
        candidates: scoped,
        history: [],
        prompts: [],
      }, scopePolicy);
      if (result.kind === "no-match") return { available: true as const, match: undefined };
      if (result.kind !== "decision" || result.decision.role !== "NEW_QUESTION")
        return { available: false as const };
      return {
        available: true as const,
        match: scoped.find(({ conversationId, routeId }) =>
            conversationId === result.decision.selectedConversationId &&
            routeId === result.decision.selectedRouteId,
          ),
      };
    };
    if (policy.policy.modelBinding.kind === "FIXED_CATALOGUE") {
      const result = await classify(candidates, policy, "platform");
      return result.available ? result.match : undefined;
    }

    // Store-inherited models receive evidence for their own store only.
    const results = await Promise.all(
      [...new Set(candidates.map(({ shopId }) => shopId))].map(async (shopId) => {
        const scopedPolicy = await this.deps.policy(this.db, {
          environment: policy.environment,
          verifiedShopId: shopId,
        });
        if (!scopedPolicy?.model ||
          scopedPolicy.rowId !== policy.rowId || scopedPolicy.version !== policy.version)
          return { available: false as const };
        return classify(candidates.filter((item) => item.shopId === shopId), scopedPolicy, "shop");
      }),
    );
    if (results.some((result) => !result.available)) return undefined;
    const matches = results.flatMap((result) => result.available && result.match ? [result.match] : []);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private async deliver(
    question: Question,
    candidate: Candidate,
    owners: readonly InboundOwnerEvidence[],
    enqueue: Enqueue,
  ): Promise<void> {
    const owner = owners.find(({ conversationId }) => conversationId === candidate.conversationId);
    if (!owner || !(await this.deps.activeShop(owner.shopId))) return;
    const { version } = await this.deps.persist(
      this.db, question, owner, "active", owners.map(({ conversationId }) => conversationId),
    );
    await this.deps.recordReachability({
      shopId: owner.shopId,
      conversationId: owner.conversationId,
      providerMessageId: question.providerMessageId,
      customerPhone: question.customerPhone,
    });
    await enqueue(owner.conversationId, version);
  }

  private async offer(
    question: Question,
    trigger: WhatsAppInboundEvent,
    options: Option[],
    candidateIds: string[],
    expiresAt: number,
    previous?: string,
  ): Promise<void> {
    const key = questionKey(question);
    const offeredAt = Math.floor(Date.now() / 1_000) * 1_000;
    const ttl = expiresAt - Date.now();
    if (ttl <= 0) return;
    const draft: Prompt = { question, options, candidateIds, messageId: null, offeredAt, expiresAt };
    const encoded = JSON.stringify(draft);
    const reserved = previous
      ? await this.deps.cache.eval(UPDATE_PROMPT, 1, key, previous, encoded)
      : await this.deps.cache.set(key, encoded, "PX", ttl, "NX");
    if (!reserved) return;
    const text = crossStoreChoiceBody(
      question.customerPhone,
      options.map(({ label }) => label),
    );
    const result = await this.deps.send(trigger, "AMBIGUOUS_REMINDER", {
      choicePrompt: { text, candidateIds },
    });
    if (result.kind === "sent" && result.providerMessageId) {
      await this.deps.cache.eval(UPDATE_PROMPT, 1, key, encoded, JSON.stringify({
        ...draft, messageId: result.providerMessageId,
      }));
    } else {
      await this.deps.cache.eval(UPDATE_PROMPT, 1, key, encoded, previous ?? "");
      if (result.kind === "failed" && result.reason !== "PROVIDER_SEND_FAILED")
        throw new Error("CROSS_STORE_ROUTING_PROMPT_RETRY:" + result.reason);
    }
  }

  async handleQuestion(event: WhatsAppInboundEvent, enqueue: Enqueue): Promise<boolean> {
    const input = questionSchema.safeParse(event);
    if (
      !input.success ||
      !input.data.content.text.trim() ||
      !customerWindow(new Date(event.occurredAt), new Date()).open
    )
      return false;
    const question = input.data;
    const current = await this.deps.cache.get(questionKey(question));
    if (
      current &&
      promptSchema.parse(JSON.parse(current)).question.providerMessageId === question.providerMessageId
    )
      return true;
    if (!(await this.deps.moderate(question.content.text))) return true;
    const policy = await this.deps.policy(this.db, {
      environment: resolveDeploymentEnvironmentName(),
    });
    const { owners, candidates } = await this.readCandidates(
      question, policy?.policy.input.maxHistoryMessages ?? 0,
    );
    if (candidates.length === 0) return false;
    const productMatches = matchingBaskets(question.content.text, candidates);
    const match = productMatches.length === 1 || owners.length === 1
      ? (productMatches[0] ?? candidates[0])
      : !productMatches.length && policy
        ? await this.compare(question, candidates, policy)
        : undefined;
    if (match) {
      await this.deliver(question, match, owners, enqueue);
      return true;
    }
    const options = choiceOptions(productMatches.length ? productMatches : candidates);
    if (options.length < 2) return false;
    await this.offer(
      question, event, options, owners.map(({ conversationId }) => conversationId),
      new Date(event.occurredAt).getTime() +
        Math.min(policy?.decisionTTLms ?? CUSTOMER_WINDOW_MS, CUSTOMER_WINDOW_MS),
    );
    return true;
  }

  async handleSelection(event: WhatsAppInboundEvent, enqueue: Enqueue): Promise<boolean> {
    if (event.content.type !== "text" || !/^\d+$/.test(event.content.text.trim()))
      return false;
    const selection = questionSchema.safeParse({ ...event, contextMessageId: null });
    if (!selection.success) return false;
    const key = questionKey(selection.data);
    const encoded = await this.deps.cache.get(key);
    if (!encoded) return false;
    const prompt = promptSchema.parse(JSON.parse(encoded));
    const occurredAt = new Date(event.occurredAt).getTime();
    if (!prompt.messageId ||
      (event.contextMessageId && event.contextMessageId !== prompt.messageId) ||
      occurredAt < prompt.offeredAt || Date.now() >= prompt.expiresAt)
      return false;

    const option = prompt.options[Number(event.content.text.trim()) - 1];
    if (!option) return true;
    const { owners, candidates } = await this.readCandidates(prompt.question, 0);
    if (!sameEligibleReplyOwners(prompt.candidateIds, owners)) {
      await this.deps.cache.eval(UPDATE_PROMPT, 1, key, encoded, "");
      const productMatches = matchingBaskets(prompt.question.content.text, candidates);
      const options = choiceOptions(productMatches.length ? productMatches : candidates);
      if (options.length > 1)
        await this.offer(
          prompt.question, event, options, owners.map(({ conversationId }) => conversationId),
          prompt.expiresAt,
        );
      return true;
    }

    const selected = candidates.filter(({ conversationId }) => option.candidateIds.includes(conversationId));
    if (selected.length === 1) {
      await this.deliver(prompt.question, selected[0]!, owners, enqueue);
      await this.deps.cache.eval(UPDATE_PROMPT, 1, key, encoded, "");
    } else if (selected.length > 1) {
      await this.offer(
        prompt.question, event, choiceOptions(selected), prompt.candidateIds, prompt.expiresAt, encoded,
      );
    }
    return true;
  }
}

export const crossStoreRouting = new CrossStoreRouting();
