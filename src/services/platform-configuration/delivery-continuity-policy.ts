/** Operational defaults are used only for a missing PlatformConfiguration row. */
export const DELIVERY_CONTINUITY_KEY = "recovery.deliveryContinuity" as const;

export const DELIVERY_CONTINUITY_DEFAULTS = Object.freeze({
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
  scheduledFollowUpRepairBatchSize: [1, 250],
  scheduledFollowUpMinimumQueueDelayMs: [1, 60_000],
});
