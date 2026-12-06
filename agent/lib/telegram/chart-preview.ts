import { z } from "zod";
import type { JsonObject } from "eve/events";
import { renderChartPreview } from "./render-chart";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  deliverTelegramOnce,
  TelegramDeliveryRejected,
} from "@db/services/telegram-deliveries";

const receipt = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.int().positive() }),
});

export async function postTelegramText(
  send: typeof fetch,
  token: string,
  body: JsonObject & { chat_id: string; text: string },
  signal: AbortSignal,
  chartId: string | undefined,
  previewKey: string
) {
  const endpoint = `https://api.telegram.org/bot${token}/`;
  const sendText = (payload: JsonObject) =>
    send(endpoint + "sendMessage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
  if (!chartId || !body.reply_markup) return sendText(body);
  const preview = await readWorkspacePriceChart(
    accessScopeForUser("telegram:" + body.chat_id),
    chartId
  )
    .then(
      async (snapshot) =>
        snapshot && {
          name: snapshot.name,
          bytes: await renderChartPreview(
            chartId,
            snapshot,
            AbortSignal.any([signal, AbortSignal.timeout(12_000)])
          ),
        }
    )
    .catch(() => null);
  if (!preview) return sendText(body);
  const { text, entities, reply_markup, ...routing } = body;
  const form = new FormData();
  for (const [field, value] of Object.entries({ ...routing, reply_markup })) {
    form.set(field, z.string().safeParse(value).data ?? JSON.stringify(value));
  }
  form.set(
    "photo",
    new Blob([new Uint8Array(preview.bytes)], { type: "image/png" }),
    "chart.png"
  );
  const sendPhoto = () =>
    send(endpoint + "sendPhoto", { method: "POST", body: form, signal });
  if (text.length <= 1024) {
    form.set("caption", text === "차트 열기" ? preview.name : text);
    if (entities) form.set("caption_entities", JSON.stringify(entities));
    return sendPhoto();
  }
  // A photo caption is capped at 1024. Give the extra photo its own receipt
  // so a retry can resume the original, unabridged text part.
  form.set("caption", preview.name);
  let rejected: Response | undefined;
  try {
    await deliverTelegramOnce(body.chat_id, previewKey, async () => {
      const response = await sendPhoto();
      const result: unknown = await response.clone().json();
      if (z.object({ ok: z.literal(false) }).safeParse(result).success) {
        rejected = response;
        throw new TelegramDeliveryRejected(
          "Telegram rejected the chart preview."
        );
      }
      return String(receipt.parse(result).result.message_id);
    });
  } catch (error) {
    if (rejected) return rejected;
    throw error;
  }
  return sendText({ ...routing, text, ...(entities && { entities }) });
}
