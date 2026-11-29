import type { SqlTransaction } from "../recovery-conversation/recovery-conversation.sql.js";
import {
  isValidRecoveryDeliveryRetryConfig,
  type RecoveryDeliveryRetryConfig,
} from "../../domain/recovery-outreach-retry-policy.js";
import {
  evaluateRecipientRetryWindow,
  type RecipientRetryHistory,
  type RecipientRetryWindow,
} from "../../domain/recovery-recipient-retry-window.js";
import { isCanonicalRecoveryRecipient } from "../checkout-recovery/recovery-recipient-canonicalization.js";
import { recipientMarketingEpisodeSql } from "./recipient-marketing-episode.sql.js";

type Reader = Pick<SqlTransaction, "$queryRawUnsafe">;
type Scope = { intentId: string | null; recipient: string; now: Date };
const unavailable: RecipientRetryWindow = {
  kind: "held",
  reason: "recipient-retry-evidence-unavailable",
};
const busy: RecipientRetryWindow = {
  kind: "held",
  reason: "recipient-retry-busy",
};
type EvidenceRow = RecipientRetryHistory &
  RecoveryDeliveryRetryConfig & {
    missingFailureClock: boolean;
    clearanceEvidenceMessageId: string | null;
    clearanceEvidenceUsageEventId: string | null;
    clearanceEvidenceAdmittedAt: Date | null;
    clearanceEvidenceDeliveredAt: Date | null;
    clearanceFailedMessageIds: string[];
  };
type Clearance = {
  failedMessageIds: string[];
  evidenceMessageId: string;
  evidenceUsageEventId: string;
  admittedAt: Date;
  deliveredAt: Date;
};
type Assessment = {
  window: RecipientRetryWindow;
  clearance?: Clearance | undefined;
};

async function assessRecipientWindow(
  db: Reader,
  input: Scope,
): Promise<Assessment> {
  const recipient = input.recipient.replace(/^\+/, "");
  if (
    !isCanonicalRecoveryRecipient(recipient) ||
    !(
      input.intentId === null || /^[A-Za-z0-9_-]{1,100}$/.test(input.intentId)
    ) ||
    !Number.isFinite(input.now.getTime())
  )
    return { window: unavailable };
  const rows = await db.$queryRawUnsafe<EvidenceRow[]>(
    recipientMarketingEpisodeSql,
    recipient,
    input.intentId,
    input.now,
  );
  const history = rows[0];
  if (rows.length !== 1 || !history || history.missingFailureClock)
    return { window: unavailable };
  let clearance: Clearance | undefined;
  if (
    history.clearanceFailedMessageIds?.length ||
    history.clearanceEvidenceMessageId
  ) {
    const ids = history.clearanceFailedMessageIds;
    const admittedAt = history.clearanceEvidenceAdmittedAt,
      deliveredAt = history.clearanceEvidenceDeliveredAt;
    if (
      !ids?.length ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !id) ||
      !history.clearanceEvidenceMessageId ||
      ids.includes(history.clearanceEvidenceMessageId) ||
      !history.clearanceEvidenceUsageEventId ||
      !admittedAt ||
      !deliveredAt ||
      ![admittedAt, deliveredAt].every(
        (at) => Number.isFinite(at.getTime()) && at <= input.now,
      )
    )
      return { window: unavailable };
    clearance = {
      failedMessageIds: ids,
      evidenceMessageId: history.clearanceEvidenceMessageId,
      evidenceUsageEventId: history.clearanceEvidenceUsageEventId,
      admittedAt,
      deliveredAt,
    };
  }
  // Initial admission is not funded by the delivery-retry budget. Without an
  // active local restriction, the retry configuration cannot gate normal sends.
  if (
    input.intentId === null &&
    history.lastMarketingFailureAt === null &&
    history.storedMarketingNotBeforeAt === null &&
    history.lastMarketingRetryAdmittedAt === null
  )
    return { window: { kind: "ready" }, clearance };
  if (
    !isValidRecoveryDeliveryRetryConfig(history) ||
    (input.intentId !== null && history.recoveryDeliveryMaxRetries === 0)
  )
    return { window: unavailable };
  return {
    window: evaluateRecipientRetryWindow(history, history, input.now),
    clearance,
  };
}

