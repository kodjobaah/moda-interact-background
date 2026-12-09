import { RECOVERY_EXECUTION_DEFAULTS } from "./contracts.js";
import {
  DELIVERY_CONTINUITY_DEFAULTS,
  type DeliveryContinuityPolicy,
} from "./delivery-continuity-policy.js";

async function readTimeoutPolicy(): Promise<DeliveryContinuityPolicy> {
  try {
    const { readDeliveryContinuityPolicy } = await import("./consumers.js");
    return await readDeliveryContinuityPolicy();
  } catch {
    return DELIVERY_CONTINUITY_DEFAULTS;
  }
}

export async function readDeliveryTimeout(key: keyof DeliveryContinuityPolicy) {
  return (await readTimeoutPolicy())[key] ?? DELIVERY_CONTINUITY_DEFAULTS[key];
}

export async function readRecoveryImageTimeoutMs() {
  const policy = await readTimeoutPolicy();
  return Math.min(
    policy.outreachCompositeMediaTimeoutMs ??
      DELIVERY_CONTINUITY_DEFAULTS.outreachCompositeMediaTimeoutMs,
    policy.outreachCompositeMediaMaxBudgetMs ??
      DELIVERY_CONTINUITY_DEFAULTS.outreachCompositeMediaMaxBudgetMs,
  );
}

export async function readOutreachRevalidationTimeoutMs() {
  try {
    const { readRecoveryExecutionPolicy } = await import("./consumers.js");
    return (await readRecoveryExecutionPolicy()).outreachRevalidationTimeoutMs;
  } catch {
    return RECOVERY_EXECUTION_DEFAULTS.outreachRevalidationTimeoutMs;
  }
}
