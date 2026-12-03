export type HumanPollStage =
  | "reconcile-expired-permits"
  | "reconcile-confirmed-follow-ups"
  | "repair-cancelled-claims"
  | "claim-due-human-commands"
  | "dispatch-claimed-commands";

function safeText(value: string, limit: number): string {
  return value
    .replace(
      /\b(?:postgres(?:ql)?|rediss?|https?|amqps?|mysql):\/\/[^\s"'<>]+/gi,
      "[REDACTED_URL]",
    )
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[REDACTED_AUTH]")
    .replace(
      /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{6,}|ghp_[A-Za-z0-9_]{6,}|xox[baprs]-[^\s"']{6,})/gi,
      "[REDACTED_CREDENTIAL]",
    )
    .replace(
      /\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password|passwd|secret|authorization|token)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "[REDACTED]",
    )
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED]")
    .replace(
      /(?<![A-Za-z0-9])\+?\d(?:[\s().-]*\d){6,14}(?![A-Za-z0-9])/g,
      "[REDACTED]",
    )
    .slice(0, limit);
}

/** Retain the provider/Prisma message, bounded code and code locations, not raw
 * Prisma meta/query parameters or arbitrary stack-message lines. */
export function humanPollFailureFields(error: unknown) {
  const source = error instanceof Error ? error : new Error(String(error));
  const code = (key: "code" | "clientVersion") => {
    const value = (source as Error & Record<string, unknown>)[key];
    return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value)
      ? value
      : null;
  };
  const errorType = safeText(source.name, 64);
  const errorMessage = safeText(source.message, 1024);
  const errorStack = safeText(
    (source.stack ?? "")
      .split("\n")
      .filter((line) => /^\s+at\s/.test(line))
      .slice(0, 12)
      .join("\n"),
    2048,
  );
  return {
    errorType,
    errorMessage,
    prismaCode: code("code"),
    prismaClientVersion: code("clientVersion"),
    ...(errorStack ? { errorStack } : {}),
    error: { name: errorType, message: errorMessage },
  };
}
