import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { withDisposableIntegrationInfrastructure } from "@modainteract/moda-interact-shared/testing/node";
import { createRunControl } from "./control.mjs";
import { RUN_LABEL } from "./docker-scope.mjs";
import { runIntegration } from "./run.mjs";

const success = { code: 0, signal: null };
const output = (stdout = "", stderr = "") => ({ stdout, stderr });
const missing = () =>
  Object.assign(new Error("Docker inspect failed"), {
    stderr: "Error: No such object: test container",
  });
const foreign = { id: "f".repeat(64), owner: "another-run", status: "running" };

function fixture(t, hooks = {}) {
  const containers = new Map([["unrelated-postgres", foreign]]);
  const calls = [];
  const events = [];
  const emitter = new EventEmitter();
  const logger = Object.fromEntries(
    ["info", "warn", "error"].map((level) => [
      level,
      (event, data) => events.push({ level, event, data }),
    ]),
  );
  const control = createRunControl(logger, emitter);
  t.after(() => control.dispose());
  let nextId = 0;
  let testRuns = 0;
  let migrations = 0;
  let redisChecks = 0;
  let password;
  const docker = async (args) => {
    calls.push(args);
    const name = args.at(-1);
    switch (args[0]) {
      case "run": {
        const containerName = args[args.indexOf("--name") + 1];
        const owner = args[args.indexOf("--label") + 1].split("=")[1];
        assert.equal(
          args[args.indexOf("--label") + 1],
          `${RUN_LABEL}=${owner}`,
        );
        assert.match(
          args[args.indexOf("--publish") + 1],
          /^127\.0\.0\.1::(5432|6379)$/,
        );
        if (containerName.includes("postgres")) {
          password = args
            .find((arg) => arg.startsWith("POSTGRES_PASSWORD="))
            .split("=")[1];
        }
        const state = {
          id: (++nextId).toString(16).padStart(64, "0"),
          owner,
          status: "running",
          exitCode: 0,
          oomKilled: false,
        };
        containers.set(containerName, state);
        await hooks.onRun?.({ containerName, state, emitter });
        return output(state.id);
      }
      case "port":
        return output(`127.0.0.1:${args[2] === "5432/tcp" ? 32770 : 32771}`);
      case "exec":
        if (args[2] === "pg_isready") {
          assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
          return hooks.pgReady?.(args[1]) ?? output("accepting connections");
        }
        return output("PONG");
      case "inspect": {
        await hooks.onInspect?.(name);
        const state = containers.get(name);
        if (!state) throw missing();
        return output(JSON.stringify(state));
      }
      case "logs":
        assert.equal(args[1], "--tail");
        assert.equal(args[2], "20");
        return output(
          `test database password=${password}\npostgresql://test:${password}@localhost/test`,
        );
      case "rm": {
        const entry = [...containers.entries()].find(
          ([, state]) => state.id === name,
        );
        assert.ok(
          entry,
          "removal must use inspected ID, not an unverified name",
        );
        assert.notEqual(entry[0], "unrelated-postgres");
        await hooks.onRemove?.(entry[0]);
        containers.delete(entry[0]);
        return output(name);
      }
      default:
        assert.fail(`Unexpected Docker command ${args[0]}`);
    }
  };
  const run = () =>
    runIntegration({
      withInfrastructure: (options, callback) =>
        withDisposableIntegrationInfrastructure(
          {
            ...options,
            postgres: {
              ...options.postgres,
              startupTimeoutMs: hooks.pgReady ? 100 : 1_000,
              pollIntervalMs: 1,
            },
          },
          callback,
        ),
      prismaSchemaPath: "schema.prisma",
      repositoryRoot: process.cwd(),
      docker,
      control,
      logger,
      retryDelay: async () => {},
      migrate: async (_command, _args, options) => {
        migrations++;
        assert.match(options.env.DATABASE_URL, /@127\.0\.0\.1:32770\//);
        control.throwIfInterrupted();
        return hooks.migrate?.(emitter) ?? output();
      },
      checkRedis: async (redis) => {
        redisChecks++;
        assert.equal(redis.port, 32771);
        return hooks.checkRedis?.() ?? undefined;
      },
      runTests: async (environment) => {
        testRuns++;
        assert.equal(environment.DATABASE_URL, environment.TEST_DATABASE_URL);
        assert.equal(environment.REDIS_URL, "redis://127.0.0.1:32771");
        return hooks.runTests?.(emitter) ?? success;
      },
    });
  return {
    run,
    containers,
    calls,
    events,
    control,
    emitter,
    get testRuns() {
      return testRuns;
    },
    get migrations() {
      return migrations;
    },
    get redisChecks() {
      return redisChecks;
    },
    get password() {
      return password;
    },
  };
}

function assertClean(f) {
  assert.deepEqual([...f.containers], [["unrelated-postgres", foreign]]);
}

test("uses Shared startup and migration, then verifies and removes only owned containers", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.run(), success);
  assert.equal(f.testRuns, 1);
  assert.equal(f.migrations, 1);
  assert.equal(f.redisChecks, 1);
  assertClean(f);
  assert.deepEqual(
    f.calls.filter((args) => args[0] === "rm").map((args) => args.at(-1)),
    ["2".padStart(64, "0"), "1".padStart(64, "0")],
  );
  assert.equal(f.calls.filter((args) => args[0] === "logs").length, 0);
});

