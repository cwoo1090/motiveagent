import { postBrowserImage } from "./browser-image";
import { z } from "zod";
import { readTelegramPilotEnv } from "@shared/environment";
import { fetchTelegram } from "../telegram-transport";
import { applicationOrigin } from "@shared/environment/origin";
import {
  readTelegramVaultRequest,
  telegramVaultButtonUrl,
} from "@shared/vault/telegram";
import type { ChatDelivery } from "@shared/chat/deliveries";
import type { JsonObject } from "eve/events";
import {
  deliverTelegramOnce,
  TelegramDeliveryRejected,
} from "@db/services/telegram-deliveries";
import { prepareImageArtifactDelivery } from "../image-artifact/delivery";
import { postTelegramText } from "./chart-preview";
import { telegramSourceLink, telegramText } from "./text";

const responseBody = z.object({
  ok: z.literal(true),
  result: z.object({ message_id: z.int().positive() }),
});

export class StaleTelegramConversation extends TelegramDeliveryRejected {}

interface Target {
  chatId: string;
  replyTo?: string;
  threadId?: string;
  canSend: () => Promise<boolean>;
  accepted?: (messageId: string) => Promise<void>;
}
type ArtifactSource = Parameters<typeof prepareImageArtifactDelivery>[1];

async function post(
  target: Target,
  key: string,
  method: string,
  body: JsonObject | FormData,
  chartId?: string
) {
  async function send() {
    const { TELEGRAM_BOT_TOKEN: token } = readTelegramPilotEnv();
    if (!token)
      throw new TelegramDeliveryRejected("Telegram bot is unconfigured.");
    if (!(await target.canSend())) throw new StaleTelegramConversation();
    const routing = {
      chat_id: target.chatId,
      ...(target.threadId && { message_thread_id: Number(target.threadId) }),
      ...(target.replyTo && {
        reply_parameters: {
          message_id: Number(target.replyTo),
          allow_sending_without_reply: true,
        },
      }),
    };
    if (body instanceof FormData) {
      body.set("chat_id", routing.chat_id);
      if (routing.message_thread_id)
        body.set("message_thread_id", String(routing.message_thread_id));
      if (routing.reply_parameters)
        body.set("reply_parameters", JSON.stringify(routing.reply_parameters));
    }
    const response =
      method === "sendMessage" && !(body instanceof FormData)
        ? await postTelegramText(
            fetchTelegram,
            token,
            { ...body, ...routing, text: z.string().parse(body.text) },
            AbortSignal.timeout(20_000),
            chartId,
            key + ":preview"
          )
        : method === "sendDocument" && body instanceof FormData
          ? await postBrowserImage(
              fetchTelegram,
              token,
              body,
              AbortSignal.timeout(20_000)
            )
          : await fetchTelegram(
              `https://api.telegram.org/bot${token}/${method}`,
              {
                method: "POST",
                redirect: "error",
                signal: AbortSignal.timeout(20_000),
                ...(body instanceof FormData
                  ? { body }
                  : {
                      headers: { "content-type": "application/json" },
                      body: JSON.stringify({ ...body, ...routing }),
                    }),
              }
            );
    if (!response.ok) {
      const message = `Telegram ${method} failed (HTTP ${String(response.status)}).`;
      if (response.status >= 400 && response.status < 500)
        throw new TelegramDeliveryRejected(message);
      throw new Error(message);
    }
    const data = responseBody.parse(await response.json());
    const id = String(data.result.message_id);
    await target.accepted?.(id);
    return id;
  }
  return deliverTelegramOnce(target.chatId, key, send);
}

async function sendText(
  target: Target,
  key: string,
  markdown: string,
  source?: ArtifactSource,
  chartId?: string,
  linkPreview?: boolean
) {
  const artifacts =
    source && markdown.includes("/artifacts/")
      ? await prepareImageArtifactDelivery(markdown, source)
      : undefined;
  const text = artifacts?.text ?? markdown;
  let button;
  if (chartId) {
    const url = new URL(
      `/telegram/chart/${chartId}`,
      readTelegramPilotEnv().TELEGRAM_MINI_APP_ORIGIN ?? applicationOrigin()
    );
    if (url.protocol === "https:")
      button = {
        inline_keyboard: [[{ text: "차트 열기", web_app: { url: url.href } }]],
      };
  } else {
    const url = telegramVaultButtonUrl(markdown, target.chatId);
    if (url) {
      const form = readTelegramVaultRequest(
        new URL(url).searchParams.get("request") ?? ""
      )?.form;
      const label =
        form && form !== "import" && form.kind === "credential"
          ? form.savedId
            ? "저장된 키 확인"
            : "기존 키로 연결"
          : "보안 보관함 열기";
      button = { inline_keyboard: [[{ text: label, web_app: { url } }]] };
    }
  }
  const chunks = linkPreview
    ? [telegramSourceLink(text)]
    : telegramText(
        chartId && !button
          ? `${text}\n\n차트를 열려면 공개 HTTPS 주소가 필요해요.`
          : text
      );
  const buttonChunk = chartId ? 0 : chunks.length - 1;
  // Each Bot API operation has its own receipt so a retry resumes at the missing part.
  /* oxlint-disable eslint/no-await-in-loop -- Telegram must preserve the order of bubbles and attachments. */
  let firstTextId: string | undefined;
  for (const [i, chunk] of chunks.entries()) {
    const messageId = await post(
      target,
      `${key}:text:${String(i)}`,
      "sendMessage",
      {
        ...chunk,
        ...(button && i === buttonChunk && { reply_markup: button }),
      },
      i === buttonChunk ? chartId : undefined
    );
    firstTextId ??= messageId;
  }
  for (const [i, file] of (artifacts?.files ?? []).entries()) {
    const data = new FormData();
    data.set(
      "document",
      new Blob([new Uint8Array(file.data)], { type: file.mimeType }),
      file.filename
    );
    await post(target, `${key}:artifact:${String(i)}`, "sendDocument", data);
  }
  /* oxlint-enable eslint/no-await-in-loop */
  if (artifacts?.failedArtifactIds.length) {
    await post(target, `${key}:missing`, "sendMessage", {
      text: "이미지 첨부를 불러오지 못했어요.",
    });
  }
  return firstTextId;
}

export async function sendTelegramDelivery(
  target: Target,
  key: string,
  delivery: Pick<ChatDelivery, "parts" | "chart" | "keySources">,
  source: ArtifactSource
) {
  let firstTextId: string | undefined;
  let chartId = delivery.chart?.id;
  if (
    chartId &&
    (delivery.chart?.beforeText ||
      !delivery.parts.some((part) => part.type === "text"))
  ) {
    await sendText(target, `${key}:chart`, "차트 열기", source, chartId);
    chartId = undefined;
  }
  // oxlint-disable eslint/no-await-in-loop -- Keep a file after its introduction.
  for (const [index, part] of delivery.parts.entries()) {
    const partKey = `${key}:part:${String(index)}`;
    if (part.type === "text") {
      const id = await sendText(
        target,
        partKey,
        part.text,
        source,
        chartId,
        delivery.keySources?.includes(part.text)
      );
      firstTextId ??= id;
      chartId = undefined;
    } else if (part.type === "file" && part.url) {
      const image = part.mediaType.startsWith("image/");
      const field = image ? "photo" : "document";
      await post(target, partKey, image ? "sendPhoto" : "sendDocument", {
        [field]: part.url,
      });
    }
  }
  // oxlint-enable eslint/no-await-in-loop
  return firstTextId;
}
