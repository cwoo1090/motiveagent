import { setTimeout as delay } from "node:timers/promises";
import { after } from "next/server.js";
import { z } from "zod";
import { loadComparisonPng } from "@db/services/comparison-images";
import { renderComparisonImage } from "@db/services/comparison-image/render";
import {
  claimTelegramComparisonSend,
  dueTelegramComparisons,
  claimTelegramComparisonPreparation,
  settleTelegramComparison,
} from "@db/services/telegram-comparison-photos";
import {
  saveTelegramMessageAnchor,
  readTelegramMessageAnchor,
} from "@db/services/telegram-message-anchors";
import { readTelegramPilotEnv } from "@shared/environment";
import { telegramRequest } from "../telegram-transport";

const accepted = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.int().positive() }),
});
const rejected = z.object({
  ok: z.literal(false),
  error_code: z.int(),
  parameters: z.object({ retry_after: z.int().nonnegative() }).optional(),
});

async function deliver(id: string) {
  const job = await claimTelegramComparisonPreparation(id);
  if (!job) return;
  const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
  if (!token) return;
  const scope = { workspaceId: job.workspaceId, userId: job.userId };
  const chatId = job.userId.slice("telegram:".length);
  // Rendering can fail or be owned by a different instance. No Telegram send is claimed yet.
  let png = (await loadComparisonPng(scope, id))?.png;
  if (!png) {
    await renderComparisonImage(scope, id);
    png = (await loadComparisonPng(scope, id))?.png;
  }
  // Another instance may still own the render lease. Observe it promptly after the text is delivered.
  for (let attempt = 0; !png && attempt < 12; attempt++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Poll a single outstanding leased render.
    await delay(500);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Check after the bounded delay.
    png = (await loadComparisonPng(scope, id))?.png;
  }
  if (!png) return;
  const form = new FormData();
  form.set("chat_id", chatId);
  if (job.topicId) form.set("message_thread_id", String(job.topicId));
  form.set(
    "reply_parameters",
    JSON.stringify({
      message_id: job.replyMessageId,
      allow_sending_without_reply: false,
    })
  );
  form.set(
    "photo",
    new Blob([new Uint8Array(Buffer.from(png, "base64"))], {
      type: "image/png",
    }),
    "comparison.png"
  );
  if (!(await claimTelegramComparisonSend(job))) {
    await settleTelegramComparison(
      id,
      "pending",
      "suppressed",
      undefined,
      job.lease
    );
    return;
  }
  const response = await telegramRequest(
    `https://api.telegram.org/bot${token}/sendPhoto`,
    { method: "POST", body: form, signal: AbortSignal.timeout(20_000) }
  ).catch(() => null);
  const body: unknown = await response?.json().catch(() => null);
  const receipt = accepted.safeParse(body).data;
  if (response?.ok && receipt) {
    await settleTelegramComparison(id, "sending", "sent");
    const generation = job.conversationStart ?? 0;
    const anchor = await readTelegramMessageAnchor(
      scope,
      job.topicId,
      generation,
      String(job.replyMessageId)
    );
    if (anchor)
      await saveTelegramMessageAnchor(scope, {
        ...anchor,
        topicId: job.topicId,
        conversationStart: generation,
        messageId: String(receipt.result.message_id),
      });
    return;
  }
  const refusal = rejected.safeParse(body).data;
  if (
    refusal &&
    refusal.error_code === response?.status &&
    response.status >= 400 &&
    response.status < 500
  ) {
    if (response.status === 429)
      await settleTelegramComparison(
        id,
        "sending",
        "pending",
        Math.max(1, refusal.parameters?.retry_after ?? 60)
      );
    else await settleTelegramComparison(id, "sending", "suppressed");
    return;
  }
  // A lost Bot API response can hide success. Never resend an ambiguous photo.
  await settleTelegramComparison(id, "sending", "uncertain");
}

export function startTelegramComparisonPhoto(id: string) {
  const sending = deliver(id).catch(() => {
    console.warn("[telegram] comparison photo deferred");
  });
  try {
    after(sending);
  } catch {
    /* The scheduled recovery owns remaining work in a standalone runtime. */
  }
}
export async function recoverTelegramComparisonPhotos() {
  const jobs = await dueTelegramComparisons();
  await Promise.allSettled(jobs.map((job) => deliver(job.id)));
}
