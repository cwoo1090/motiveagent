import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { motiveGreeting } from "../../shared/chat/greeting.ts";

const command = process.argv[2];
const id = z.int().positive();
const invite = z.string().regex(/^[A-Za-z0-9_-]{43,64}$/u);
const privateMessage = z
  .object({
    chat: z.object({ type: z.literal("private"), id }),
    from: z.object({ is_bot: z.literal(false), id }),
    text: z.string().optional(),
  })
  .refine((message) => message.chat.id === message.from.id);
const privateCallback = z
  .object({
    from: z.object({ is_bot: z.literal(false), id }),
    message: z.object({ chat: z.object({ type: z.literal("private"), id }) }),
  })
  .refine((query) => query.message.chat.id === query.from.id);
const updates = z.array(
  z.looseObject({
    update_id: z.int().nonnegative(),
    message: z.unknown().optional(),
    callback_query: z.unknown().optional(),
  })
);
const checkpoint = z.object({ botId: id, offset: z.int().nonnegative() });
const stateSchema = z.union([
  checkpoint.extend({ userId: id }),
  checkpoint.extend({ startPayload: invite }),
]);

class PilotError extends Error {}

function configuration() {
  if (command !== "pair" && command !== "run") {
    throw new PilotError("Expected a Telegram relay command: pair or run.");
  }
  const secret = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/u);
  // oxlint-disable-next-line eslint/no-restricted-properties -- validate the relay without loading the Eve application
  const inherited = process.env;
  const settings = z
    .object({
      TELEGRAM_BOT_USERNAME: z
        .string()
        .regex(/^[A-Za-z0-9_]{5,32}$/u)
        .optional(),
      TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]+$/u),
      TELEGRAM_PILOT_INVITE: invite.optional(),
      TELEGRAM_PILOT_STATE: z
        .string()
        .min(1)
        .default(
          join(homedir(), ".local/state/openinstinct/telegram-pilot.json")
        ),
      TELEGRAM_PILOT_PORT: z.coerce
        .number()
        .int()
        .min(1)
        .max(65535)
        .default(3000),
      TELEGRAM_WEBHOOK_SECRET_TOKEN:
        command === "run" ? secret : secret.optional(),
    })
    .safeParse(inherited);
  if (!settings.success) {
    throw new PilotError(
      `Check ${settings.error.issues.map((issue) => issue.path.join(".")).join(", ")}.`
    );
  }
  return settings.data;
}

// Only report operation names and status codes. Raw platform errors may include credentials.
async function post(
  url: string,
  operation: string,
  body: string,
  secret?: string
) {
  let retry = 1000;
  // oxlint-disable eslint/no-await-in-loop -- preserve a single in-flight request through backoff and retries
  for (;;) {
    let response: Response | undefined;
    try {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (secret) headers.set("X-Telegram-Bot-Api-Secret-Token", secret);
      response = await fetch(url, {
        method: "POST",
        headers,
        redirect: "manual",
        body,
        signal: AbortSignal.timeout(secret ? 300_000 : 45_000),
      });
    } catch {
      // Retry transport failures without printing URLs or acknowledging the update.
    }
    if (response?.ok) return response;
    if (response && response.status < 500 && response.status !== 429) {
      const hint =
        response.status === 409
          ? " Check for another poller or an active webhook."
          : "";
      throw new PilotError(
        `${operation} failed (HTTP ${String(response.status)}).${hint}`
      );
    }
    if (response?.status === 429 && !secret) {
      const throttled = z
        .object({ parameters: z.object({ retry_after: id }) })
        .safeParse(await response.json().catch(() => null));
      if (throttled.success)
        retry = Math.max(retry, throttled.data.parameters.retry_after * 1000);
    } else {
      await response?.body?.cancel();
    }
    console.error(
      `${operation} temporarily unavailable. Retrying in ${String(Math.ceil(retry / 1000))}s.`
    );
    await sleep(retry);
    retry = Math.min(retry * 2, 30_000);
  }
  // oxlint-enable eslint/no-await-in-loop
}

function readState(path: string) {
  try {
    return stateSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw new PilotError("Could not read the pilot pairing state.");
  }
}

function writeState(path: string, state: z.infer<typeof stateSchema>) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

