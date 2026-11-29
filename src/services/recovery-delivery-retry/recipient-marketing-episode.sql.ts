/** One snapshot of the recipient's durable evidence. All parameters are bound:
 * canonical digits, optional current retry intent, evaluation time. Clearance
 * is derived from a DIFFERENT, later, verified marketing dispatch and the
 * durable positive status UsageEvent written by WhatsAppProviderStatusService.
 * A short-lived unmatched raw receipt is not a sufficient clearance proof.
 * Existing closure rows cover exact failures, not a recipient-wide time cutoff.
 */
export const recipientMarketingEpisodeSql = `
    WITH candidate AS (
      SELECT NULL::varchar AS "providerFailureCode", NULL::text AS "failedMessageId" WHERE $2::text IS NULL
      UNION ALL
      SELECT i."providerFailureCode", i."failedMessageId"
      FROM commerce."RecoveryOutreachRetryIntent" i
      JOIN commerce."RecoveryOutreachAttempt" a ON a.id=i."failedAttemptId"
      WHERE i.id=$2 AND a.recipient IN ($1::text,'+'||$1::text)
    ), evidence AS MATERIALIZED (
      SELECT m.id AS "messageId", a.id AS "attemptId", r."shopId", a."outboundMessageId",
        m."failedAt" AT TIME ZONE 'UTC' AS "failedAt", m.status, m."providerFailureCode",
        m."sentAt" AT TIME ZONE 'UTC' AS "sentAt", m."deliveredAt" AT TIME ZONE 'UTC' AS "deliveredAt",
        m."readAt" AT TIME ZONE 'UTC' AS "readAt", m."providerMessageId", m."providerDispatchKey",
        m."providerDispatchControlRevision", m."dispatchProviderAccountId", m."dispatchProviderPhoneNumberId",
        m."createdAt" AT TIME ZONE 'UTC' AS "messageCreatedAt",
        failed."notBeforeAt" AS "storedMarketingNotBeforeAt", m."providerDispatchAdmittedAt",
        source."providerFailureCode" AS "retrySourceCode", source."failedMessageId" AS "retrySourceMessageId",
        source.id IS NOT NULL AND ($2::text IS NULL OR a.id<>'retry_'||$2) AS "isRetry",
        a.sequence=1 AND a.trigger='INITIAL' AND m."senderType"='AUTOMATION' AS "isInitial",
        m."senderType"='AUTOMATION' AND a."initiatedBy" IS DISTINCT FROM 'HUMAN' AS "isAutomated",
        CASE WHEN m."senderType"='AUTOMATION' AND a."initiatedBy" IS DISTINCT FROM 'HUMAN'
          AND c.type='RECOVERY' AND (c."shopId" IS NULL OR c."shopId"=r."shopId")
          AND a."outboundMessageId"=m.id AND a."sentAt"=m."sentAt" THEN
          CASE
            WHEN a.sequence=1 AND a.trigger='INITIAL' AND shop.platform='SHOPIFY'
              THEN 'arch040-auto-'||encode(sha256(convert_to(m.id,'UTF8')),'hex')
            WHEN (a.sequence=1 OR (a.sequence>=3 AND predecessor.id IS NOT NULL)) AND a.trigger='INITIAL' AND shop.platform='WOOCOMMERCE'
              THEN 'arch046-woo-initial-'||encode(sha256(convert_to(r."shopId",'UTF8')||decode('00','hex')||convert_to(a.id,'UTF8')),'hex')
            WHEN a.sequence>=3 AND predecessor.id IS NOT NULL AND a.trigger='INITIAL' AND shop.platform='SHOPIFY'
              THEN 'recovery-retry-'||encode(sha256(convert_to(a.id,'UTF8')),'hex')
            WHEN a.sequence>=3 AND predecessor.id IS NOT NULL AND a.trigger='NO_RESPONSE_FOLLOW_UP' AND a."initiatedBy"='AUTOMATION'
              THEN 'recovery-follow-up-retry-'||encode(sha256(convert_to(a.id,'UTF8')),'hex')
            ELSE NULL END
          ELSE NULL END AS "expectedMarketingKey"
      FROM commerce."RecoveryOutreachAttempt" a
      JOIN commerce."CheckoutRecovery" r ON r.id=a."checkoutRecoveryId"
      JOIN commerce."Shop" shop ON shop.id=r."shopId"
      LEFT JOIN billing."UsageEvent" u ON u."idempotencyKey"='recovery-outreach:'||a.id
        AND u."shopId"=r."shopId" AND u.metric='OUTBOUND_AUTOMATED_MESSAGE'
        AND u."sourceType"='OUTBOUND_AUTOMATED_MESSAGE' AND u.quantity=1
      JOIN whatsapp."ConversationMessage" m ON m.id=COALESCE(a."outboundMessageId",u."sourceId")
      JOIN whatsapp."Conversation" c ON c.id=m."conversationId" AND c."checkoutRecoveryId"=r.id
      LEFT JOIN commerce."RecoveryOutreachRetryIntent" failed ON failed."failedAttemptId"=a.id
        AND failed."failedMessageId"=m.id AND failed."providerFailureCode"='131049'
      LEFT JOIN commerce."RecoveryOutreachRetryIntent" source ON a.sequence>=3 AND left(a.id,6)='retry_'
        AND source.id=substr(a.id,7)
      LEFT JOIN commerce."RecoveryOutreachAttempt" predecessor ON predecessor.id=source."failedAttemptId"
        AND predecessor."checkoutRecoveryId"=a."checkoutRecoveryId" AND predecessor.sequence<a.sequence
        AND predecessor.trigger=a.trigger AND predecessor.recipient IN ($1::text,'+'||$1::text)
        AND predecessor."outboundMessageId"=source."failedMessageId"
        AND predecessor."initiatedBy" IS DISTINCT FROM 'HUMAN'
      WHERE a.recipient IN ($1::text,'+'||$1::text) AND m.direction='OUTBOUND'
    ), marketing_failures AS MATERIALIZED (
      SELECT e.* FROM evidence e WHERE e."providerFailureCode"='131049'
        AND (e.status='FAILED' OR e."failedAt" IS NOT NULL)
    ), closed_failures AS (
      SELECT e."messageId" FROM marketing_failures e
      JOIN whatsapp."RecoveryRecipientMarketingClearance" clear ON clear."failedMessageId"=e."messageId"
        AND clear."failedAt"=e."failedAt"
    ), open_failures AS MATERIALIZED (
      SELECT e.* FROM marketing_failures e WHERE NOT EXISTS (
        SELECT 1 FROM closed_failures c WHERE c."messageId"=e."messageId")
    ), episode AS (
      SELECT MIN(LEAST("failedAt","providerDispatchAdmittedAt")) AS "startedAt",
        MAX("failedAt") AS "lastFailureAt", MAX("providerDispatchAdmittedAt") AS "lastFailurePermitAt",
        MAX("storedMarketingNotBeforeAt") AS "storedDueAt",
        COALESCE(BOOL_OR("failedAt" IS NULL),false) AS "missingFailureClock"
      FROM open_failures
    ), positive_delivery AS MATERIALIZED (
      SELECT e.*, d.id AS "evidenceUsageEventId", d."occurredAt" AT TIME ZONE 'UTC' AS "evidenceDeliveredAt"
      FROM evidence e
      JOIN billing."UsageEvent" d ON d."idempotencyKey"='whatsapp-delivered:'||e."messageId"
        AND d."shopId"=e."shopId" AND d.metric='DELIVERED_WHATSAPP_MESSAGE' AND d.quantity=1
        AND d."sourceType"='WHATSAPP_PROVIDER_STATUS' AND d."sourceId"=e."messageId"
        AND d."correctionOfUsageEventId" IS NULL AND d."shopifyReportState"='NOT_APPLICABLE'
      CROSS JOIN LATERAL (SELECT CASE WHEN d."providerResponseSummary" IS JSON OBJECT
        THEN d."providerResponseSummary"::jsonb ELSE NULL END AS summary) receipt
      WHERE e.status IN ('DELIVERED','READ')
        AND e."isAutomated" AND NULLIF(e."providerMessageId",'') IS NOT NULL
        AND NULLIF(e."dispatchProviderAccountId",'') IS NOT NULL AND NULLIF(e."dispatchProviderPhoneNumberId",'') IS NOT NULL
        AND e."providerDispatchAdmittedAt" IS NOT NULL AND e."providerDispatchControlRevision" IS NOT NULL
        AND e."sentAt" IS NOT NULL AND e."sentAt">=date_trunc('second',e."providerDispatchAdmittedAt")
        AND d."occurredAt" AT TIME ZONE 'UTC' >= date_trunc('second',GREATEST(e."sentAt",e."providerDispatchAdmittedAt"))
        AND d."occurredAt" AT TIME ZONE 'UTC' IN (e."deliveredAt",e."readAt")
        AND d."occurredAt" AT TIME ZONE 'UTC' <= $3::timestamptz AND d."createdAt" AT TIME ZONE 'UTC' <= $3::timestamptz
        AND e."providerDispatchAdmittedAt" <= $3::timestamptz AND e."sentAt" <= $3::timestamptz
        AND receipt.summary->>'status' IN ('DELIVERED','READ')
        AND receipt.summary->>'providerAccountId'=e."dispatchProviderAccountId"
        AND receipt.summary->>'providerPhoneNumberId'=e."dispatchProviderPhoneNumberId"
    ), proof AS (
      SELECT p."messageId", p."evidenceUsageEventId", p."providerDispatchAdmittedAt", p."evidenceDeliveredAt"
      FROM positive_delivery p CROSS JOIN episode ep
      JOIN public."BackgroundRuntimeConfig" settings ON settings.id='default'
      WHERE ep."lastFailureAt" IS NOT NULL AND NOT ep."missingFailureClock"
        AND p."failedAt" IS NULL AND p."providerFailureCode" IS NULL
        AND p."providerDispatchKey"=p."expectedMarketingKey"
        AND settings."recoveryDeliveryMarketingRetryDelayMinutes">=1440
        AND p."providerDispatchAdmittedAt">=GREATEST(
          GREATEST(ep."lastFailureAt",ep."lastFailurePermitAt") + make_interval(mins=>settings."recoveryDeliveryMarketingRetryDelayMinutes"),
          ep."storedDueAt")
        -- An admission during this still-open episode is unresolved until
        -- positive evidence or definitive asynchronous non-delivery exists.
        -- Include permits committed even without an attempt->message link.
        AND NOT EXISTS (SELECT 1 FROM evidence competing
          WHERE competing."isAutomated" AND (competing."providerDispatchAdmittedAt">=ep."startedAt" OR (
            competing."providerDispatchAdmittedAt" IS NULL AND competing."providerDispatchKey" IS NOT NULL
            AND competing."messageCreatedAt">=ep."startedAt"))
            AND NOT EXISTS (SELECT 1 FROM positive_delivery positive WHERE positive."messageId"=competing."messageId")
            AND NOT (competing.status='FAILED' AND competing."providerMessageId" IS NOT NULL
              AND competing."failedAt" IS NOT NULL AND competing."deliveredAt" IS NULL AND competing."readAt" IS NULL))
      ORDER BY p."providerDispatchAdmittedAt" DESC,p."messageId" LIMIT 1
    ), covered AS (
      SELECT "messageId" FROM closed_failures
      UNION SELECT f."messageId" FROM open_failures f CROSS JOIN proof
    ), history AS (
      SELECT (SELECT MAX("failedAt") FROM open_failures WHERE NOT EXISTS (SELECT 1 FROM proof)) AS "lastMarketingFailureAt",
        (SELECT MAX("storedMarketingNotBeforeAt") FROM open_failures WHERE NOT EXISTS (SELECT 1 FROM proof)) AS "storedMarketingNotBeforeAt",
        (SELECT COALESCE(BOOL_OR("failedAt" IS NULL),false) FROM open_failures WHERE NOT EXISTS (SELECT 1 FROM proof)) AS "missingFailureClock",
        MAX("providerDispatchAdmittedAt") FILTER (WHERE "isRetry") AS "lastRetryAdmittedAt",
        MAX("providerDispatchAdmittedAt") FILTER (WHERE "isRetry" AND "retrySourceCode"='131049'
          AND NOT EXISTS (SELECT 1 FROM covered c WHERE c."messageId"=e."retrySourceMessageId")) AS "lastMarketingRetryAdmittedAt",
        MAX("providerDispatchAdmittedAt") FILTER (WHERE "isInitial") AS "lastInitialAdmittedAt"
      FROM evidence e
    )
    SELECT CASE WHEN candidate."providerFailureCode"='131049' AND EXISTS (
      SELECT 1 FROM covered c WHERE c."messageId"=candidate."failedMessageId")
      THEN NULL ELSE candidate."providerFailureCode" END AS "providerFailureCode", history.*,
      proof."messageId" AS "clearanceEvidenceMessageId", proof."evidenceUsageEventId" AS "clearanceEvidenceUsageEventId",
      proof."providerDispatchAdmittedAt" AS "clearanceEvidenceAdmittedAt", proof."evidenceDeliveredAt" AS "clearanceEvidenceDeliveredAt",
      CASE WHEN proof."messageId" IS NOT NULL THEN ARRAY(SELECT "messageId" FROM open_failures ORDER BY "messageId") ELSE ARRAY[]::text[] END AS "clearanceFailedMessageIds",
      cfg."recoveryDeliveryTemporaryRetryDelayMinutes", cfg."recoveryDeliveryRateLimitRetryDelayMinutes",
      cfg."recoveryDeliveryMarketingRetryDelayMinutes", cfg."recoveryDeliveryMaxRetries"
    FROM candidate CROSS JOIN history LEFT JOIN proof ON true LEFT JOIN public."BackgroundRuntimeConfig" cfg ON cfg.id='default'`;
