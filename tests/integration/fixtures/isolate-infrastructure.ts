import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { Redis } from "ioredis";
import { afterAll } from "vitest";

const templateUrl = new URL(
  process.env.MODA_INTEGRATION_TEMPLATE_DATABASE_URL!,
);
const redisUrl = new URL(process.env.MODA_INTEGRATION_ISOLATED_REDIS_URL!);
const template = templateUrl.pathname.slice(1);
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

if (
  process.env.MODA_DISPOSABLE_INTEGRATION !== "1" ||
  !loopback.has(templateUrl.hostname) ||
  !loopback.has(redisUrl.hostname) ||
  !/^moda_test_[a-f0-9]{12}$/.test(template) ||
  redisUrl.protocol !== "redis:" ||
  redisUrl.pathname !== ""
) {
  throw new Error(
    "Integration isolation requires the runner's disposable database and Redis",
  );
}

const databaseName = `moda_test_file_${randomUUID().replaceAll("-", "")}`;
const maintenanceUrl = new URL("/postgres", templateUrl);
const databaseUrl = new URL(`/${databaseName}`, templateUrl).href;
const admin = new PrismaClient({ datasourceUrl: maintenanceUrl.href });

try {
  // The runner migrates the template once. Each file gets its own copy of the
  // schema and seed rows, so a preceding suite cannot change fixture defaults.
  await admin.$executeRawUnsafe(
    `CREATE DATABASE "${databaseName}" TEMPLATE "${template}"`,
  );
} catch (error) {
  await admin.$disconnect();
  throw error;
}

afterAll(async () => {
  try {
    // Test modules may leave process-scoped Prisma singletons connected.
    await admin.$executeRawUnsafe(
      `DROP DATABASE "${databaseName}" WITH (FORCE)`,
    );
  } finally {
    await admin.$disconnect();
  }
});

process.env.DATABASE_URL = databaseUrl;
process.env.TEST_DATABASE_URL = databaseUrl;
process.env.REDIS_URL = redisUrl.href;
process.env.TEST_REDIS_URL = redisUrl.href;

const redis = new Redis(redisUrl.href, {
  connectTimeout: 5_000,
  maxRetriesPerRequest: 0,
  retryStrategy: () => null,
});
try {
  // This URL comes from the runner's disposable container, so it is safe to
  // clear completed jobs and global queue keys between serial test files.
  await redis.flushdb();
} finally {
  redis.disconnect();
}
