import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

const releaseServices = {
  "recovery-worker": ["srv-dbpoil6c6qcc73e541j0", "srv-dacl19vavr4c73fk4dj0"],
  "messaging-worker": ["srv-dbpojjmc6qcc73e56on0", "srv-dacl19vavr4c73fk4dkg"],
  "billing-worker": ["srv-dbpoil6c6qcc73e541lg", "srv-dag8r00u01pc73fflu9g"],
  "shopify-event-worker": [
    "srv-dbpoikuc6qcc73e541e0",
    "srv-dacl19vavr4c73fk4dig",
  ],
  "shopify-app": ["srv-dbpoil6c6qcc73e541kg", "srv-dacl19vavr4c73fk4dk0"],
  api: ["srv-dbpoikuc6qcc73e541eg", "srv-db2ktd2d0e5s73bg5org"],
  admin: ["srv-dbpoikuc6qcc73e541h0", "srv-dacl19vavr4c73fk4dh0"],
  commerce: ["srv-dbpojjmc6qcc73e56oog", "srv-dapbo29srm7s73eterm0"],
  mcp: ["srv-dbpoikuc6qcc73e541gg", "srv-db6c2bvavr4c73atrvdg"],
};
const recoveryAndMessaging = ["recovery-worker", "messaging-worker"];
const environments = ["production", "test"];

function selectServices(environment, names) {
  const index = environments.indexOf(environment);
  return names.map((name) => [
    `${environment}-${name}`,
    releaseServices[name][index],
  ]);
}

const serviceNames = Object.keys(releaseServices);
const services = new Map(
  environments.flatMap((environment) =>
    selectServices(environment, serviceNames),
  ),
);
const serviceGroups = new Map([
  ...environments.flatMap((environment) => [
    [
      `${environment}-workers`,
      selectServices(environment, recoveryAndMessaging),
    ],
    [
      `${environment}-release-services`,
      selectServices(environment, serviceNames),
    ],
  ]),
  [
    "recovery-messaging-workers",
    environments.flatMap((environment) =>
      selectServices(environment, recoveryAndMessaging),
    ),
  ],
]);

const usage = `Usage: npm run capture-logs -- [TARGET] [--limit COUNT] [--start TIME] [--end TIME] [--level LEVELS] [--text QUERY]

Groups:
  production-workers            Production recovery and messaging workers (default)
  test-workers                  Test recovery and messaging workers
  recovery-messaging-workers    Recovery and messaging workers in both environments
  production-release-services   All production services listed below
  test-release-services         All test services listed below

Single services (prefix with production- or test-):
  ${serviceNames.join(", ")}

Each service saves to its own file in logs/render/ using your Render CLI login.
Stream until Ctrl+C, or supply a filter or --limit for a snapshot per service.
Use RFC 3339 timestamps for --start and --end, for example 2026-12-24T22:52:39Z.
Without --limit, Render uses its default snapshot size.`;

function parseCaptureOptions(args) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      limit: { type: "string" },
      start: { type: "string" },
      end: { type: "string" },
      level: { type: "string" },
      text: { type: "string" },
    },
  });
  const { help, ...filters } = values;
  if (help) return { help };

  const [target = "production-workers"] = positionals;
  const id = services.get(target);
  const targets = serviceGroups.get(target) ?? (id ? [[target, id]] : []);
  if (positionals.length > 1 || !targets.length)
    throw new Error("Choose one service or service group.");
  if (filters.limit !== undefined && !/^[1-9]\d*$/.test(filters.limit))
    throw new Error("--limit must be a positive integer.");
  if (Object.values(filters).some((value) => !value.trim()))
    throw new Error("Snapshot filters require a value.");

  for (const time of [filters.start, filters.end]) {
    if (
      time !== undefined &&
      (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
        time,
      ) ||
        !Number.isFinite(Date.parse(time)))
    ) {
      throw new Error("--start and --end must use RFC 3339 timestamps.");
    }
  }
  if (Date.parse(filters.start) > Date.parse(filters.end))
    throw new Error("--start must be at or before --end.");

  const logOptions = Object.entries(filters).flatMap(([key, value]) => [
    `--${key}`,
    value,
  ]);
  return { targets, logOptions: logOptions.length ? logOptions : ["--tail"] };
}

async function main(args) {
  let options;
  try {
    options = parseCaptureOptions(args);
  } catch (error) {
    console.error(error.message);
    console.error(usage);
    return 64;
  }
  if (options.help) {
    console.log(usage);
    return 0;
  }

  const { targets, logOptions } = options;
  const logsDir = resolve("logs/render");
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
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

  async function capture([service, id]) {
    const path = resolve(logsDir, `${service}-${stamp}-${process.pid}.log`);
    console.log(`Saving ${service} logs to ${path}`);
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
        output.write(`${service}: ${error.message}\n`);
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
        `${service} capture exited with status ${status}. See ${path}`,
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
