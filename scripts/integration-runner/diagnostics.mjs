// Never include command arguments, a full Docker inspect object, or environment
// variables in diagnostics. Docker errors can echo POSTGRES_PASSWORD arguments.
export function safeText(value, secrets = [], limit = 2_000) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (secret) text = text.replaceAll(secret, "[REDACTED]");
  }
  text = text
    .replace(
      /\b(?:postgres(?:ql)?|rediss?|https?):\/\/[^\s"'<>]+/gi,
      "[REDACTED_URL]",
    )
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [REDACTED]")
    .replace(
      /\b([\w-]*(?:password|secret|token|api[_-]?key))\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1=[REDACTED]",
    );
  return text.length <= limit
    ? text
    : `${text.slice(0, limit - 15)}...[truncated]`;
}

export function describeError(error, secrets = [], depth = 0) {
  const result = {
    name: safeText(error?.name ?? "Error", secrets, 80),
    message: safeText(error?.message ?? error, secrets),
  };
  if (typeof error?.code === "string" || typeof error?.code === "number") {
    result.code = safeText(error.code, secrets, 80);
  }
  if (error?.signal) result.signal = safeText(error.signal, secrets, 40);
  if (error?.stdout) result.stdout = safeText(error.stdout, secrets);
  if (error?.stderr) result.stderr = safeText(error.stderr, secrets);
  if (depth < 2 && error instanceof AggregateError) {
    result.errors = error.errors
      .slice(0, 4)
      .map((entry) => describeError(entry, secrets, depth + 1));
  } else if (depth < 2 && error?.cause) {
    result.cause = describeError(error.cause, secrets, depth + 1);
  }
  return result;
}

export function isMissingContainer(error) {
  // A daemon/transport error is NOT evidence that a container is absent.
  return /(?:^|\n)Error(?: response from daemon)?: No such (?:object|container):/i.test(
    String(error?.stderr ?? ""),
  );
}
