import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { createRunControl } from "./control.mjs";
import { runManagedChild, migrationCommand } from "./child-process.mjs";
import { describeError, safeText, isMissingContainer } from "./diagnostics.mjs";
import { verifyPublishedRedis } from "./readiness.mjs";

const child = (source, options = {}) =>
  runManagedChild(process.execPath, ["-e", source], {
    capture: true,
    ...options,
  });

test("managed child preserves exit code and both output streams", async () => {
  const result = await child(
    "console.log('out'); console.error('err'); process.exit(9)",
  );
  assert.deepEqual(result, {
    code: 9,
    signal: null,
    stdout: "out",
    stderr: "err",
  });
});

test("migration command preserves the underlying nonzero exit and stderr", async () => {
  const control = { signal: new AbortController().signal };
  await assert.rejects(
    migrationCommand(control)(process.execPath, [
      "-e",
      "console.error('original migration failure'); process.exit(4)",
    ]),
    (error) =>
      error.code === 4 && error.stderr === "original migration failure",
  );
});

test("spawn failure is not swallowed", async () => {
  await assert.rejects(
    runManagedChild("/nonexistent-moda-test-executable", [], { capture: true }),
    (error) => error.code === "ENOENT",
  );
});

test("subprocess timeout stops the child and reports the original timeout", async () => {
  await assert.rejects(
    child("setInterval(() => {}, 100)", { timeoutMs: 100, graceMs: 100 }),
    /timed out after 100ms/,
  );
});

test(
  "cancellation terminates a live process group including a worker",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "moda-child-group-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const heartbeat = path.join(root, "heartbeat");
    const worker = `const fs=require('node:fs'); process.on('SIGTERM',()=>{}); setInterval(()=>fs.appendFileSync(${JSON.stringify(heartbeat)},'.'),20);`;
    const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(worker)}],{stdio:'inherit'});setInterval(()=>{},100);`;
    const controller = new AbortController();
    const running = child(parent, { signal: controller.signal, graceMs: 100 });
    // Observe rejection immediately, even if the readiness check fails.
    const outcome = running.then(
      () => null,
      (error) => error,
    );
    try {
      let started = false;
      for (let i = 0; i < 250; i++) {
        if (
          await readFile(heartbeat).then(
            (data) => data.length > 0,
            () => false,
          )
        ) {
          started = true;
          break;
        }
        await sleep(20);
      }
      assert.ok(started, "worker reached its heartbeat");
    } finally {
      controller.abort(new Error("test interruption"));
    }
    assert.match((await outcome).message, /test interruption/);
    const after = await readFile(heartbeat, "utf8");
    await sleep(120);
    assert.equal(await readFile(heartbeat, "utf8"), after);
  },
);

test("signal controller keeps first signal and removes listeners", () => {
  const emitter = new EventEmitter();
  const control = createRunControl({ warn() {} }, emitter);
  emitter.emit("SIGINT");
  emitter.emit("SIGTERM");
  assert.equal(control.exitCode, 130);
  assert.throws(control.throwIfInterrupted, /SIGINT/);
  control.dispose();
  assert.equal(emitter.listenerCount("SIGINT"), 0);
  assert.equal(emitter.listenerCount("SIGTERM"), 0);
});

test("diagnostics retain error codes and causes but redact secrets and URLs", () => {
  const cause = Object.assign(new Error("original error Bearer abc123456"), {
    code: "ECONNREFUSED",
  });
  const error = new Error(
    "POSTGRES_PASSWORD=disposable_password postgresql://user:pass@localhost/db",
    { cause },
  );
  error.stderr = "another disposable_password";
  const result = describeError(error, ["disposable_password"]);
  const serialized = JSON.stringify(result);
  assert.equal(result.cause.code, "ECONNREFUSED");
  assert.match(result.cause.message, /original error/);
  for (const secret of ["disposable_password", "user:pass", "abc123456"])
    assert.ok(!serialized.includes(secret));
  assert.ok(safeText("x".repeat(5000)).length <= 2000);
  assert.equal(
    isMissingContainer({ stderr: "Error: No such object: test" }),
    true,
  );
  assert.equal(
    isMissingContainer({ stderr: "Cannot connect to the Docker daemon" }),
    false,
  );
});

async function redisServer(t, response) {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let request = "";
    socket.on("data", (chunk) => {
      request += chunk.toString();
      const expected = "*1\r\n$4\r\nPING\r\n";
      assert.ok(expected.startsWith(request));
      if (request === expected && response) socket.write(response);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return { host: "127.0.0.1", port: server.address().port };
}

test("published Redis readiness validates a real host-port PING", async (t) => {
  await verifyPublishedRedis(await redisServer(t, "+PONG\r\n"));
});

test("published Redis readiness rejects an unexpected response", async (t) => {
  await assert.rejects(
    verifyPublishedRedis(await redisServer(t, "-ERR\r\n")),
    /Unexpected published Redis/,
  );
});

test("published Redis readiness times out and closes the socket", async (t) => {
  await assert.rejects(
    verifyPublishedRedis(await redisServer(t), undefined, 50),
    /PING timed out/,
  );
});
