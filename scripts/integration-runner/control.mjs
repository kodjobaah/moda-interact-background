import { setTimeout as sleep } from "node:timers/promises";

export function createRunControl(logger, emitter = process) {
  const controller = new AbortController();
  let receivedSignal = null;
  const handlers = new Map();
  for (const name of ["SIGINT", "SIGTERM"]) {
    const handler = () => {
      if (receivedSignal) return;
      receivedSignal = name;
      const error = new Error(`Integration run interrupted by ${name}`);
      error.code = "INTEGRATION_INTERRUPTED";
      controller.abort(error);
      logger.warn("background.integration.interrupted", { signal: name });
    };
    handlers.set(name, handler);
    emitter.on(name, handler);
  }
  return {
    signal: controller.signal,
    get receivedSignal() {
      return receivedSignal;
    },
    get exitCode() {
      return receivedSignal === "SIGINT"
        ? 130
        : receivedSignal === "SIGTERM"
          ? 143
          : null;
    },
    throwIfInterrupted: () => controller.signal.throwIfAborted(),
    retryDelay: () => sleep(2_000, undefined, { signal: controller.signal }),
    dispose() {
      for (const [name, handler] of handlers)
        emitter.removeListener(name, handler);
    },
  };
}
