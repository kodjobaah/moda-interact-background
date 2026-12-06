import { createHash } from "node:crypto";
import type { Queue } from "bullmq";
import { expect, it, vi } from "vitest";
import {
  WebhookReplay,
  whatsappWebhookReplayQueue,
} from "../../../src/events/webhook-replay.js";

it("replays only matching WhatsApp jobs within the existing inbound retry budget", async () => {
  const received = {
    schemaVersion: 1,
    provider: "whatsapp",
    providerAccountId: "waba-1",
    providerPhoneNumberId: "phone-1",
    providerMessageId: "wamid-inbound",
    customerPhone: "15555550123",
    contextMessageId: null,
    occurredAt: "2026-08-31T02:40:00.000Z",
    content: { type: "text", text: "Hello" },
  };
  const status = {
    schemaVersion: 3,
    providerAccountId: "waba-1",
    providerPhoneNumberId: "phone-1",
    providerMessageId: "wamid-outbound",
    status: "DELIVERED",
    occurredAt: received.occurredAt,
  };
  const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const finished = {
    opts: { attempts: 3, removeOnFail: 5000 },
    attemptsMade: 3,
    attemptsStarted: 3,
  };
  const inboundJob = {
    ...finished,
    name: "message-received",
    id: `wa-${hash(received.providerMessageId)}`,
    data: received,
  };
  const statusJob = {
    ...finished,
    name: "message-status",
    id: `ws-${hash("waba-1:phone-1:wamid-outbound:DELIVERED").slice(0, 61)}`,
    data: status,
  };
  const inboundRetry = vi.fn();
  const statusRetry = vi.fn();
  const getJob = vi.fn(async (id: string) =>
    id === inboundJob.id
      ? { ...inboundJob, getState: async () => "failed", retry: inboundRetry }
      : { ...statusJob, getState: async () => "failed", retry: statusRetry },
  );
  const getJobs = vi
    .fn()
    .mockResolvedValue([
      { ...statusJob, id: "wrong-id" },
      { ...statusJob, name: "process-conversation-turn" },
      { ...inboundJob, attemptsStarted: 4 },
      inboundJob,
      statusJob,
    ]);
  const queue = {
    name: whatsappWebhookReplayQueue,
    getJobs,
    getJob,
  } as unknown as Pick<Queue<unknown>, "name" | "getJob" | "getJobs">;
  const replay = new WebhookReplay([queue], { info: vi.fn(), error: vi.fn() });
  await replay.runPage(20, 0);
  expect(getJob).toHaveBeenCalledExactlyOnceWith(statusJob.id);
  expect(statusRetry).toHaveBeenCalledExactlyOnceWith("failed");
  expect(inboundRetry).not.toHaveBeenCalled();

  getJob.mockClear();
  await replay.runPage(20, 2);
  expect(getJob.mock.calls).toEqual([[inboundJob.id], [statusJob.id]]);
  expect(inboundRetry).toHaveBeenCalledExactlyOnceWith("failed");
});
