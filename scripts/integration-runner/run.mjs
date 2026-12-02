import { runWithPostgresStartupRetry } from "../integration-startup-retry.mjs";
import { createDockerScope, RUN_LABEL } from "./docker-scope.mjs";
import { describeError } from "./diagnostics.mjs";
import { dockerCommand, migrationCommand } from "./child-process.mjs";
import { verifyPublishedRedis } from "./readiness.mjs";

export async function runIntegration({
  withInfrastructure,
  prismaSchemaPath,
  repositoryRoot,
  runTests,
  control,
  logger,
  docker = dockerCommand,
  checkRedis = verifyPublishedRedis,
  migrate = migrationCommand(control),
  secrets = new Set(),
  retryDelay = control.retryDelay,
}) {
  let startup = true;
  return runWithPostgresStartupRetry(
    async () => {
      control.throwIfInterrupted();
      startup = true;
      const scope = createDockerScope({ docker, control, logger, secrets });
      logger.info("background.integration.run.started", {
        runId: scope.runId,
        postgresContainer: scope.names.postgres,
        redisContainer: scope.names.redis,
        ownershipLabel: `${RUN_LABEL}=${scope.runId}`,
      });
      let stage = "startup";
      let result;
      let failed = false;
      let originalError;
      try {
        result = await withInfrastructure(
          {
            prismaSchemaPath,
            cwd: repositoryRoot,
            postgres: {
              image: "pgvector/pgvector:pg17",
              containerName: scope.names.postgres,
              runDocker: scope.runDocker,
            },
            redis: {
              containerName: scope.names.redis,
              runDocker: scope.runDocker,
            },
            runCommand: async (...args) => {
              startup = false;
              stage = "migration";
              control.throwIfInterrupted();
              return migrate(...args);
            },
          },
          async ({ environment, redis }) => {
            startup = false;
            stage = "published-redis-readiness";
            control.throwIfInterrupted();
            await checkRedis(redis, control.signal);
            control.throwIfInterrupted();
            stage = "tests";
            return runTests(environment, control.signal);
          },
        );
      } catch (error) {
        failed = true;
        originalError = error;
        logger.error("background.integration.run.failed", {
          runId: scope.runId,
          stage,
          error: describeError(error, [...secrets]),
        });
      }
      const unsuccessful =
        failed ||
        result?.code !== 0 ||
        Boolean(result?.signal) ||
        control.signal.aborted;
      if (!failed && unsuccessful) {
        logger.warn("background.integration.tests.unsuccessful", {
          runId: scope.runId,
          code: result?.code,
          signal: result?.signal,
        });
      }
      const cleanupFailures = await scope.cleanup({ diagnose: unsuccessful });
      if (cleanupFailures.length) {
        // Do not retry a startup with unresolved resources. Keep the primary
        // exception or failed Vitest exit code, not an unrelated cleanup error.
        startup = false;
        if (failed)
          throw new AggregateError(
            [originalError, ...cleanupFailures],
            "Integration run and cleanup failed",
            { cause: originalError },
          );
        if (!unsuccessful)
          throw new AggregateError(
            cleanupFailures,
            "Integration container cleanup failed",
          );
      }
      if (failed) throw originalError;
      logger.info("background.integration.run.completed", {
        runId: scope.runId,
        code: result?.code,
        signal: result?.signal,
        cleanupSucceeded: cleanupFailures.length === 0,
      });
      return result;
    },
    logger,
    retryDelay,
    {
      canRetry: () => startup && !control.signal.aborted,
    },
  );
}