test("partial Redis startup failure cleans both containers and preserves the original cause", async (t) => {
  const failure = new Error("Redis daemon failed after creation");
  const f = fixture(t, {
    onRun: ({ containerName }) => {
      if (containerName.includes("redis")) throw failure;
    },
  });
  await assert.rejects(f.run(), (error) => error.cause === failure);
  assert.equal(f.testRuns, 0);
  assertClean(f);
  assert.equal(f.calls.filter((args) => args[0] === "logs").length, 2);
  assert.ok(!JSON.stringify(f.events).includes(f.password));
});

test("foreign container with the expected name is never deleted", async (t) => {
  const failure = new Error("Docker name collision");
  const f = fixture(t, {
    onRun: ({ state }) => {
      state.owner = "foreign-owner";
      throw failure;
    },
  });
  await assert.rejects(
    f.run(),
    (error) => error instanceof AggregateError && error.cause.cause === failure,
  );
  assert.equal(f.calls.filter((args) => args[0] === "rm").length, 0);
  assert.equal(f.containers.size, 2);
});

test("cleanup failure makes successful application tests an unsuccessful infrastructure run", async (t) => {
  const failure = new Error("Docker removal failed");
  const f = fixture(t, {
    onRemove: (name) => {
      if (name.includes("redis")) throw failure;
    },
  });
  await assert.rejects(
    f.run(),
    (error) =>
      error instanceof AggregateError && error.errors.includes(failure),
  );
  assert.equal(f.testRuns, 1);
  assert.equal(f.containers.size, 2);
  assert.ok([...f.containers.keys()].some((name) => name.includes("redis")));
});

test("failed Vitest exit code is retained even if cleanup fails; no application retry", async (t) => {
  const f = fixture(t, {
    runTests: () => ({ code: 7, signal: null }),
    onRemove: () => {
      throw new Error("Docker removal failed");
    },
  });
  assert.deepEqual(await f.run(), { code: 7, signal: null });
  assert.equal(f.testRuns, 1);
  assert.equal(
    f.events.filter(({ event }) => event.endsWith("cleanup_failed")).length,
    2,
  );
});

test("daemon failure during inspection is not treated as successful cleanup", async (t) => {
  const f = fixture(t, {
    onInspect: () => {
      throw Object.assign(new Error("Docker unavailable"), {
        stderr: "Cannot connect to the Docker daemon",
      });
    },
  });
  await assert.rejects(f.run(), /Integration container cleanup failed/);
  assert.equal(f.calls.filter((args) => args[0] === "rm").length, 0);
});

test("SIGINT during container creation prevents migrations and tests, then cleans up", async (t) => {
  const f = fixture(t, { onRun: ({ emitter }) => emitter.emit("SIGINT") });
  await assert.rejects(f.run(), /interrupted by SIGINT/);
  assert.equal(f.control.exitCode, 130);
  assert.equal(f.migrations, 0);
  assert.equal(f.testRuns, 0);
  assertClean(f);
});

