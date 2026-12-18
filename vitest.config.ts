import "dotenv/config";
import { configDefaults, defineConfig } from "vitest/config";

const disposableIntegrationEnabled =
  process.env.MODA_DISPOSABLE_INTEGRATION === "1";

// Unit tests may import the Redis client even when they mock its callers.
// Provide the same local-only default as CI unless an environment was supplied.
if (!disposableIntegrationEnabled) {
  process.env.REDIS_URL ??= "redis://localhost:6379";
}

export default defineConfig({
  test: {
    environment: "node",
    // Local .env files may target production. Unit fixtures must use the
    // test deployment identity, including policies captured at module import.
    // Disposable integration runs retain their explicitly configured identity.
    ...(!disposableIntegrationEnabled
      ? { env: { DEPLOYMENT_ENVIRONMENT_NAME: "test" } }
      : {}),
    // The installed Shared runner normally loads through Node as an external
    // dependency. For disposable integration tests, transform it through
    // Vitest so mocks of its @langchain/openrouter constructor are effective.
    // Without this, the real SDK can bypass the test-only loopback baseURL.
    ...(disposableIntegrationEnabled
      ? {
          // Files share the disposable Redis server and run serially. Tests
          // within a file can still exercise worker concurrency.
          fileParallelism: false,
          ...(process.env.MODA_INTEGRATION_TEMPLATE_DATABASE_URL
            ? {
                setupFiles: [
                  "tests/integration/fixtures/isolate-infrastructure.ts",
                ],
              }
            : {}),
          // Integration fixtures perform real PostgreSQL I/O. Preserve explicit
          // per-test deadlines while avoiding the unit-test default of 5 seconds.
          testTimeout: 60_000,
          server: { deps: { inline: ["@modainteract/moda-interact-shared"] } },
        }
      : {}),
    include: ["tests/**/*.{test,spec}.ts", "src/**/*.{test,spec}.ts"],
    exclude: disposableIntegrationEnabled
      ? configDefaults.exclude
      : [...configDefaults.exclude, "tests/integration/**"],
  },
});
