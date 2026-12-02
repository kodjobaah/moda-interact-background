import { randomUUID } from "node:crypto";
import { describeError, isMissingContainer, safeText } from "./diagnostics.mjs";

export const RUN_LABEL = "com.modainteract.integration.run-id";
const STATE_FORMAT =
  '{"id":{{json .Id}},"owner":{{json (index .Config.Labels "' +
  RUN_LABEL +
  '")}},"status":{{json .State.Status}},"exitCode":{{json .State.ExitCode}},"oomKilled":{{json .State.OOMKilled}},"startedAt":{{json .State.StartedAt}},"finishedAt":{{json .State.FinishedAt}}}';

export function createDockerScope({
  docker,
  control,
  logger,
  runId = randomUUID().replaceAll("-", ""),
  secrets = new Set(),
}) {
  const names = {
    postgres: `moda-test-postgres-${runId}`,
    redis: `moda-test-redis-${runId}`,
  };
  const attempted = new Set();
  const allowedNames = new Set(Object.values(names));
  const report = (error) => describeError(error, [...secrets]);

  async function inspect(name) {
    try {
      const result = await docker([
        "inspect",
        "--type",
        "container",
        "--format",
        STATE_FORMAT,
        name,
      ]);
      const state = JSON.parse(result.stdout);
      if (state.owner !== runId || !/^[a-f0-9]{64}$/.test(state.id)) {
        throw new Error(
          `Refusing cleanup: container ${name} does not belong to integration run ${runId}`,
        );
      }
      return state;
    } catch (error) {
      if (isMissingContainer(error)) return null;
      throw error;
    }
  }

  async function diagnostics(name, state) {
    if (!state) return;
    const { id, status, exitCode, oomKilled, startedAt, finishedAt } = state;
    logger.warn("background.integration.container.state", {
      runId,
      containerName: name,
      containerId: id,
      status,
      exitCode,
      oomKilled,
      startedAt,
      finishedAt,
    });
    // Tail only the owned disposable container. Never log its inspect env.
    try {
      const result = await docker(["logs", "--tail", "20", id], {
        timeout: 5_000,
      });
      logger.warn("background.integration.container.tail", {
        runId,
        containerName: name,
        stdout: safeText(result.stdout, [...secrets]),
        stderr: safeText(result.stderr, [...secrets]),
      });
    } catch (error) {
      logger.warn("background.integration.container.diagnostics_failed", {
        runId,
        containerName: name,
        error: report(error),
      });
    }
  }

  async function runDocker(args, options) {
    // Shared clears its local state here; the enclosing scope owns actual
    // deletion, even if Shared's cleanup swallows a Docker exception.
    if (args[0] === "rm") {
      if (!allowedNames.has(args.at(-1)))
        throw new Error("Unexpected disposable cleanup target");
      return { stdout: "", stderr: "" };
    }
    control.throwIfInterrupted();
    let command = args;
    if (args[0] === "run") {
      const name = args[args.indexOf("--name") + 1];
      if (!allowedNames.has(name) || attempted.has(name))
        throw new Error("Unexpected disposable startup target");
      attempted.add(name); // Includes ambiguous failures after Docker created it.
      for (const arg of args) {
        if (arg.startsWith("POSTGRES_PASSWORD="))
          secrets.add(arg.slice("POSTGRES_PASSWORD=".length));
      }
      command = ["run", "--label", `${RUN_LABEL}=${runId}`, ...args.slice(1)];
      // Do not expose disposable databases to the LAN.
      const published = command.indexOf("--publish");
      if (published !== -1 && /^0:(5432|6379)$/.test(command[published + 1])) {
        command[published + 1] =
          `127.0.0.1::${command[published + 1].split(":")[1]}`;
      }
    } else if (args[0] === "exec" && args[2] === "pg_isready") {
      // Avoid accepting the temporary Unix-socket server during initdb.
      command = [...args.slice(0, 3), "--host", "127.0.0.1", ...args.slice(3)];
    }
    // Do not kill an in-flight `docker run`: wait for its bounded command
    // result, then inspect and clean up even on failure or interruption.
    const result = await docker(command, options);
    control.throwIfInterrupted();
    return result;
  }

  async function cleanup({ diagnose = false } = {}) {
    const failures = [];
    // Reverse creation order; continue even when one cleanup fails.
    for (const name of [...attempted].reverse()) {
      let state;
      try {
        state = await inspect(name);
        if (!state) continue;
        if (diagnose) await diagnostics(name, state);
        try {
          await docker(["rm", "--force", "--volumes", state.id]);
        } catch (error) {
          // A concurrent removal is harmless only if absence is verified.
          let remaining;
          try {
            remaining = await inspect(name);
          } catch (verificationError) {
            throw new AggregateError(
              [error, verificationError],
              "Container removal and verification failed",
              { cause: error },
            );
          }
          if (remaining) throw error;
        }
        if (await inspect(name))
          throw new Error(
            `Owned container still exists after removal: ${name}`,
          );
        logger.info("background.integration.container.cleaned", {
          runId,
          containerName: name,
        });
      } catch (error) {
        failures.push(error);
        logger.error("background.integration.container.cleanup_failed", {
          runId,
          containerName: name,
          error: report(error),
        });
        if (!diagnose && state) await diagnostics(name, state);
      }
    }
    return failures;
  }

  return { runId, names, runDocker, cleanup };
}
