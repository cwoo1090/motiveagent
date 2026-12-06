import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { readTelegramPilotEnv } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";
import { vaultEnrollmentFormSchema, type VaultSetupRequest } from "./schema";

export const telegramVaultReplySchema = z.object({
  messageId: z.string().regex(/^[1-9]\d{0,15}$/u),
  topicId: z
    .string()
    .regex(/^\d{1,16}$/u)
    .optional(),
  conversationStart: z
    .string()
    .regex(/^\d{1,16}$/u)
    .optional(),
});

const enrollment = z.strictObject({
  id: z.uuid(),
  owner: z.string().regex(/^[1-9]\d{0,15}$/u),
  replaceTokenId: z
    .string()
    .regex(/^exposed-[a-f0-9]{64}$/u)
    .optional(),
  reply: telegramVaultReplySchema.optional(),
  expires: z.int().positive(),
  form: z.union([z.literal("import"), vaultEnrollmentFormSchema]),
});

function signedRequest(payload: string, botToken: string) {
  return createHmac("sha256", botToken)
    .update("motive-vault-enrollment\0")
    .update(payload)
    .digest();
}

function equalDigest(digest: Buffer, hex: string) {
  return (
    /^[\da-f]{64}$/u.test(hex) &&
    timingSafeEqual(digest, Buffer.from(hex, "hex"))
  );
}

function vaultOrigin() {
  const origin = applicationOrigin();
  return origin.startsWith("https://") ? origin : undefined;
}

export function telegramVaultUrl(
  owner: string,
  form: VaultSetupRequest | "import",
  replaceTokenId?: string,
  reply?: z.infer<typeof telegramVaultReplySchema>
) {
  const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
  if (!token) return undefined;
  const origin = vaultOrigin();
  if (!origin) return undefined;
  const data = enrollment.parse({
    id: randomUUID(),
    owner,
    form,
    replaceTokenId,
    reply,
    expires: Math.floor(Date.now() / 1000) + 3600,
  });
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  const url = new URL("/telegram/vault", origin);
  url.searchParams.set(
    "request",
    payload + "." + signedRequest(payload, token).toString("hex")
  );
  return url.href;
}

export function readTelegramVaultRequest(request: string) {
  const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
  const match = /^([a-zA-Z0-9_-]+)\.([a-f0-9]{64})$/u.exec(request);
  if (!token || request.length > 8192 || !match) return null;
  const [, payload, signature] = match;
  if (
    !payload ||
    !signature ||
    !equalDigest(signedRequest(payload, token), signature)
  )
    return null;
  try {
    const result = enrollment.safeParse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    );
    return result.success && result.data.expires > Date.now() / 1000
      ? result.data
      : null;
  } catch {
    return null;
  }
}

// Only buttons from this installation and for this recipient open the credential form.
export function telegramVaultButtonUrl(text: string, telegramUserId: string) {
  if (
    !text.includes("/telegram/vault?") ||
    !readTelegramPilotEnv().TELEGRAM_BOT_TOKEN
  )
    return undefined;
  const origin = vaultOrigin();
  for (const [value] of text.matchAll(
    /https:\/\/[^\s<>()[\]]+\/telegram\/vault\?request=[A-Za-z0-9_-]+\.[a-f0-9]{64}/gu
  )) {
    const url = URL.parse(value);
    if (
      origin &&
      url?.origin === origin &&
      url.pathname === "/telegram/vault" &&
      !url.username &&
      !url.password &&
      readTelegramVaultRequest(url.searchParams.get("request") ?? "")?.owner ===
        telegramUserId
    )
      return url.href;
  }
  return undefined;
}
