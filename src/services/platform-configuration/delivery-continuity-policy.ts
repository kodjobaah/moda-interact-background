/** Default values for a missing row or fields added to existing policies. */
export const DELIVERY_CONTINUITY_KEY = "recovery.deliveryContinuity" as const;

export const DELIVERY_CONTINUITY_LEGACY_DEFAULTS = Object.freeze({
  inboundReplyMaxDelayedRetries: 2,
  inboundReplyRetryDelayMs: 30_000,
  outreachCompositeMediaTimeoutMs: 5_000,
  outreachCompositeMediaMaxBudgetMs: 30_000,
  commerceMcpRequestTimeoutMs: 10_000,
  checkoutPriceReadTimeoutMs: 20_000,
  metaSampleProvisionTimeoutMs: 60_000,
  metaSampleOperationTimeoutMs: 90_000,
  metaTemplateRequestTimeoutMs: 10_000,
  initialOfferSelectionTimeoutMs: 65_000,
  routingGuidanceSendTimeoutMs: 10_000,
  merchantFollowUpOfferTimeoutMs: 30_000,
  recoveryRetryVerificationTimeoutMs: 15_000,
  moderationRequestTimeoutMs: 8_000,
  whatsappSendTimeoutMs: 30_000,
  whatsappMediaFetchTimeoutMs: 30_000,
  speechTranscriptionTimeoutMs: 60_000,
  shopifyTokenRefreshTimeoutMs: 8_000,
  shopifyTokenOperationTimeoutMs: 15_000,
});

export const DELIVERY_CONTINUITY_DEFAULTS = Object.freeze({
  ...DELIVERY_CONTINUITY_LEGACY_DEFAULTS,
  initialPreparationRetryDelayMs: 300_000,
  scheduledFollowUpRetryDelayMs: 300_000,
  aiResponseRetryDelayMs: 30_000,
  scheduledFollowUpRepairBatchSize: 100,
  scheduledFollowUpMinimumQueueDelayMs: 1_000,
});

export type DeliveryContinuityPolicy = Readonly<
  Record<keyof typeof DELIVERY_CONTINUITY_DEFAULTS, number>
>;

// The follow-up interval must cover the existing two-minute funding work lease.
// The page ceiling preserves the existing bounded repair query contract.
export const DELIVERY_CONTINUITY_BOUNDS: Readonly<
  Record<keyof DeliveryContinuityPolicy, readonly [number, number]>
> = Object.freeze({
  initialPreparationRetryDelayMs: [1_000, 86_400_000],
  scheduledFollowUpRetryDelayMs: [120_000, 86_400_000],
  aiResponseRetryDelayMs: [1_000, 86_400_000],
  inboundReplyMaxDelayedRetries: [0, 20],
  inboundReplyRetryDelayMs: [1_000, 86_400_000],
  outreachCompositeMediaTimeoutMs: [1_000, 60_000],
  outreachCompositeMediaMaxBudgetMs: [1_000, 60_000],
  commerceMcpRequestTimeoutMs: [1_000, 120_000],
  checkoutPriceReadTimeoutMs: [1_000, 120_000],
  metaSampleProvisionTimeoutMs: [1_000, 120_000],
  metaSampleOperationTimeoutMs: [1_000, 90_000],
  metaTemplateRequestTimeoutMs: [1_000, 120_000],
  initialOfferSelectionTimeoutMs: [1_000, 120_000],
  routingGuidanceSendTimeoutMs: [1_000, 120_000],
  merchantFollowUpOfferTimeoutMs: [1_000, 120_000],
  recoveryRetryVerificationTimeoutMs: [1_000, 120_000],
  moderationRequestTimeoutMs: [1_000, 60_000],
  whatsappSendTimeoutMs: [1_000, 120_000],
  whatsappMediaFetchTimeoutMs: [1_000, 120_000],
  speechTranscriptionTimeoutMs: [1_000, 120_000],
  shopifyTokenRefreshTimeoutMs: [1_000, 120_000],
  shopifyTokenOperationTimeoutMs: [1_000, 120_000],
  scheduledFollowUpRepairBatchSize: [1, 250],
  scheduledFollowUpMinimumQueueDelayMs: [1, 60_000],
});
