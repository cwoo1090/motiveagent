import { z } from "zod";
import { readTelegramBrowserTicket } from "@db/services/telegram-browser-handoffs";
import { readTelegramPilotEnv } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { fetchTelegram } from "../telegram-transport";

const outgoing = z.looseObject({
  chat_id: z.union([z.string(), z.int()]).transform(String),
  text: z.string(),
  message_id: z.int().optional(),
  reply_markup: z.object({
    inline_keyboard: z
      .array(z.array(z.record(z.string(), z.unknown())))
      .optional(),
    force_reply: z.boolean().optional(),
  }),
});

// Keep Eve's question registration and callback IDs. A photo returns the same
// Telegram message ID that its native handler uses to route a reply.
export const fetchTelegramWithBrowserPreview: typeof fetch = async (
  input,
  init
) => {
  const endpoint = input instanceof Request ? input.url : input.toString();
  const raw = z.string().safeParse(init?.body).data;
  if (
    init?.method !== "POST" ||
    !raw ||
    !/\/(sendMessage|editMessageText)$/u.test(endpoint) ||
    !raw.includes("/telegram/browser?ticket=")
  )
    return fetchTelegram(input, init);
  const body = outgoing.safeParse(JSON.parse(raw)).data;
  if (!body) return fetchTelegram(input, init);
  const lines = body.text.split("\n\n");
  const index = lines.findIndex((line) =>
    /^https:\/\/[^\s]+\/telegram\/browser\?ticket=/u.test(line)
  );
  const url = URL.parse(lines[index] ?? "");
  const origin =
    readTelegramPilotEnv().TELEGRAM_MINI_APP_ORIGIN ?? applicationOrigin();
  if (
    !url ||
    url.origin !== new URL(origin).origin ||
    url.pathname !== "/telegram/browser"
  )
    return fetchTelegram(input, init);
  const method = (name: string) => endpoint.replace(/\/[^/]+$/u, "/" + name);

  if (endpoint.endsWith("/editMessageText") && body.message_id) {
    return fetchTelegram(method("editMessageReplyMarkup"), {
      ...init,
      body: JSON.stringify({
        chat_id: body.chat_id,
        message_id: body.message_id,
        reply_markup: { inline_keyboard: [] },
      }),
    });
  }
  const userId = "telegram:" + body.chat_id;
  const ticket = await readTelegramBrowserTicket(
    url.searchParams.get("ticket") ?? "",
    userId
  );
  if (!ticket)
    return fetchTelegram(input, {
      ...init,
      body: JSON.stringify({
        chat_id: body.chat_id,
        message_thread_id: body.message_thread_id,
        text: "이 브라우저 입력 요청은 만료되었어요.",
      }),
    });
  const caption = lines.slice(0, index).join("\n\n");
  const openBrowser = [{ text: "브라우저 열기", web_app: { url: url.href } }];
  const answers = body.reply_markup.inline_keyboard ?? [];
  const keyboard = {
    inline_keyboard: ticket.externalApproval
      ? [...answers, openBrowser]
      : [openBrowser, ...answers],
  };
  const routing = {
    chat_id: body.chat_id,
    message_thread_id: body.message_thread_id,
    reply_parameters: body.reply_parameters,
    reply_markup: keyboard,
    protect_content: true,
  };
  if (ticket.previewFile && caption.length <= 1024) {
    const { readHandoffPreview } =
      await import("@agent/subagents/browser-agent/lib/image/preview");
    const file = await readHandoffPreview(
      accessScopeForUser(userId),
      ticket.previewFile.browserSessionId,
      ticket.previewFile.id,
      init.signal ?? undefined
    ).catch(() => {
      console.warn("[browser-input] screenshot unavailable for delivery");
      return undefined;
    });
    if (file) {
      const form = new FormData();
      form.set("caption", caption);
      for (const [key, value] of Object.entries(routing)) {
        if (value !== undefined)
          form.set(
            key,
            z.string().safeParse(value).data ?? JSON.stringify(value)
          );
      }
      form.set(
        "photo",
        new Blob([new Uint8Array(file.bytes)], { type: file.mediaType }),
        file.filename
      );
      const response = await fetchTelegram(method("sendPhoto"), {
        method: "POST",
        body: form,
        signal: init.signal,
      });
      if (response.status !== 400 && response.status !== 413) return response;
    }
  }
  return fetchTelegram(method("sendMessage"), {
    ...init,
    body: JSON.stringify({
      ...routing,
      text:
        caption +
        (ticket.externalApproval
          ? "\n\n미리보기를 불러오지 못했어요."
          : "\n\n미리보기를 불러오지 못했어요. ‘브라우저 열기’에서 현재 화면을 볼 수 있어요."),
    }),
  });
};