test("SIGTERM before startup does not create a container", async (t) => {
  const f = fixture(t);
  f.emitter.emit("SIGTERM");
  await assert.rejects(f.run(), /interrupted by SIGTERM/);
  assert.equal(f.control.exitCode, 143);
  assert.equal(f.calls.length, 0);
  assertClean(f);
});

test("interruption during migration still cleans up and never starts tests", async (t) => {
  const f = fixture(t, {
    migrate: (emitter) => {
      emitter.emit("SIGTERM");
      throw new Error("migration interrupted");
    },
  });
  await assert.rejects(f.run(), /migration interrupted/);
  assert.equal(f.control.exitCode, 143);
  assert.equal(f.testRuns, 0);
  assertClean(f);
});

test("published Redis failure is distinct from a test failure and is not retried", async (t) => {
  const failure = new Error("Published Redis PING timed out");
  const f = fixture(t, {
    checkRedis: () => {
      throw failure;
    },
  });
  await assert.rejects(f.run(), (error) => error === failure);
  assert.equal(f.testRuns, 0);
  assert.equal(f.migrations, 1);
  assertClean(f);
});

test("only readiness startup is retried, with fresh ownership after verified cleanup", async (t) => {
  let firstName;
  const f = fixture(t, {
    pgReady: (name) => {
      firstName ??= name;
      return output(name === firstName ? "not ready" : "accepting connections");
    },
  });
  assert.deepEqual(await f.run(), success);
  const starts = f.events.filter(({ event }) => event.endsWith("run.started"));
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].data.runId, starts[1].data.runId);
  assert.equal(f.testRuns, 1);
  assertClean(f);
});

test("readiness startup is not retried if cleanup cannot be verified", async (t) => {
  const f = fixture(t, {
    pgReady: () => output("not ready"),
    onRemove: () => {
      throw new Error("Docker removal failed");
    },
  });
  await assert.rejects(
    f.run(),
    (error) =>
      error instanceof AggregateError &&
      /readiness timed out/.test(error.cause.message),
  );
  assert.equal(
    f.events.filter(({ event }) => event.endsWith("run.started")).length,
    1,
  );
  assert.equal(f.testRuns, 0);
});

test("a test exception resembling a startup timeout is never retried", async (t) => {
  const failure = new Error(
    "Unable to start ephemeral PostgreSQL (example): PostgreSQL readiness timed out after 30000ms",
  );
  const f = fixture(t, {
    runTests: () => {
      throw failure;
    },
  });
  await assert.rejects(f.run(), (error) => error === failure);
  assert.equal(f.testRuns, 1);
  assertClean(f);
});

test("a failed creation before the container exists does not attempt removal", async (t) => {
  const failure = new Error("Image pull failed before container creation");
  let f;
  f = fixture(t, {
    onRun: ({ containerName }) => {
      f.containers.delete(containerName);
      throw failure;
    },
  });
  await assert.rejects(f.run(), (error) => error.cause === failure);
  assert.equal(f.calls.filter((args) => args[0] === "rm").length, 0);
  assertClean(f);
});

test("interruption during test execution prevents a second run and cleans both containers", async (t) => {
  const f = fixture(t, {
    runTests: (emitter) => {
      emitter.emit("SIGINT");
      return { code: null, signal: "SIGTERM" };
    },
  });
  assert.deepEqual(await f.run(), { code: null, signal: "SIGTERM" });
  assert.equal(f.control.exitCode, 130);
  assert.equal(f.testRuns, 1);
  assertClean(f);
});

test("a failed startup preserves both the launch and cleanup failures", async (t) => {
  const launchFailure = new Error("Redis startup failed");
  const cleanupFailure = new Error("Docker removal failed");
  const f = fixture(t, {
    onRun: ({ containerName }) => {
      if (containerName.includes("redis")) throw launchFailure;
    },
    onRemove: (name) => {
      if (name.includes("redis")) throw cleanupFailure;
    },
  });
  await assert.rejects(
    f.run(),
    (error) =>
      error instanceof AggregateError &&
      error.cause.cause === launchFailure &&
      error.errors.includes(cleanupFailure),
  );
  assert.equal(f.testRuns, 0);
  assert.equal(f.containers.size, 2);
});
