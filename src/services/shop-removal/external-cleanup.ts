import {
  DeleteObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import type { Queue } from "bullmq";
import type { CleanupLocator } from "./cleanup-steps.js";

export function knowledgeObjectLocator(
  configuration: { bucket: string; environment: string },
  scope: { shopId: string },
  key: string,
): Extract<CleanupLocator, { kind: "r2-object" }> | null {
  const prefix = `merchant-knowledge/${configuration.environment}/${encodeURIComponent(scope.shopId)}/`;
  if (
    !key.startsWith(prefix) ||
    !/^[A-Za-z0-9_-]+\/source\.[a-z0-9_-]+$/.test(key.slice(prefix.length))
  ) {
    return null;
  }
  return { kind: "r2-object", bucket: configuration.bucket, key };
}

export async function removeKnowledgeObject(
  client: Pick<S3Client, "send">,
  configuration: { bucket: string; environment: string },
  locator: Extract<CleanupLocator, { kind: "r2-object" }>,
  scope: { shopId: string },
  signal: AbortSignal,
): Promise<boolean> {
  if (
    locator.bucket !== configuration.bucket ||
    !knowledgeObjectLocator(configuration, scope, locator.key)
  ) {
    return false;
  }
  return removeVerifiedObject(client, locator, signal);
}

export async function removeVerifiedObject(
  client: Pick<S3Client, "send">,
  locator: Extract<CleanupLocator, { kind: "r2-object" }>,
  signal: AbortSignal,
): Promise<boolean> {
  const object = { Bucket: locator.bucket, Key: locator.key };
  signal.throwIfAborted();
  await client.send(new DeleteObjectCommand(object), { abortSignal: signal });
  try {
    await client.send(new HeadObjectCommand(object), { abortSignal: signal });
    return false;
  } catch (error) {
    if (
      error instanceof Error &&
      "$metadata" in error &&
      (error.$metadata as { httpStatusCode?: number } | undefined)
        ?.httpStatusCode === 404
    )
      return true;
    throw error;
  }
}

export function queuePayloadDigest(name: string, data: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify([name, data]))
    .digest("hex");
}

export async function removeOwnedQueueJob(
  queues: ReadonlyMap<string, Pick<Queue, "getJob">>,
  locator: Extract<CleanupLocator, { kind: "queue-job" }>,
  scope: { shopId: string },
  signal: AbortSignal,
): Promise<boolean> {
  const queue = queues.get(locator.queue);
  if (!queue) return false;

  signal.throwIfAborted();
  const job = await queue.getJob(locator.jobId);
  if (!job) return true;

  const data: unknown = job.data;
  if (locator.payloadDigest) {
    if (queuePayloadDigest(job.name, data) !== locator.payloadDigest)
      return false;
  } else if (
    !data ||
    typeof data !== "object" ||
    !("shopId" in data) ||
    data.shopId !== scope.shopId
  )
    return false;
  if ((await job.getState()) === "active") return false;
  signal.throwIfAborted();
  await job.remove({ removeChildren: false });
  return !(await queue.getJob(locator.jobId));
}
