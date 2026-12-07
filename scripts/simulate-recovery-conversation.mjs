#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import {
  conversationState,
  findCheckout,
  findInboundVersion,
  findReply,
  isDelivered,
  responseText,
} from "./recovery-conversation-simulation/records.mjs";
import {
  buildInboundText,
  postInboundText,
} from "./recovery-conversation-simulation/webhook.mjs";

const usage = `Usage: npm run simulate:recovery-conversation -- --questions FILE --output FILE \\
  (--recovery-id ID | --shop-id ID --since ISO_TIMESTAMP) [--timeout-seconds SECONDS]

Set DATABASE_URL, WEBHOOK_URL, META_APP_SECRET and CUSTOMER_PHONE (digits only)
for the checkout and WhatsApp environment under test.

FILE passed to --questions is a JSON array of strings in conversation order.
Create or abandon a test checkout with WhatsApp opt-in. Use --recovery-id for a
known checkout, or --shop-id and --since to wait for a matching new checkout.
The timeout is per wait (default 180 seconds). The output file must be new.
Each delivered question and reply is saved before the next question is posted.`;

async function waitFor(label, { timeoutMs, signal }, read) {
  const deadline = performance.now() + timeoutMs;
  while (true) {
    signal.throwIfAborted();
    const result = await read();
    if (result) return result;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for ${label}.`);
    await delay(Math.min(2_000, remaining), undefined, { signal });
  }
}

async function main(signal) {
  const { values } = parseArgs({
    options: {
      questions: { type: "string" },
      output: { type: "string" },
      "recovery-id": { type: "string" },
      "shop-id": { type: "string" },
      since: { type: "string" },
      "timeout-seconds": { type: "string", default: "180" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }

  const recoveryId = values["recovery-id"];
  const shopId = values["shop-id"];
  const since = values.since ? new Date(values.since) : null;
  if (
    !values.questions ||
    !values.output ||
    (recoveryId ? shopId || since : !shopId || !since) ||
    (since &&
      (!/T.*(?:Z|[+-]\d\d:\d\d)$/.test(values.since) ||
        !Number.isFinite(since.getTime())))
  )
    throw new Error(
      "Supply --questions and --output with --recovery-id or --shop-id and --since. See --help.",
    );
  const timeoutSeconds = Number(values["timeout-seconds"]);
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1)
    throw new Error("--timeout-seconds must be a positive whole number.");
  const config = { timeoutMs: timeoutSeconds * 1_000, signal };

  const customer = process.env.CUSTOMER_PHONE;
  const webhookUrl = process.env.WEBHOOK_URL;
  const appSecret = process.env.META_APP_SECRET;
  if (
    !/^\d{7,15}$/.test(customer ?? "") ||
    !webhookUrl ||
    !appSecret ||
    !process.env.DATABASE_URL
  )
    throw new Error(
      "Set CUSTOMER_PHONE (digits only), WEBHOOK_URL, META_APP_SECRET and DATABASE_URL.",
    );

  let questions;
  try {
    questions = JSON.parse(await readFile(values.questions, "utf8"));
  } catch {
    throw new Error("Could not read the questions file as JSON.");
  }
  if (
    !Array.isArray(questions) ||
    !questions.length ||
    questions.some(
      (question) => typeof question !== "string" || !question.trim(),
    )
  )
    throw new Error(
      "The questions file must contain a non-empty JSON array of question strings.",
    );
  questions = questions.map((question) => question.trim());

  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient();
  try {
    const output = await open(values.output, "wx", 0o600);
    try {
      console.error(
        "Waiting for the test checkout and Meta delivery of its initial outreach.",
      );
      const context = await waitFor("initial outreach delivery", config, () =>
        findCheckout(db, { recoveryId, shopId, since, customer }),
      );
      let expectedVersion;
      for (const [index, question] of questions.entries()) {
        const turn = index + 1;
        const state = await conversationState(db, context.conversationId);
        if (
          state.controlMode !== "AI" ||
          state.inboundVersion !== state.lastProcessedVersion ||
          (expectedVersion !== undefined &&
            state.inboundVersion !== expectedVersion)
        )
          throw new Error(
            "The conversation has changed or has an unfinished inbound turn.",
          );

        console.error(`Posting question ${turn}/${questions.length}.`);
        const messageId = `wamid.simulated-${randomUUID()}`;
        const payload = buildInboundText({
          customer,
          wabaId: context.wabaId,
          senderId: context.senderId,
          text: question,
          messageId,
          replyTo: context.anchorId,
        });
        let accepted;
        try {
          accepted = await postInboundText(payload, {
            webhookUrl,
            appSecret,
            signal,
          });
        } catch {
          throw new Error("Webhook transport failed. Acceptance is unknown.");
        }
        await accepted.body?.cancel();
        if (!accepted.ok)
          throw new Error(`Webhook returned HTTP ${accepted.status}.`);

        expectedVersion = await waitFor(
          `question ${turn} to enter the AI turn`,
          config,
          () => findInboundVersion(db, context, messageId, question, state),
        );
        await waitFor(`AI response to question ${turn}`, config, async () => {
          const reply = await findReply(
            db,
            context,
            expectedVersion,
            state.controlRevision,
          );
          if (!reply) return null;
          if (reply.message.status === "FAILED") isDelivered(reply.message);
          return responseText(reply.message);
        });
        console.error(
          `AI response recorded for question ${turn}. Waiting for Meta delivery.`,
        );
        const answer = await waitFor(
          `Meta delivery of reply ${turn}`,
          config,
          async () => {
            const reply = await findReply(
              db,
              context,
              expectedVersion,
              state.controlRevision,
            );
            return reply && isDelivered(reply.message) && reply.processed
              ? responseText(reply.message)
              : null;
          },
        );
        await output.writeFile(
          `Customer question:\n${question}\n\nAI response:\n${answer}\n\n`,
        );
      }
      console.log(
        `Saved ${questions.length} delivered turns to ${values.output}.`,
      );
    } finally {
      await output.close();
    }
  } finally {
    await db.$disconnect();
  }
}

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
try {
  await main(controller.signal);
} catch (error) {
  // Prisma errors can contain connection details. Show the code only.
  const message =
    error.name === "AbortError"
      ? "Simulation interrupted."
      : error.name.startsWith("Prisma")
        ? `Database check failed (${error.code ?? error.name}).`
        : error.message;
  console.error(message);
  process.exitCode = 1;
}
