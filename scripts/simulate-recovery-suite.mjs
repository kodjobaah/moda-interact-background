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
const packs = [...englishPacks, "french-only"];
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
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(`Usage: npm run simulate:recovery-suite -- [--timeout-seconds SECONDS]

Runs all seven recovery conversation packs with a fresh test checkout per pack.
Prompts for English and French test numbers and each checkout recovery ID.
Set DATABASE_URL, WEBHOOK_URL and META_APP_SECRET before running.
Transcripts are saved in a new recovery-suite-* directory.`);
    return;
  }
  const timeout = Number(values["timeout-seconds"]);
  if (!Number.isSafeInteger(timeout) || timeout < 1)
    throw new Error("--timeout-seconds must be a positive whole number.");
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
    const english = (
      await terminal.question("English test number (digits only): ", { signal })
    ).trim();
    const french = (
      await terminal.question("French test number (digits only): ", { signal })
    ).trim();
    if (![english, french].every((phone) => /^\d{7,15}$/.test(phone)))
      throw new Error("Enter test phone numbers in international digits only.");

    const directory = await mkdtemp(resolve("recovery-suite-"));
    console.log(`Transcripts: ${directory}`);
    for (const [index, pack] of packs.entries()) {
      const phone = pack === "french-only" ? french : english;
      console.log(
        `\n[${index + 1}/${packs.length}] ${pack} (handset ending ${phone.slice(-4)})`,
      );
      console.log(
        "Use a fresh opted-in checkout. Reply from the test handset to its original WhatsApp recovery message and let that turn finish.",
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

      await runPack(pack, recoveryId, phone, directory, String(timeout), signal);
    }
    console.log(`\nCompleted all ${packs.length} packs. Transcripts: ${directory}`);
  } finally {
    terminal.close();
  }
}

main().catch((error) => {
  const interrupted = error.name === "AbortError";
  console.error(interrupted ? "Recovery suite interrupted." : error.message);
  process.exitCode = interrupted ? 130 : 1;
});
