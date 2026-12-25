import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";

const workerGroups = new Map([
  [
    "production-workers",
    [
      ["production-recovery-worker", "srv-dbpoil6c6qcc73e541j0"],
      ["production-messaging-worker", "srv-dbpojjmc6qcc73e56on0"],
    ],
  ],
  [
    "test-workers",
    [
      ["test-recovery-worker", "srv-dacl19vavr4c73fk4dj0"],
      ["test-messaging-worker", "srv-dacl19vavr4c73fk4dkg"],
    ],
  ],
]);
const workers = new Map([...workerGroups.values()].flat());

const usage = `Usage: npm run capture-logs -- [WORKER] [--limit COUNT]

Workers:
  production-recovery-worker
  production-messaging-worker
  production-workers            Capture both production workers (default)
  test-recovery-worker
  test-messaging-worker
  test-workers                  Capture both test workers

Each worker saves to its own file in logs/render/ using your Render CLI login.
Stream until Ctrl+C, or use --limit COUNT for a snapshot from each worker.`;

async function main(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(usage);
    return 0;
  }

  const target =
    args[0] && !args[0].startsWith("-") ? args.shift() : "production-workers";
  const serviceId = workers.get(target);
  const targets =
    workerGroups.get(target) ?? (serviceId ? [[target, serviceId]] : []);
  const isSnapshot =
    args.length === 2 && args[0] === "--limit" && /^[1-9]\d*$/.test(args[1]);
  if (!targets.length || (args.length && !isSnapshot)) {
    console.error(usage);
    return 64;
  }

  const logsDir = resolve("logs/render");
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
  const logOptions = isSnapshot ? args : ["--tail"];
  const env = { ...process.env };
  delete env.RENDER_API_KEY;

  const active = new Set();
  let interrupted = 0;
  const stop = (exitCode) => {
    interrupted ||= exitCode;
    for (const child of active) child.kill("SIGTERM");
  };
  process.once("SIGINT", () => stop(130));
  process.once("SIGTERM", () => stop(143));

  async function capture([worker, id]) {
    const path = resolve(logsDir, `${worker}-${stamp}-${process.pid}.log`);
    console.log(`Saving ${worker} logs to ${path}`);
    const child = spawn(
      "render",
      ["logs", "--resources", id, "--output", "text", ...logOptions],
      {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    active.add(child);

    // Each Render process feeds its own file. Only the terminal output is shared.
    const output = new PassThrough();
    const saved = pipeline(
      output,
      createWriteStream(path, { flags: "wx", mode: 0o600 }),
    ).catch((error) => {
      child.kill("SIGTERM");
      throw error;
    });
    output.pipe(process.stdout, { end: false });
    child.stdout.pipe(output, { end: false });
    child.stderr.pipe(output, { end: false });

    const closed = new Promise((resolve) => {
      let startError;
      child.once("error", (error) => {
        startError = error;
        output.write(`${worker}: ${error.message}\n`);
      });
      child.once("close", (code) => {
        active.delete(child);
        output.end();
        resolve(startError?.code === "ENOENT" ? 69 : (code ?? 1));
      });
    });
    const [status] = await Promise.all([closed, saved]);
    if (status !== 0 && !interrupted) {
      console.error(
        `${worker} capture exited with status ${status}. See ${path}`,
      );
    }
    return status;
  }

  const results = await Promise.all(
    targets.map(async (entry) => {
      try {
        return await capture(entry);
      } catch (error) {
        console.error(`${entry[0]} capture failed: ${error.message}`);
        return 1;
      }
    }),
  );
  return interrupted || results.find(Boolean) || 0;
}

process.exitCode = await main(process.argv.slice(2));