// Pairing is committed before this best-effort send. A timeout may mean Telegram
// already delivered it, so do not retry a greeting or replay the invite.
async function greetPairedUser(token: string, chatId: number) {
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "manual",
        body: JSON.stringify({ chat_id: chatId, text: motiveGreeting }),
        signal: AbortSignal.timeout(5_000),
      }
    );
    const delivered = z
      .object({ ok: z.literal(true) })
      .safeParse(await response.json());
    if (response.ok && delivered.success) return;
  } catch {
    // Keep raw Telegram errors and the bot token out of the relay output.
  }
  console.error(
    "Could not confirm greeting delivery. Send /start in the paired chat to see it."
  );
}

async function poll(settings: ReturnType<typeof configuration>, path: string) {
  async function api<T>(method: string, schema: z.ZodType<T>, body = "{}") {
    const response = await post(
      `https://api.telegram.org/bot${settings.TELEGRAM_BOT_TOKEN}/${method}`,
      `Telegram ${method}`,
      body
    );
    const result = z
      .object({ ok: z.literal(true), result: schema })
      .safeParse(await response.json());
    if (!result.success)
      throw new PilotError(`Telegram ${method} returned an invalid result.`);
    return result.data.result;
  }
  const bot = await api(
    "getMe",
    z.object({ id, username: z.string(), is_bot: z.literal(true) })
  );
  const botUsername = bot.username;
  if (
    settings.TELEGRAM_BOT_USERNAME &&
    botUsername.toLowerCase() !== settings.TELEGRAM_BOT_USERNAME.toLowerCase()
  )
    throw new PilotError(
      `Expected credentials for @${settings.TELEGRAM_BOT_USERNAME}.`
    );
  const webhook = await api("getWebhookInfo", z.object({ url: z.string() }));
  if (webhook.url)
    throw new PilotError("Telegram has an active webhook. Polling stopped.");
  let state = readState(path);
  if (state && state.botId !== bot.id)
    throw new PilotError("The stored pairing belongs to a different bot.");
  if (command === "pair") {
    if (state && "userId" in state) {
      console.log("Pairing is complete.");
      return;
    }
    state ??= {
      botId: bot.id,
      offset: 0,
      startPayload: randomBytes(32).toString("base64url"),
    };
    state.startPayload = settings.TELEGRAM_PILOT_INVITE ?? state.startPayload;
    writeState(path, state);
    console.log(
      `Open https://t.me/${botUsername}?start=${state.startPayload} on your phone and tap Start.`
    );
  } else if (!state || !("userId" in state)) {
    throw new PilotError(
      "Pair a private chat before running the Telegram relay."
    );
  } else {
    console.log("Polling Telegram for the paired private chat.");
  }
  // oxlint-disable eslint/no-await-in-loop -- acknowledge each update only after the webhook accepts it and the offset is saved
  for (;;) {
    const batch = await api(
      "getUpdates",
      updates,
      JSON.stringify({
        offset: state.offset,
        timeout: 30,
        allowed_updates: ["message", "callback_query"],
      })
    );
    for (const update of batch) {
      if (update.update_id < state.offset) continue;
      const offset = update.update_id + 1;
      const message = privateMessage.safeParse(update.message).data;
      const callback = privateCallback.safeParse(update.callback_query).data;
      if (
        message &&
        "startPayload" in state &&
        message.text === `/start ${state.startPayload}`
      ) {
        writeState(path, { botId: bot.id, userId: message.from.id, offset });
        await greetPairedUser(settings.TELEGRAM_BOT_TOKEN, message.chat.id);
        console.log("Pairing is complete.");
        return;
      }
      if (
        "userId" in state &&
        (message?.from.id ?? callback?.from.id) === state.userId
      ) {
        const response = await post(
          `http://127.0.0.1:${String(settings.TELEGRAM_PILOT_PORT)}/eve/v1/telegram`,
          "Local Eve webhook",
          JSON.stringify(update),
          settings.TELEGRAM_WEBHOOK_SECRET_TOKEN
        );
        await response.body?.cancel();
      }
      state.offset = offset;
      writeState(path, state);
    }
  }
  // oxlint-enable eslint/no-await-in-loop
}

async function main() {
  const settings = configuration();
  const path = resolve(settings.TELEGRAM_PILOT_STATE);
  process.umask(0o077);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // SQLite's exclusive OS lock is released even after a forced shutdown.
  const lock = new DatabaseSync(`${path}.lock`);
  try {
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch {
      throw new PilotError("Another process is using this pilot state.");
    }
    await poll(settings, path);
  } finally {
    lock.close();
  }
}

export async function runTelegramPilot() {
  try {
    await main();
  } catch (error) {
    console.error(
      error instanceof PilotError
        ? error.message
        : "Telegram pilot stopped. Check the local state and configuration."
    );
    process.exitCode = 1;
  }
}
