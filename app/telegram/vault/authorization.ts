import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { readTelegramPilotEnv } from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { readTelegramVaultRequest } from "@shared/vault/telegram";

const miniAppUser = z.object({
  id: z.int().positive(),
  is_bot: z.literal(false).optional(),
});

// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export function authorizeVaultSubmission(request: string, initData: string) {
  const form = readTelegramVaultRequest(request);
  const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
  if (!form || !token || !initData || initData.length > 16_384) return null;
  const fields = new URLSearchParams(initData);
  const hash = fields.get("hash");
  if (
    !hash ||
    !/^[a-f0-9]{64}$/u.test(hash) ||
    fields.size !== new Set(fields.keys()).size
  )
    return null;
  fields.delete("hash");
  fields.sort();
  const signed = Array.from(fields, ([name, value]) => name + "=" + value).join(
    "\n"
  );
  const key = createHmac("sha256", "WebAppData").update(token).digest();
  if (
    !timingSafeEqual(
      createHmac("sha256", key).update(signed).digest(),
      Buffer.from(hash, "hex")
    )
  )
    return null;
  const age = Math.floor(Date.now() / 1000) - Number(fields.get("auth_date"));
  if (!Number.isSafeInteger(age) || age < 0 || age > 1800) return null;
  try {
    const user = miniAppUser.safeParse(JSON.parse(fields.get("user") ?? ""));
    if (!user.success || String(user.data.id) !== form.owner) return null;
    return {
      id: form.id,
      reply: form.reply,
      replaceTokenId: form.replaceTokenId,
      scope: accessScopeForUser(`telegram:${form.owner}`),
      form: form.form,
    };
  } catch {
    return null;
  }
}
