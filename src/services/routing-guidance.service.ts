import { readDeliveryTimeout } from "./platform-configuration/delivery-timeouts.js";
import {
  checkDispatchSender,
  readDispatchSenderSnapshot,
  type DispatchSenderSnapshot,
} from "./recovery-sender-pool/dispatch-sender.js";
import {
  lockInboundProviderIdentity,
  readEligibleReplyOwners,
  resolveSenderInbound,
  sameEligibleReplyOwners,
} from "./recovery-sender-pool/inbound-authority.js";
import { lockRecoverySenderRecipient } from "./recovery-sender-pool/recipient-lock.js";
import { customerWindow } from "./recovery-conversation/recovery-follow-up-policy.service.js";
import { createHash, randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import type { WhatsAppInboundEvent } from "../integration/whatsapp/types.js";
import { connectionRedis } from "../lib/redis.js";
import prisma from "../lib/db.js";
import { hasLocalNoContact } from "./whatsapp-contact-opt-out/local-no-contact.js";
import { canonicalWhatsAppSender } from "./whatsapp-contact-opt-out/phone.js";
import { lockWhatsAppStopRecipient } from "./whatsapp-contact-opt-out/recipient-stop-serialization.js";
import { resolveDeploymentEnvironmentName } from "../runtime/deployment-environment.js";
import type { RoutingGuidanceReason } from "./recovery-routing.service.js";
import { whatsAppService } from "./whatsapp.service.js";

const identify =
  "This number sends messages for different stores. For help with a basket, find the message from that store and use WhatsApp's Reply option on that message. Then type your question or send a voice note (up to 2 minutes).";
export const routingGuidanceText: Record<RoutingGuidanceReason, string> = {
  MULTIPLE_RECOVERIES: identify,
  AMBIGUOUS_REMINDER: identify,
  NO_RECOVERY: `${identify} If you cannot find the message, contact the store directly.`,
  INVALID_REFERENCE: `${identify} If you cannot find the message, contact the store directly.`,
  SHOP_UNAVAILABLE:
    "Please contact the store directly for help with your basket.",
};

export type RoutingGuidanceOutcome =
  | { kind: "sent"; providerMessageId?: string }
  | {
      kind: "suppressed";
      reason: "DUPLICATE" | "NO_CONTACT" | "INVALID_SENDER" | "UNSUPPORTED" | "WINDOW_CLOSED";
    }
  | {
      kind: "failed";
      reason:
        | "CACHE_UNAVAILABLE"
        | "DB_ADMISSION_FAILED"
        | "SENDER_UNAVAILABLE"
        | "PROVIDER_SEND_FAILED";
    };

type GuidanceDependencies = {
  database?: Pick<PrismaClient, "$transaction">;
  cache?: Pick<typeof connectionRedis, "set" | "eval">;
  provider?: Pick<typeof whatsAppService, "resolveSender" | "sendWhatsAppText">;
  logger?: Pick<StructuredLogger, "info" | "error">;
  choicePrompt?: { text: string; candidateIds: readonly string[] };
};

const logger = createLogger({
  serviceName: "moda-messaging-worker",
  environment: resolveDeploymentEnvironmentName(),
});

// Release only this worker's claim after a known pre-provider failure.
const RELEASE_GUIDANCE_CLAIM = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const MAX_ERROR_SOURCE_CHARS = 2048;
const MAX_ERROR_LOG_CHARS = 512;

function safeErrorField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function redactDiagnosticMessage(
  value: unknown,
  event: WhatsAppInboundEvent,
): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  let message = value.slice(0, MAX_ERROR_SOURCE_CHARS);
  const privateValues = [
    event.customerPhone,
    event.providerMessageId,
    event.contextMessageId ?? "",
    event.content.type === "text" ? event.content.text : "",
    event.content.type === "audio" ? event.content.mediaId : "",
  ].filter((item) => item.length > 0);
  for (const privateValue of privateValues) {
    message = message.replaceAll(privateValue, "[redacted]");
  }
  const redacted = message
    .replace(
      /\b(?:postgres(?:ql)?|https?|redis(?:s)?|amqps?|mysql):\/\/[^\s"'<>]+/giu,
      "[redacted-url]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/giu, "$1 [redacted]")
    .replace(
      /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9_]{6,}|xox[baprs]-[^\s"']{6,})/giu,
      "[redacted-credential]",
    )
    .replace(
      /\b((?:api[\s_-]?key|access[_-]?token|password|secret|authorization|client[_-]?secret|token)\s*[:=]\s*)\S+/giu,
      "$1[redacted]",
    )
    .replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu,
      "[redacted-email]",
    )
    .replace(/\+?\d[\d\s().-]{7,}\d/gu, "[redacted-number]");
  const cleanMessage = Array.from(redacted, (character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? " " : character;
  })
    .join("")
    .trim();
  if (!cleanMessage) return undefined;
  return cleanMessage.length > MAX_ERROR_LOG_CHARS
    ? `${cleanMessage.slice(0, MAX_ERROR_LOG_CHARS - 3)}...`
    : cleanMessage;
}

function safeErrorDiagnostic(
  error: unknown,
  event: WhatsAppInboundEvent,
): Record<string, string> {
  const name = safeErrorField(error, "name");
  const message =
    safeErrorField(error, "message") ??
    (typeof error === "string" ? error : undefined);
  const cause = safeErrorField(error, "cause");
  const causeMessage =
    safeErrorField(cause, "message") ??
    (typeof cause === "string" ? cause : undefined);
  const code = safeErrorField(error, "code");
  const status = safeErrorField(error, "status");
  const errorName =
    typeof name === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(name)
      ? name
      : error instanceof Error
        ? "Error"
        : "NonErrorThrownValue";
  const sourceMessage = redactDiagnosticMessage(message, event);
  const sourceCause = redactDiagnosticMessage(causeMessage, event);
  const errorCode =
    typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/u.test(code)
      ? code
      : undefined;
  const statusCode =
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 100 &&
    status <= 599
      ? String(status)
      : undefined;
  return {
    errorName,
    ...(sourceMessage ? { errorMessage: sourceMessage } : {}),
    ...(sourceCause ? { causeMessage: sourceCause } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(statusCode ? { statusCode } : {}),
  };
}

function logSuppressed(
  log: Pick<StructuredLogger, "info">,
  event: WhatsAppInboundEvent,
  reason: Extract<RoutingGuidanceOutcome, { kind: "suppressed" }>["reason"],
): void {
  log.info("whatsapp.inbound.guidance_suppressed", {
    messageDigest: createHash("sha256")
      .update(event.providerMessageId)
      .digest("hex")
      .slice(0, 16),
    reason,
  });
}

function logFailure(
  log: Pick<StructuredLogger, "error">,
  event: WhatsAppInboundEvent,
  operation: string,
  reason: Extract<RoutingGuidanceOutcome, { kind: "failed" }>["reason"],
  error: unknown,
): void {
  log.error("whatsapp.inbound.guidance_failed", {
    messageDigest: createHash("sha256")
      .update(event.providerMessageId)
      .digest("hex")
      .slice(0, 16),
    operation,
    reason,
    ...safeErrorDiagnostic(error, event),
  });
}

async function checkAmbiguousReminderSender(
  tx: Prisma.TransactionClient,
  event: WhatsAppInboundEvent,
  canonical: string,
  snapshot: DispatchSenderSnapshot,
  candidateIds?: readonly string[],
): Promise<boolean> {
  const now = new Date();
  if (!customerWindow(new Date(event.occurredAt), now).open) return false;
  await lockInboundProviderIdentity(tx, event.providerMessageId);
  await lockRecoverySenderRecipient(tx, canonical);
  const [permit] = await tx.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT c.id FROM public."PlatformConfiguration" c
    JOIN whatsapp."WhatsAppPoolSender" s ON s."providerAccountId"=$4
    WHERE c.id=$1 AND c.environment=$2 AND c.key='messaging.sender' AND c.version=$3
      AND s."providerPhoneNumberId"=$5 AND s."verifiedAt"<=$6 FOR SHARE OF c,s`,
    snapshot.rowId,
    snapshot.environment,
    snapshot.version,
    snapshot.providerAccountId,
    event.providerPhoneNumberId,
    now,
  );
  if (!permit) return false;
  if (candidateIds) {
    const current = await readEligibleReplyOwners(tx, event, canonical, now);
    return sameEligibleReplyOwners(candidateIds, current);
  }
  return (await resolveSenderInbound(tx, event, now)).kind === "ambiguous";
}

// Called only after canonical inbound parsing and raw abuse admission. This
// platform reply has no merchant conversation, reservation, grant or usage.
export async function sendRoutingGuidance(
  event: WhatsAppInboundEvent,
  reason: RoutingGuidanceReason,
  {
    database = prisma,
    cache = connectionRedis,
    provider = whatsAppService,
    logger: log = logger,
    choicePrompt,
  }: GuidanceDependencies = {},
): Promise<RoutingGuidanceOutcome> {
  if (event.content.type === "unsupported") {
    logSuppressed(log, event, "UNSUPPORTED");
    return { kind: "suppressed", reason: "UNSUPPORTED" };
  }

  const pooledClarification = reason === "AMBIGUOUS_REMINDER";
  if (pooledClarification && !customerWindow(new Date(event.occurredAt), new Date()).open) {
    logSuppressed(log, event, "WINDOW_CLOSED");
    return { kind: "suppressed", reason: "WINDOW_CLOSED" };
  }

  let sender: Awaited<ReturnType<typeof provider.resolveSender>>;
  let senderSnapshot: DispatchSenderSnapshot;
  try {
    sender = pooledClarification
      ? {
          providerAccountId: event.providerAccountId,
          providerPhoneNumberId: event.providerPhoneNumberId,
        }
      : await provider.resolveSender();
    senderSnapshot = await readDispatchSenderSnapshot();
  } catch (error) {
    logFailure(log, event, "sender-resolution", "SENDER_UNAVAILABLE", error);
    return { kind: "failed", reason: "SENDER_UNAVAILABLE" };
  }
  if (
    (pooledClarification && senderSnapshot.providerAccountId !== sender.providerAccountId) ||
    event.providerAccountId !== sender.providerAccountId ||
    event.providerPhoneNumberId !== sender.providerPhoneNumberId
  ) {
    logSuppressed(log, event, "INVALID_SENDER");
    return { kind: "suppressed", reason: "INVALID_SENDER" };
  }

  const canonical = canonicalWhatsAppSender(event.customerPhone);
  if (!canonical) {
    logSuppressed(log, event, "NO_CONTACT");
    return { kind: "suppressed", reason: "NO_CONTACT" };
  }
  const digest = createHash("sha256")
    .update(event.providerMessageId)
    .digest("hex");
  const key = `moda:${resolveDeploymentEnvironmentName()}:whatsapp:clarification:${digest}`;
  const claim = randomUUID();
  try {
    if ((await cache.set(key, claim, "EX", 86400, "NX")) !== "OK") {
      logSuppressed(log, event, "DUPLICATE");
      return { kind: "suppressed", reason: "DUPLICATE" };
    }
  } catch (error) {
    logFailure(log, event, "redis-admission", "CACHE_UNAVAILABLE", error);
    return { kind: "failed", reason: "CACHE_UNAVAILABLE" };
  }

  let admitted: boolean;
  try {
    // There is no merchant conversation/Shop to use as a final fence. A short
    // PostgreSQL transaction acquires the same canonical recipient lock as STOP.
    admitted = await database.$transaction(
      async (tx) => {
        const permittedSender = pooledClarification
          ? await checkAmbiguousReminderSender(
              tx, event, canonical, senderSnapshot, choicePrompt?.candidateIds,
            )
          : await checkDispatchSender(tx, {
              snapshot: senderSnapshot,
              conversationId: "",
              recipient: event.customerPhone,
              recovery: false,
              expectedSender: sender,
            });
        if (!permittedSender) return false;
        await lockWhatsAppStopRecipient(tx, canonical);
        return !(await hasLocalNoContact(tx, {
          recipient: event.customerPhone,
        }));
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  } catch (error) {
    logFailure(log, event, "database-admission", "DB_ADMISSION_FAILED", error);
    try {
      await cache.eval(RELEASE_GUIDANCE_CLAIM, 1, key, claim);
    } catch (releaseError) {
      logFailure(
        log,
        event,
        "redis-claim-release",
        "CACHE_UNAVAILABLE",
        releaseError,
      );
      return { kind: "failed", reason: "CACHE_UNAVAILABLE" };
    }
    return { kind: "failed", reason: "DB_ADMISSION_FAILED" };
  }
  if (!admitted) {
    logSuppressed(log, event, "NO_CONTACT");
    return { kind: "suppressed", reason: "NO_CONTACT" };
  }

  try {
    const result = await provider.sendWhatsAppText(
      {
        to: event.customerPhone,
        text: choicePrompt?.text ?? routingGuidanceText[reason],
        expectedSender: sender,
      },
      AbortSignal.timeout(
        await readDeliveryTimeout("routingGuidanceSendTimeoutMs"),
      ),
    );
    return choicePrompt
      ? { kind: "sent", providerMessageId: result.providerMessageId }
      : { kind: "sent" };
  } catch (error) {
    // Keep the guard after an ambiguous provider failure: never auto-resend.
    logFailure(log, event, "meta-send", "PROVIDER_SEND_FAILED", error);
    return { kind: "failed", reason: "PROVIDER_SEND_FAILED" };
  }
}
