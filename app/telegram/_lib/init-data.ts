import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { readTelegramPilotEnv } from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";

const user = z.object({
  id: z.int().positive(),
  is_bot: z.literal(false).optional(),
});

export async function telegramMiniAppScope(initData: string | null) {
  const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
  if (!token || !initData || initData.length > 16_384) return null;
  const fields = new URLSearchParams(initData);
  const signature = fields.get("hash") ?? "";
  if (
    !/^[a-f0-9]{64}$/u.test(signature) ||
    new Set(fields.keys()).size !== fields.size
  )
    return null;
  fields.delete("hash");
  fields.sort();
  const lines: string[] = [];
  for (const [key, value] of fields) {
    if (!/^[a-z0-9_]+$/u.test(key) || /[\r\n]/u.test(value)) return null;
    lines.push(`${key}=${value}`);
  }
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const expected = createHmac("sha256", secret)
    .update(lines.join("\n"))
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return null;
  const signedAt = fields.get("auth_date") ?? "";
  const age = Math.floor(Date.now() / 1000) - Number(signedAt);
  if (!/^\d{1,11}$/u.test(signedAt) || age < -30 || age > 3600) return null;
  try {
    const identity = user.parse(JSON.parse(fields.get("user") ?? ""));
    const id = String(identity.id);
    return (await isInvitedTelegramUser(id))
      ? accessScopeForUser(`telegram:${id}`)
      : null;
  } catch {
    return null;
  }
}
