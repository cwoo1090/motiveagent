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
          (value) => value && telegramApiKeyInput(value)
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
