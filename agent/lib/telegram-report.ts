import { setTimeout as delay } from "node:timers/promises";
import { postTelegramText } from "./telegram/chart-preview";
import { z } from "zod";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";
import { readTelegramPilotEnv } from "@shared/environment";
import { splitFinalReply } from "@shared/chat/reply-bubbles";
import type { ScheduledRunOutcome } from "@shared/schedules/outcome";
import { telegramText } from "./telegram/text";
import { fetchTelegram } from "./telegram-transport";

export class TelegramDeliveryUncertain extends Error {}

const sent = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.int().positive() }),
});
const rejected = z.object({ ok: z.literal(false) });

// Preserve every UTF-16 unit and prefer paragraph/word boundaries for Telegram's
// plain-text limit. A single code point may occupy two units.
function telegramParts(text: string) {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > 4096) {
    const window = rest.slice(0, 4096);
    const whitespace = Math.max(
      window.lastIndexOf("\n"),
      window.lastIndexOf(" ")
    );
    const end =
      whitespace >= 2048
        ? whitespace + 1
        : /[\uD800-\uDBFF]$/u.test(window)
          ? 4095
          : 4096;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest) parts.push(rest);
  return parts;
}

function unlinkedMarketSource(url: string) {
  const destination = URL.parse(url);
  if (!destination) return undefined;
  const host = destination.hostname;
  if (
    host === "openapi.tossinvest.com" ||
    host === "developers.tossinvest.com" ||
    ((host === "tossinvest.com" || host === "www.tossinvest.com") &&
      destination.pathname === "/")
  )
    return "토스증권";
  return undefined;
}

export async function sendTelegramReport(input: {
  deliveryId: string;
  chatId: string;
  topicId?: number;
  replyToMessageId?: string;
  texts: readonly string[];
  layout?: Extract<ScheduledRunOutcome, { kind: "result" }>["telegramLayout"];
  chartId?: string;
  startAt: number;
  beforePart: (index: number) => Promise<void>;
  checkpoint: (
    nextPart: number,
    messageId: number,
    text: string
  ) => Promise<void>;
}) {
  const env = readTelegramPilotEnv();
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("Telegram bot credentials are unavailable.");
  // A stored layout keeps the message boundaries for older partial deliveries.
  const chunks =
    input.layout === "markdown-bubbles"
      ? input.texts.flatMap((text) =>
          splitFinalReply(text, Boolean(input.chartId)).flatMap((bubble) =>
            telegramText(bubble, {
              unlinkedLabel: unlinkedMarketSource,
            })
          )
        )
      : input.texts.flatMap((text) =>
          /\]\(https?:\/\//iu.test(text)
            ? telegramText(text)
            : telegramParts(text).map((part) => ({ text: part }))
        );
  if (
    chunks.length === 0 ||
    !Number.isInteger(input.startAt) ||
    input.startAt < 0 ||
    input.startAt > chunks.length
  )
    throw new Error("Invalid Telegram report contents or checkpoint.");
  const chartOrigin = env.TELEGRAM_MINI_APP_ORIGIN;
  const chartId = z.uuid().optional().parse(input.chartId);
  if (chartId && !chartOrigin)
    throw new Error("The Telegram chart viewer is unavailable.");
  // Every physical message gets its own durable checkpoint before the next one starts.
  /* oxlint-disable eslint/no-await-in-loop -- Telegram ordering, grants and leases are checked between individual message sends. */
  for (const [index, chunk] of chunks.entries()) {
    if (index < input.startAt) continue;
    if (index > input.startAt) await delay(1_000);
    if (!(await isInvitedTelegramUser(input.chatId))) return "suppressed";
    const body = {
      chat_id: input.chatId,
      ...chunk,
      ...(input.topicId && { message_thread_id: input.topicId }),
      ...(index === 0 &&
        input.replyToMessageId && {
          reply_parameters: {
            message_id: Number(input.replyToMessageId),
            allow_sending_without_reply: true,
          },
        }),
      ...(index === 0 &&
        chartId && {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "차트 열기",
                  web_app: {
                    url: new URL("/telegram/chart/" + chartId, chartOrigin)
                      .href,
                  },
                },
              ],
            ],
          },
        }),
    };
    await input.beforePart(index);
    const response = await postTelegramText(
      fetchTelegram,
      token,
      body,
      AbortSignal.timeout(45_000),
      index === 0 ? chartId : undefined,
      input.deliveryId + ":preview"
    ).catch(() => {
      throw new TelegramDeliveryUncertain(
        "Telegram did not acknowledge the report message."
      );
    });
    const payload: unknown = await response.json().catch(() => null);
    if (rejected.safeParse(payload).success)
      throw new Error(
        `Telegram report delivery failed (HTTP ${String(response.status)}).`
      );
    const ack = sent.safeParse(payload);
    if (!response.ok || !ack.success)
      throw new TelegramDeliveryUncertain(
        "Telegram report delivery could not be confirmed."
      );
    await input
      .checkpoint(index + 1, ack.data.result.message_id, chunk.text)
      .catch(() => {
        throw new TelegramDeliveryUncertain(
          "Telegram accepted a report message but its checkpoint could not be saved."
        );
      });
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return "delivered";
}
