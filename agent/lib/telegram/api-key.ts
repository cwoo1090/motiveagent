import { z } from "zod";
import type { TelegramHandle, TelegramMessage } from "eve/channels/telegram";
import { saveExposedApiKey } from "@db/services/vault";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { requestsNoRetention } from "@shared/personal-memory/retention";
import { apiKeyValueSchema } from "@shared/vault/schema";
import {
  readTelegramVaultRequest,
  telegramVaultUrl,
} from "@shared/vault/telegram";

// Recognize credentials at ingress, before a Telegram message becomes an Eve turn.
// Service names in replies and unencrypted metadata come only from this table or a signed form.
const formats = [
  ["Telegram", /\b\d{6,16}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/gu],
  ["GitHub", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/gu],
  ["Anthropic", /\bsk-ant-[A-Za-z0-9_-]{16,}/gu],
  ["OpenRouter", /\bsk-or-v1-[A-Za-z0-9_-]{16,}/gu],
  ["OpenAI", /\bsk-(?!(?:ant-|or-v1-))[A-Za-z0-9_-]{16,}/gu],
  ["Google", /\bAIza[A-Za-z0-9_-]{35}/gu],
  ["Stripe", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/gu],
] as const;
const assignment =
  /(?:api[ _-]*(?:key|키)|에이피아이\s*키)(?:는|은|가|이)?\s*([:=]|\s)\s*["'`]?([^\s"'`<>]+)/giu;
const opaque = /^[A-Za-z0-9_.+=~/-]{20,}$/u;
const replyKeyboard = z.object({
  reply_markup: z.object({
    inline_keyboard: z.array(
      z.array(z.object({ web_app: z.object({ url: z.string() }).optional() }))
    ),
  }),
});

export function telegramApiKeyInput(text: string, requestedService?: string) {
  const matches = new Map<string, string>();
  for (const [service, format] of formats) {
    for (const [key] of text.matchAll(format)) matches.set(key, service);
  }
  for (const match of text.matchAll(assignment)) {
    // Korean postpositions can immediately follow the ASCII credential.
    const key = match[2]?.match(/^[!-~]+/u)?.[0];
    if (
      key &&
      !matches.has(key) &&
      (match[1]?.trim() || (key.length >= 12 && /\d/u.test(key)))
    ) {
      matches.set(key, requestedService ?? "");
    }
  }
  const raw = text.trim();
  if (
    !matches.size &&
    !raw.includes("://") &&
    (requestedService !== undefined
      ? /^[!-~]{12,}$/u.test(raw)
      : opaque.test(raw) && /[A-Za-z]/u.test(raw) && /[\d_+=]/u.test(raw))
  ) {
    if (requestedService === undefined) return { kind: "uncertain" } as const;
    matches.set(raw, requestedService);
  }
  if (!matches.size) return undefined;
  if (matches.size > 1 || requestsNoRetention(text))
    return { kind: "uncertain" } as const;
  for (const [key, service] of matches) {
    if (apiKeyValueSchema.safeParse(key).success)
      return {
        kind: "key",
        key,
        service: service || requestedService,
      } as const;
  }
  return { kind: "uncertain" } as const;
}

function requestedApiService(message: TelegramMessage) {
  if (!message.replyToMessage?.from?.isBot) return undefined;
  const keyboard = replyKeyboard.safeParse(message.raw.reply_to_message).data;
  for (const button of keyboard?.reply_markup.inline_keyboard.flat() ?? []) {
    const request =
      button.web_app &&
      URL.parse(button.web_app.url)?.searchParams.get("request");
    const grant = request && readTelegramVaultRequest(request);
    if (
      grant &&
      grant.owner === message.chat.id &&
      grant.form !== "import" &&
      grant.form.kind === "token"
    )
      return grant.form.label ?? "";
  }
  return undefined;
}

export async function handleTelegramApiKey(
  telegram: TelegramHandle,
  message: TelegramMessage
) {
  const input = telegramApiKeyInput(
    message.text || message.caption,
    requestedApiService(message)
  );
  if (!input) return false;
  const owner = message.chat.id;
  const service =
    input.kind === "key" && input.service ? input.service : undefined;
  let replaceTokenId: string | undefined;
  let notice =
    "키로 보이는 내용이 있어 이 메시지를 대화에 추가하지 않았어요. 실제 키를 보냈다면 발급처에서 폐기하고 새 키를 금고에 등록해 주세요.";
  if (input.kind === "key") {
    try {
      replaceTokenId = await saveExposedApiKey(
        accessScopeForUser("telegram:" + owner),
        message.messageId,
        service ?? "API key",
        input.key
      );
      if (!replaceTokenId) return true;
      notice =
        "채팅으로 보낸 API 키를 금고에 암호화해 저장했어요. 발급처에서 이 키를 지금 폐기하고, 새 키를 아래 버튼으로 교체해 주세요.";
    } catch {
      notice =
        "API 키를 금고에 저장하지 못했어요. 발급처에서 채팅에 보낸 키를 폐기하고 새 키를 금고에 등록해 주세요.";
    }
  }
  const url = telegramVaultUrl(
    owner,
    { kind: "token", target: "vault", label: service },
    replaceTokenId
  );
  await telegram.sendMessage({
    text: url
      ? notice
      : notice.replace("아래 버튼으로 교체해", "금고에서 교체해") +
        " 지금은 금고 링크를 열 수 없어요.",
    ...(url && {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: replaceTokenId ? "새 키로 교체" : "금고에 API 키 등록",
              web_app: { url },
            },
          ],
        ],
      },
    }),
  });
  return true;
}
