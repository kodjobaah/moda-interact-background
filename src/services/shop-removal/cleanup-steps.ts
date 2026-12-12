import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { ShopRemovalJob } from "./contracts.js";

export type CleanupLocator =
  | { kind: "r2-object"; bucket: string; key: string }
  | { kind: "queue-job"; queue: string; jobId: string; payloadDigest?: string };

export const DATABASE_PREPARED = "database-prepared";

export function externalCleanupStep(locator: CleanupLocator) {
  const canonical: CleanupLocator =
    locator.kind === "r2-object"
      ? { kind: locator.kind, bucket: locator.bucket, key: locator.key }
      : {
          kind: locator.kind,
          queue: locator.queue,
          jobId: locator.jobId,
          ...(locator.payloadDigest && {
            payloadDigest: locator.payloadDigest,
          }),
        };
  const digest = createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex");
  return { stepKey: `${canonical.kind}:${digest}`, locator: canonical };
}

export function readCleanupLocator(step: {
  stepKey: string;
  locator: Prisma.JsonValue;
}): CleanupLocator {
  const value = step.locator;
  const isText = (field: unknown): field is string =>
    typeof field === "string" &&
    field.length > 0 &&
    field.length <= 1024 &&
    !field.includes("\0");
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const locator: CleanupLocator | null =
      value.kind === "r2-object" &&
      Object.keys(value).length === 3 &&
      isText(value.bucket) &&
      isText(value.key)
        ? { kind: value.kind, bucket: value.bucket, key: value.key }
        : value.kind === "queue-job" &&
            isText(value.queue) &&
            isText(value.jobId) &&
            ((Object.keys(value).length === 3 &&
              value.payloadDigest === undefined) ||
              (Object.keys(value).length === 4 &&
                typeof value.payloadDigest === "string" &&
                /^[a-f0-9]{64}$/.test(value.payloadDigest)))
          ? {
              kind: value.kind,
              queue: value.queue,
              jobId: value.jobId,
              ...(typeof value.payloadDigest === "string" && {
                payloadDigest: value.payloadDigest,
              }),
            }
          : null;
    if (locator && externalCleanupStep(locator).stepKey === step.stepKey)
      return locator;
  }
  throw new Error("Invalid shop removal cleanup locator.");
}

export function cleanupScope(job: ShopRemovalJob) {
  return {
    shopRemovalId: job.shopRemovalId,
    installationGeneration: job.installationGeneration,
  };
}
