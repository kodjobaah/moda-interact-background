import { afterEach, describe, expect, it, vi } from "vitest";
import { humanPollFailureFields } from "../../../../src/services/recovery-conversation/human-dispatcher-poll-diagnostics.js";

const sharedLogger = vi.hoisted(() => {
  const logger = {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
});
vi.mock(
  "@modainteract/moda-interact-shared/logging",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@modainteract/moda-interact-shared/logging")
    >()),
    createLogger: vi.fn(() => sharedLogger),
  }),
);
vi.mock("../../../../src/lib/db.js", () => ({ default: {} }));
vi.mock("../../../../src/lib/redis.js", () => ({
  connectionRedis: { eval: vi.fn() },
}));

import {
  HumanCommandDispatcherService,
  type HumanDispatcherDependencies,
} from "../../../../src/services/recovery-conversation/human-command-dispatcher.service.js";

function harness() {
  const repairCancelledClaims = vi.fn(async () => 0);
  const claimDueHumanCommands = vi.fn(async () => []);
  const dispatcher = new HumanCommandDispatcherService({
    commands: { claimDueHumanCommands },
    followUpCancellations: { repairCancelledClaims },
    now: () => new Date(),
  } as unknown as HumanDispatcherDependencies);
  const expired = vi
    .spyOn(dispatcher, "reconcileExpiredPermits")
    .mockResolvedValue(undefined);
  const confirmed = vi
    .spyOn(dispatcher, "reconcileConfirmedFollowUps")
    .mockResolvedValue(undefined);
  return {
    dispatcher,
    stages: [expired, confirmed, repairCancelledClaims, claimDueHumanCommands],
  };
}

const stages = [
  "reconcile-expired-permits",
  "reconcile-confirmed-follow-ups",
  "repair-cancelled-claims",
  "claim-due-human-commands",
] as const;

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("human dispatcher poll diagnostics", () => {
  it.each(stages)(
    "identifies %s, propagates the error, and allows a later poll",
    async (stage) => {
      const { dispatcher, stages: operations } = harness();
      const failedIndex = stages.indexOf(stage);
      const error = Object.assign(
        new Error("Transaction already closed: committed transaction"),
        {
          name: "PrismaClientKnownRequestError",
          code: "P2028",
          clientVersion: "6.19.3",
        },
      );
      try {
        operations[failedIndex]!.mockRejectedValueOnce(error);
        await expect(dispatcher.poll()).rejects.toBe(error);
        expect(sharedLogger.error).toHaveBeenCalledExactlyOnceWith(
          "arch040.human_dispatcher.poll_failed",
          expect.objectContaining({
            stage,
            prismaCode: "P2028",
            prismaClientVersion: "6.19.3",
            errorMessage: error.message,
          }),
        );
        for (const operation of operations.slice(failedIndex + 1)) {
          expect(operation).not.toHaveBeenCalled();
        }
        await expect(dispatcher.poll()).resolves.toBeUndefined();
        for (const [index, operation] of operations.entries()) {
          expect(operation).toHaveBeenCalledTimes(index <= failedIndex ? 2 : 1);
        }
      } finally {
        await dispatcher.close();
      }
    },
  );

  it("keeps the scheduled polling loop alive after a failure without duplicate error logs", async () => {
    vi.useFakeTimers();
    const { dispatcher, stages: operations } = harness();
    operations[0]!.mockRejectedValueOnce(new Error("closed transaction"));
    try {
      dispatcher.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(sharedLogger.error).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(operations[0]).toHaveBeenCalledTimes(2);
      expect(operations.at(-1)).toHaveBeenCalledOnce();
      expect(sharedLogger.error).toHaveBeenCalledTimes(1);
    } finally {
      await dispatcher.close();
    }
  });

  it("preserves bounded database diagnostics while redacting secrets and customer details", () => {
    const error = Object.assign(
      new Error(
        "Transaction closed; postgres://user:secret@host/db token=abc123 email@example.test +447123456789",
      ),
      { code: "P2028", clientVersion: "6.19.3" },
    );
    error.stack = `${error.message}\n    at poll (/srv/worker.js:42:1)\n    at query (https://example.test/private?token=abc123)`;
    const fields = humanPollFailureFields(error);
    expect(fields.errorMessage).toContain("Transaction closed");
    expect(fields.errorStack).toContain("/srv/worker.js:42:1");
    expect(fields.prismaCode).toBe("P2028");
    const serialized = JSON.stringify(fields);
    for (const sensitive of [
      "abc123",
      "user:secret",
      "email@example.test",
      "447123456789",
      "private?",
    ]) {
      expect(serialized).not.toContain(sensitive);
    }
  });
});
