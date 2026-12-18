import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { withDisposableIntegrationInfrastructure } from "@modainteract/moda-interact-shared/testing/node";
import { createLogger } from "@modainteract/moda-interact-shared/logging";
import { createRunControl } from "./integration-runner/control.mjs";
import { runManagedChild } from "./integration-runner/child-process.mjs";
import { runIntegration } from "./integration-runner/run.mjs";
import { describeError } from "./integration-runner/diagnostics.mjs";
import { localPrismaCliPath } from "./integration-prisma-path.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const prismaSchemaPath = path.join(
  repositoryRoot,
  "database",
  "prisma",
  "schema.prisma",
);
const vitestBinary = path.join(
  repositoryRoot,
  "node_modules",
  "vitest",
  "vitest.mjs",
);
const defaultTests = [
  "tests/integration/background-runtime-lease-cadence.concurrency.integration.test.ts",
  "tests/integration/translation-batch-assembly.concurrency.integration.test.ts",
  "tests/integration/bullmq-telemetry.integration.test.ts",
  "tests/integration/conversation-turn-scheduling.integration.test.ts",
  "tests/integration/translation-enum-bindings.integration.test.ts",
];
const selectedTests = process.argv.slice(2);

function runVitest(environment, signal) {
  return runManagedChild(
    process.execPath,
    [
      vitestBinary,
      "run",
      ...(selectedTests.length > 0 ? selectedTests : defaultTests),
    ],
    {
      cwd: repositoryRoot,
      // The disposable environment always wins over developer/deployment values.
      env: {
        ...process.env,
        ...environment,
        DEPLOYMENT_ENVIRONMENT_NAME: "test",
        MODA_DISPOSABLE_INTEGRATION: "1",
        MODA_INTEGRATION_TEMPLATE_DATABASE_URL: environment.TEST_DATABASE_URL,
        MODA_INTEGRATION_ISOLATED_REDIS_URL: environment.TEST_REDIS_URL,
      },
      signal,
    },
  );
}

const integrationLogger = createLogger({
  serviceName: "moda-background-integration-test-runner",
  environment: "test",
});

// Shared's disposable runner spawns the Prisma CLI directly. Ensure direct
// `node scripts/test-integration.mjs` has the same local CLI resolution as npm
// scripts; a missing dependency is logged and rethrown, never swallowed.
try {
  process.env.PATH = localPrismaCliPath(repositoryRoot);
} catch (error) {
  integrationLogger.error("background.integration.prisma_cli_unavailable", {
    errorName: error instanceof Error ? error.name : "UnknownError",
    action: "install_local_dev_dependencies",
  });
  throw error;
}

// Install before starting infrastructure, not only once Vitest is running.
const control = createRunControl(integrationLogger);
const secrets = new Set(
  Object.entries(process.env)
    .filter(
      ([key, value]) =>
        /password|secret|token|api[_-]?key|database_url|redis_url/i.test(key) &&
        value?.length >= 8,
    )
    .map(([, value]) => value),
);
try {
  const result = await runIntegration({
    withInfrastructure: withDisposableIntegrationInfrastructure,
    prismaSchemaPath,
    repositoryRoot,
    runTests: runVitest,
    control,
    logger: integrationLogger,
    secrets,
  });
  process.exitCode =
    control.exitCode ??
    (result.signal
      ? 128 + (constants.signals[result.signal] ?? 1)
      : (result.code ?? 1));
} catch (error) {
  integrationLogger.error("background.integration.failed", {
    error: describeError(error, [...secrets]),
  });
  process.exitCode = control.exitCode ?? 1;
} finally {
  control.dispose();
}
