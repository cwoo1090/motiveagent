import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import { stagePastedCredential } from "@db/services/vault";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { pastedCredential } from "@shared/vault/chat-credential";
import { credentialService } from "@shared/vault/lookup";
import type { TelegramMessage } from "eve/channels/telegram";
import { extname } from "node:path";
import { z } from "zod";
import { telegramApiKeyInput } from "./telegram/api-key";

const mebibyte = 1024 * 1024;
const mediaByExtension = new Map([
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["png", "image/png"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
  ["pdf", "application/pdf"],
  ["txt", "text/plain"],
  ["csv", "text/csv"],
  ["tsv", "text/tab-separated-values"],
  ["md", "text/markdown"],
  ["json", "application/json"],
  [
    "docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [
    "pptx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ],
]);

export const telegramUploadPolicy = {
  allowedMediaTypes: [...new Set(mediaByExtension.values())],
  maxBytes: 20 * mebibyte,
};

const document = z.looseObject({
  file_name: z.string().optional(),
  mime_type: z.string().optional(),
});
const envelope = z.object({
  message: z.looseObject({ document: document.optional() }).optional(),
  callback_query: z.looseObject({}).optional(),
});

// Telegram may omit mime_type or send application/octet-stream for a known extension.
// Native button presses receive their own private-chat authorization before routing.
export function verifiedTelegramEnvelope(body: string) {
  const update = envelope.safeParse(JSON.parse(body));
  if (!update.success) return "{}";
  // Telegram can include the original user text again in reply_to_message and quote.
  // Remove credential-bearing references before Eve constructs the next turn.
  const message = update.data.message;
  if (message) {
    const reference = z.object({
      text: z.string().optional(),
      caption: z.string().optional(),
    });
    for (const field of [
      "reply_to_message",
      "quote",
      "external_reply",
    ] as const) {
      const quoted = reference.safeParse(message[field]).data;
      if (
        quoted &&
        [quoted.text, quoted.caption].some(
          (value) =>
            value && (telegramApiKeyInput(value) ?? pastedCredential(value))
        )
      ) {
        message[field] = undefined;
        delete message.quote;
      }
    }
  }
  const file = update.data.message?.document;
  if (
    file?.file_name &&
    (!file.mime_type || file.mime_type === "application/octet-stream")
  ) {
    file.mime_type = mediaByExtension.get(
      extname(file.file_name).slice(1).toLowerCase()
    );
  }
  return JSON.stringify(update.data);
}

// Run only after Telegram webhook authentication, before Eve persists the incoming turn.
export async function privateTelegramEnvelope(body: string) {
  const update = envelope.safeParse(JSON.parse(body)).data;
  const message = update?.message;
  if (!message) return body;
  const address = z
    .object({
      from: z.object({
        id: z.int().positive(),
        is_bot: z.literal(false).optional(),
      }),
      chat: z.object({ id: z.int().positive(), type: z.literal("private") }),
      message_id: z.int().positive(),
    })
    .safeParse(message).data;
  if (!address || address.from.id !== address.chat.id) return body;
  const key = z.string().safeParse(message.text).success ? "text" : "caption";
  const raw = z.string().safeParse(message[key]).data;
  if (!raw || !pastedCredential(raw)) return body;
  const legacy = telegramApiKeyInput(raw);
  if (
    legacy?.kind === "key" &&
    legacy.service &&
    !credentialService(legacy.service)
  )
    return body;
  const owner = String(address.chat.id);
  if (!(await isInvitedTelegramUser(owner))) return "{}";
  try {
    const scope = accessScopeForUser("telegram:" + owner);
    const topic =
      z.int().positive().safeParse(message.message_thread_id).data ?? 0;
    const start = await telegramConversationForMessage(
      scope,
      topic,
      address.message_id
    );
    message[key] = await stagePastedCredential(
      scope,
      raw,
      "telegram:" + String(address.message_id),
      ["telegram", topic, start ?? 0].join("/")
    );
  } catch {
    message[key] =
      "비공개 입력을 보관하지 못했습니다. 현재 서비스의 보안 입력 폼을 열어 주세요.";
  }
  delete message.entities;
  delete message.caption_entities;
  return JSON.stringify(update);
}

export function rejectedTelegramUpload(
  attachments: TelegramMessage["attachments"]
) {
  for (const file of attachments) {
    const media = file.mediaType?.toLowerCase() ?? "";
    const name = file.fileName;
    if (
      !telegramUploadPolicy.allowedMediaTypes.includes(media) ||
      (name &&
        (name === "." ||
          name === ".." ||
          /[\\/\p{Cc}]/u.test(name) ||
          name.length > 200))
    ) {
      return "이 형식은 열 수 없어요. 사진, PDF, TXT·CSV·TSV, 또는 DOCX·XLSX·PPTX 파일로 보내 주세요.";
    }
    const image = media.startsWith("image/");
    const limit = image ? 3 : 20;
    if (
      (file.size !== undefined &&
        (!Number.isSafeInteger(file.size) ||
          file.size < 0 ||
          file.size > limit * mebibyte)) ||
      (image && (Number(file.width) > 8000 || Number(file.height) > 8000))
    ) {
      return image
        ? "가로·세로 8,000픽셀 이하, 3 MiB 이하의 사진을 보내 주세요."
        : "20 MiB 이하의 파일을 보내 주세요.";
    }
  }
  return null;
}
