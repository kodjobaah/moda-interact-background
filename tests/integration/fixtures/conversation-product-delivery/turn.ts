import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { expect } from "vitest";
import type { WhatsAppInboundEvent } from "../../../../src/integration/whatsapp/types.js";
import { resolveSenderInbound } from "../../../../src/services/recovery-sender-pool/inbound-authority.js";
import { persistVerifiedInbound } from "../../../../src/services/recovery-sender-pool/inbound-writer.js";
import { ModerationTurnGate } from "../../../../src/services/conversation-moderation/moderation-turn-gate.js";
import { RecoveryFollowUpPolicyService } from "../../../../src/services/recovery-conversation/recovery-follow-up-policy.service.js";
import { recipient } from "../outreach-composite/checkout.js";
import {
  lifecycleModeration,
  type LifecycleCheckout,
} from "../outreach-lifecycle/authority.js";
import type { FollowUpWorkerHarness } from "../outreach-worker/harness.js";

/** Use an explicit quote to disambiguate multiple test merchants on the same
 * sender. Provider event time is deliberately earlier than processing time. */
export async function openCustomerTurn(
  db: PrismaClient,
  f: LifecycleCheckout,
  h: FollowUpWorkerHarness,
) {
  const attempt = await db.recoveryOutreachAttempt.findUniqueOrThrow({
    where: { id: f.attempt.id },
  });
  if (!attempt.outboundMessageId || !attempt.sentAt)
    throw new Error("Initial outreach not confirmed");
  const initial = await db.conversationMessage.findUniqueOrThrow({
    where: { id: attempt.outboundMessageId },
  });
  if (!initial.providerMessageId)
    throw new Error("Initial provider identity missing");
  // Use the confirmed initial time, not a fabricated past service-window date.
  const occurredAt = new Date(attempt.sentAt.getTime() + 1);
  if (occurredAt.getTime() >= Date.now())
    throw new Error("Fixture has no provider-to-processing delay");
  await db.conversation.update({
    where: { id: f.conversation.id },
    data: { languageTag: "en" },
  });
  const event: WhatsAppInboundEvent = {
    schemaVersion: 1,
    provider: "whatsapp",
    providerAccountId: h.accountId,
    providerPhoneNumberId: h.poolPhone,
    providerMessageId: `wamid.recommendation-${randomUUID()}`,
    customerPhone: recipient,
    contextMessageId: initial.providerMessageId,
    occurredAt: occurredAt.toISOString(),
    content: { type: "text", text: "Which coat would you recommend?" },
  };
  const route = await resolveSenderInbound(db, event);
  if (route.kind !== "owned" || route.mode !== "active")
    throw new Error(`Unexpected route: ${route.kind}`);
  expect(route.evidence.conversationId).toBe(f.conversation.id);
  const inbound = await persistVerifiedInbound(
    db,
    event,
    route.evidence,
    "active",
  );
  expect(inbound.duplicate).toBe(false);
  expect(inbound.message.createdAt).toEqual(occurredAt);
  const current = await db.conversation.findUniqueOrThrow({
    where: { id: f.conversation.id },
  });
  expect(current.controlMode).toBe("AI");
  expect(current.inboundVersion).toBe(inbound.version);
  expect(inbound.message.processableAt).toEqual(current.pendingTurnStartedAt);
  expect(inbound.message.processableAt!.getTime()).toBeGreaterThan(
    occurredAt.getTime(),
  );
  const moderation = lifecycleModeration(db);
  expect(
    await new ModerationTurnGate(moderation).moderatePending(
      current.id,
      current.pendingTurnStartedAt!,
    ),
  ).toBe("allowed");
  const closesAt = new Date(occurredAt.getTime() + 24 * 60 * 60_000);
  const policy = new RecoveryFollowUpPolicyService(db);
  expect(
    await policy.checkServiceWindow(
      current.id,
      new Date(closesAt.getTime() - 1),
    ),
  ).toMatchObject({ kind: "known", open: true, closesAt });
  expect(await policy.checkServiceWindow(current.id, closesAt)).toMatchObject({
    kind: "known",
    open: false,
    closesAt,
  });
  expect(
    inbound.message.processableAt!.getTime() + 24 * 60 * 60_000,
  ).toBeGreaterThan(closesAt.getTime());
  return { current, moderation, closesAt };
}
