import { z } from "zod";
import { telegramRequest } from "@shared/chat/telegram/request";
import { readTelegramPilotEnv } from "@shared/environment";
import type { AccessScope } from "@shared/identity/access-scope";
import type { telegramVaultReplySchema } from "@shared/vault/telegram";
import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";
import {
  deliverTelegramOnce,
  TelegramDeliveryRejected,
} from "@db/services/telegram-deliveries";

export async function sendVaultReceipt(
  scope: AccessScope,
  id: string,
  reply: z.infer<typeof telegramVaultReplySchema>,
  text: string
) {
  const owner = scope.userId.slice("telegram:".length);
  const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
  const topic = Number(reply.topicId ?? 0);
  if (
    !token ||
    !(await isInvitedTelegramUser(owner)) ||
    ((await telegramConversationForMessage(scope, topic)) ?? 0) !==
      Number(reply.conversationStart ?? 0)
  )
    return;
  await deliverTelegramOnce(owner, "vault-verification:" + id, async () => {
    const response = await telegramRequest(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          chat_id: owner,
          message_thread_id: topic || undefined,
          reply_parameters: {
            message_id: Number(reply.messageId),
            allow_sending_without_reply: true,
          },
          text,
        }),
      }
    );
    if (response.status >= 400 && response.status < 500)
      throw new TelegramDeliveryRejected();
    if (!response.ok) throw new Error("Telegram delivery unconfirmed.");
    const sent = z
      .object({
        ok: z.literal(true),
        result: z.object({ message_id: z.int().positive() }),
      })
      .parse(await response.json());
    return String(sent.result.message_id);
  });
}
