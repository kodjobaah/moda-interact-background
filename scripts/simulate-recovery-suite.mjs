import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const englishPacks = [
  "basket",
  "catalogue",
  "offers",
  "shipping-and-knowledge",
  "language-and-context",
  "guardrails",
];
const suites = [
  { code: "en", label: "English", packs: englishPacks },
  { code: "fr", label: "French", packs: ["french-only"] },
];
const simulator = fileURLToPath(
  new URL("./simulate-recovery-conversation.mjs", import.meta.url),
);
const questionsDirectory = fileURLToPath(
  new URL("./recovery-conversation-simulation/questions/", import.meta.url),
);

function runPack(pack, recoveryId, phone, directory, timeout, signal) {
  const args = [
    simulator,
    "--recovery-id",
    recoveryId,
    "--questions",
    join(questionsDirectory, `${pack}.json`),
    "--output",
    join(directory, `${pack}.txt`),
    "--timeout-seconds",
    timeout,
  ];
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, CUSTOMER_PHONE: phone },
      stdio: ["ignore", "inherit", "inherit"],
      signal,
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolveRun();
      else reject(new Error(`${pack} stopped (${signal ?? `exit ${code}`}).`));
    });
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      "timeout-seconds": { type: "string", default: "180" },
      language: { type: "string", default: "all" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(`Usage: npm run simulate:recovery-suite -- [--language en|fr|all] [--timeout-seconds SECONDS]

Runs six packs with an English test number, one with a French test number, or both.
By default, both numbers are prompted for. Leave either blank to skip its packs.
Enter one checkout recovery ID per test number. Its packs share that conversation.
Set DATABASE_URL, WEBHOOK_URL and META_APP_SECRET before running.
Transcripts are saved in a new recovery-suite-* directory.`);
    return;
  }
  const timeout = Number(values["timeout-seconds"]);
  if (!Number.isSafeInteger(timeout) || timeout < 1)
    throw new Error("--timeout-seconds must be a positive whole number.");
  const language = values.language;
  const selectedSuites = suites.filter(
    (suite) => language === "all" || suite.code === language,
  );
  if (selectedSuites.length === 0)
    throw new Error("--language must be en, fr, or all.");
  const missing = ["DATABASE_URL", "WEBHOOK_URL", "META_APP_SECRET"].filter(
    (key) => !process.env[key]?.trim(),
  );
  if (missing.length) throw new Error(`Set ${missing.join(", ")}.`);
  if (!process.stdin.isTTY)
    throw new Error("Run the suite in an interactive terminal.");

  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const controller = new AbortController();
  const { signal } = controller;
  terminal.once("SIGINT", () => controller.abort());
  terminal.once("close", () => controller.abort());
  const recoveryIds = new Set();
  try {
    const runs = [];
    const canSkip = language === "all";
    for (const suite of selectedSuites) {
      const hint = canSkip ? "digits only, blank to skip" : "digits only";
      let phone;
      while (true) {
        phone = (
          await terminal.question(`${suite.label} test number (${hint}): `, {
            signal,
          })
        ).trim();
        if (/^\d{7,15}$/.test(phone) || (canSkip && !phone)) break;
        console.error("Enter an international test number using 7–15 digits.");
      }
      if (phone) runs.push({ ...suite, phone });
    }
    if (runs.length === 0)
      throw new Error("Enter at least one test number to run the suite.");

    const packCount = runs.reduce((total, run) => total + run.packs.length, 0);
    let completed = 0;
    const directory = await mkdtemp(resolve("recovery-suite-"));
    console.log(`Transcripts: ${directory}`);
    for (const { label, packs, phone } of runs) {
      console.log(
        `\n${label} handset ending ${phone.slice(-4)} will use one recovery for ${packs.length} question pack(s).`,
      );
      console.log(
        "Use an opted-in test checkout with an open WhatsApp reply window. If needed, reply once from the handset to its original recovery message and let that turn finish.",
      );
      let recoveryId;
      do {
        recoveryId = (
          await terminal.question("Checkout recovery ID: ", { signal })
        ).trim();
        if (!recoveryId || recoveryIds.has(recoveryId))
          console.error("Enter an unused checkout recovery ID.");
      } while (!recoveryId || recoveryIds.has(recoveryId));
      recoveryIds.add(recoveryId);

      for (const pack of packs) {
        console.log(`\n[${completed + 1}/${packCount}] ${pack}`);
        await runPack(pack, recoveryId, phone, directory, String(timeout), signal);
        completed += 1;
      }
    }
    console.log(`\nCompleted all ${completed} packs. Transcripts: ${directory}`);
  } finally {
    terminal.close();
  }
}

main().catch((error) => {
  const interrupted = error.name === "AbortError";
  console.error(interrupted ? "Recovery suite interrupted." : error.message);
  process.exitCode = interrupted ? 130 : 1;
});
