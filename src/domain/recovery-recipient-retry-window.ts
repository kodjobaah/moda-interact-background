import type { RecoveryDeliveryRetryConfig } from "./recovery-outreach-retry-policy.js";

export type RecipientRetryDeferral =
  | "recipient-retry-busy"
  | "recipient-retry-cooldown"
  | "recipient-retry-evidence-unavailable"
  | "initial-funding-deferred";
export const isRecipientRetryDeferral = (
  reason: string,
): reason is RecipientRetryDeferral =>
  reason === "recipient-retry-busy" ||
  reason === "recipient-retry-cooldown" ||
  reason === "recipient-retry-evidence-unavailable" ||
  reason === "initial-funding-deferred";

export type RecipientRetryHistory = {
  providerFailureCode: string | null;
  lastMarketingFailureAt: Date | null;
  storedMarketingNotBeforeAt: Date | null;
  lastRetryAdmittedAt: Date | null;
  lastMarketingRetryAdmittedAt: Date | null;
  lastInitialAdmittedAt: Date | null;
};
export type RecipientRetryWindow =
  | { kind: "ready" }
  | { kind: "held"; reason: RecipientRetryDeferral; notBeforeAt?: Date };
const MINUTE_MS = 60_000;

/** Additional recipient coordination, NOT the per-intent policy/budget gate.
 * Even a PENDING permit with no HTTP receipt counts as an admission. An open
 * restriction is independent of the originating checkout's cancellation.
 * The SQL evidence owner excludes exactly closed marketing failures and
 * their retry-source codes; a positive proof is not a per-intent bypass.
 * Initial and retry permits share spacing when open marketing evidence
 * exists for the recipient. Without that evidence, neither ordinary initial
 * outreach nor temporary retries acquire a marketing cooldown.
 */
export function evaluateRecipientRetryWindow(
  history: RecipientRetryHistory,
  config: RecoveryDeliveryRetryConfig,
  now: Date,
): RecipientRetryWindow {
  const dates = [
    now,
    history.lastMarketingFailureAt,
    history.storedMarketingNotBeforeAt,
    history.lastRetryAdmittedAt,
    history.lastMarketingRetryAdmittedAt,
    history.lastInitialAdmittedAt,
  ];
  const marketing = config.recoveryDeliveryMarketingRetryDelayMinutes;
  if (
    dates.some((date) => date !== null && !Number.isFinite(date.getTime())) ||
    !Number.isSafeInteger(marketing) ||
    marketing < 1440
  )
    return { kind: "held", reason: "recipient-retry-evidence-unavailable" };
  const shifted = (date: Date | null, minutes: number) =>
    date === null ? -Infinity : date.getTime() + minutes * MINUTE_MS;
  const marketingContext =
    history.providerFailureCode === "131049" ||
    history.lastMarketingFailureAt !== null ||
    history.storedMarketingNotBeforeAt !== null ||
    history.lastMarketingRetryAdmittedAt !== null;
  const due = Math.max(
    history.storedMarketingNotBeforeAt?.getTime() ?? -Infinity,
    shifted(history.lastMarketingFailureAt, marketing),
    marketingContext
      ? shifted(history.lastRetryAdmittedAt, marketing)
      : -Infinity,
    marketingContext
      ? shifted(history.lastInitialAdmittedAt, marketing)
      : -Infinity,
    shifted(history.lastMarketingRetryAdmittedAt, marketing),
  );
  if (due === -Infinity || due <= now.getTime()) return { kind: "ready" };
  const notBeforeAt = new Date(due);
  return Number.isFinite(notBeforeAt.getTime())
    ? { kind: "held", reason: "recipient-retry-cooldown", notBeforeAt }
    : { kind: "held", reason: "recipient-retry-evidence-unavailable" };
}

/** Queue re-evaluation is not a provider send. Recheck unresolved evidence in
 * one minute and long holds at most daily so consent/order/expiry changes can
 * terminate work without waiting for an arbitrarily large configured delay. */
export function initialMarketingReconsiderationAt(
  window: Extract<RecipientRetryWindow, { kind: "held" }>,
  now: Date,
): number {
  const at = now.getTime();
  if (!Number.isFinite(at))
    throw new RangeError("Invalid marketing reconsideration clock");
  const due = window.notBeforeAt?.getTime();
  return due !== undefined && Number.isFinite(due) && due > at
    ? Math.min(due, at + 86_400_000)
    : at + 60_000;
}

/** An expected scheduling outcome, never a provider or infrastructure failure.
 * Late permit refusals have only a reason; wake in one minute to reread the
 * durable window. The next preflight can defer to the actual deadline. */
export class InitialMarketingDeferred extends Error {
  readonly dueAtMs: number;
  readonly reason: RecipientRetryDeferral;
  constructor(
    window: Extract<RecipientRetryWindow, { kind: "held" }>,
    now: Date,
  ) {
    super(`Initial marketing outreach deferred: ${window.reason}`);
    this.name = "InitialMarketingDeferred";
    this.reason = window.reason;
    this.dueAtMs = initialMarketingReconsiderationAt(window, now);
  }
}