/** Preflight is read-only, even when a closure is possible. The final permit
 * owner must repeat the assessment under the existing recipient lock. */
export async function readRecipientRetryWindow(
  db: Reader,
  input: Scope,
): Promise<RecipientRetryWindow> {
  return (await assessRecipientWindow(db, input)).window;
}

/** Only final provider permit owners may call this in their READ COMMITTED
 * transaction, after Shop/Conversation locks and before the provider permit.
 * Persist exact failed-message closures under the same recipient lock. Use
 * SKIP LOCKED for the FK targets so we never wait on another merchant's
 * message while holding our own owner locks. A rollback removes both closure
 * and any newly written permit. No external calls or cross-shop writes to
 * billing, recovery or message state are performed here. */
export async function lockRecipientRetryWindow(
  tx: Reader,
  input: Scope,
): Promise<RecipientRetryWindow> {
  const recipient = input.recipient.replace(/^\+/, "");
  if (!isCanonicalRecoveryRecipient(recipient)) return unavailable;
  const lock = await tx.$queryRawUnsafe<
    { locked: boolean; isolation: string }[]
  >(
    `
    SELECT pg_try_advisory_xact_lock(hashtextextended('moda:recovery-recipient-retry:v1:'||$1::text,0)) AS locked,
      current_setting('transaction_isolation') AS isolation`,
    recipient,
  );
  if (lock.length !== 1 || lock[0]?.isolation !== "read committed")
    return unavailable;
  if (!lock[0].locked) return busy;
  const scope = { ...input, recipient };
  const assessed = await assessRecipientWindow(tx, scope);
  if (assessed.window.kind !== "ready" || !assessed.clearance)
    return assessed.window;
  const ids = JSON.stringify(assessed.clearance.failedMessageIds);
  const targets = await tx.$queryRawUnsafe<{ id: string }[]>(
    `
    SELECT id FROM whatsapp."ConversationMessage" WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))
    ORDER BY id FOR KEY SHARE SKIP LOCKED`,
    ids,
  );
  if (targets.length !== assessed.clearance.failedMessageIds.length)
    return busy;
  const current = await assessRecipientWindow(tx, scope);
  if (current.window.kind !== "ready") return current.window;
  if (
    !current.clearance ||
    JSON.stringify(current.clearance.failedMessageIds) !== ids ||
    current.clearance.evidenceMessageId !==
      assessed.clearance.evidenceMessageId ||
    current.clearance.evidenceUsageEventId !==
      assessed.clearance.evidenceUsageEventId
  )
    return busy;
  const proof = current.clearance;
  const inserted = await tx.$queryRawUnsafe<{ failedMessageId: string }[]>(
    `
    INSERT INTO whatsapp."RecoveryRecipientMarketingClearance"
      ("failedMessageId","failedAt","evidenceMessageId","evidenceUsageEventId","evidenceAdmittedAt","evidenceDeliveredAt","clearedAt")
    SELECT m.id,m."failedAt" AT TIME ZONE 'UTC',$2,$3,$4::timestamptz,$5::timestamptz,$6::timestamptz
    FROM whatsapp."ConversationMessage" m WHERE m.id IN (SELECT jsonb_array_elements_text($1::jsonb))
      AND m."providerFailureCode"='131049' AND m."failedAt" IS NOT NULL
    RETURNING "failedMessageId"`,
    ids,
    proof.evidenceMessageId,
    proof.evidenceUsageEventId,
    proof.admittedAt,
    proof.deliveredAt,
    input.now,
  );
  if (inserted.length !== proof.failedMessageIds.length)
    throw new Error(
      "Recipient marketing clearance evidence changed before persistence",
    );
  return current.window;
}
