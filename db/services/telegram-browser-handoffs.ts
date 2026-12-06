import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import { getInstallationSecrets } from "@db/services/installation-secrets";
import { readTelegramPilotEnv } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";
import { browserLoginHandoffSchema } from "@shared/browser/live-view";

const ticketSchema = browserLoginHandoffSchema
  .pick({ liveViewUrl: true })
  .extend({
    userId: z.string().regex(/^telegram:[1-9]\d*$/u),
    rootSessionId: z.string().min(1),
    expiresAt: z.int().positive(),
    decisionId: z.uuid().optional(),
    externalApproval: z.literal(true).optional(),
    previewFile: z
      .object({ id: z.uuid(), browserSessionId: z.string().min(1) })
      .optional(),
  });
const purpose = Buffer.from("telegram-browser-handoff-v1");

export async function telegramBrowserUrl(input: z.infer<typeof ticketSchema>) {
  const origin =
    readTelegramPilotEnv().TELEGRAM_MINI_APP_ORIGIN ?? applicationOrigin();
  const url = new URL("/telegram/browser", origin);
  if (url.protocol !== "https:") return input.liveViewUrl;
  const { secretEncryptionKey } = await getInstallationSecrets();
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(secretEncryptionKey, "base64"),
    iv
  );
  cipher.setAAD(purpose);
  const body = Buffer.concat([
    cipher.update(JSON.stringify(ticketSchema.parse(input))),
    cipher.final(),
  ]);
  url.searchParams.set(
    "ticket",
    Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")
  );
  return url.href;
}

export async function readTelegramBrowserTicket(
  ticket: string,
  userId: string
) {
  if (!/^[\w-]{40,8000}$/u.test(ticket)) return undefined;
  const { secretEncryptionKey } = await getInstallationSecrets();
  try {
    const bytes = Buffer.from(ticket, "base64url");
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(secretEncryptionKey, "base64"),
      bytes.subarray(0, 12)
    );
    decipher.setAAD(purpose);
    decipher.setAuthTag(bytes.subarray(12, 28));
    const json = Buffer.concat([
      decipher.update(bytes.subarray(28)),
      decipher.final(),
    ]).toString();
    const data = ticketSchema.parse(JSON.parse(json));
    if (data.userId === userId && data.expiresAt > Date.now()) return data;
  } catch {
    return undefined;
  }
  return undefined;
}
