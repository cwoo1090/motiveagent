import { setTimeout as delay } from "node:timers/promises";
import type { SessionAuthContext } from "eve/context";
import type { Delivery } from "eve/sessions";
import { hasRunningTelegramReply } from "@db/services/telegram-task-control";
import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";
import { readTelegramPilotEnv } from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { fetchTelegram } from "../telegram-transport";

export async function keepTelegramTyping(
  auth: SessionAuthContext,
  delivery: Delivery
) {
  const chatId = auth.principalId.slice("telegram:".length);
  const topicId = Number(auth.attributes.telegramTopicId);
  const messageId = Number(auth.attributes.telegramMessageId);
  const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
  if (
    !token ||
    auth.authenticator !== "telegram-pilot" ||
    auth.principalId !== `telegram:${chatId}` ||
    !/^[1-9]\d*$/u.test(chatId) ||
    !Number.isSafeInteger(topicId) ||
    topicId < 0 ||
    !Number.isSafeInteger(messageId) ||
    messageId < 1
  )
    return;
  const scope = accessScopeForUser(auth.principalId);
  if (auth.attributes.workspaceId !== scope.workspaceId) return;
  const stop = new AbortController();
  const signal = stop.signal;
  const state = { handedOff: false };

  async function observeSettlement() {
    try {
      const result = await delivery.result({ signal });
      if (
        result.status === "completed" &&
        (await hasRunningTelegramReply(
          delivery.sessionId,
          chatId,
          topicId,
          messageId
        ))
      ) {
        state.handedOff = true;
        return;
      }
    } catch {
      // Delivery observation can fail or be aborted while typing is active.
    }
    stop.abort();
  }

  try {
    const settled = observeSettlement();
    // Telegram clears chat actions on delivery and after five seconds. Observe
    // the actual request in the webhook background so model/tool calls never wait.
    // oxlint-disable eslint/no-await-in-loop -- Refresh one action at a time, only while this reply is active.
    while (!signal.aborted) {
      await delay(3000, undefined, { signal });
      const [invited, reset] = await Promise.all([
        isInvitedTelegramUser(chatId),
        telegramConversationForMessage(scope, topicId),
      ]);
      if (
        !invited ||
        String(reset ?? 0) !==
          String(auth.attributes.telegramConversationStart ?? 0) ||
        (state.handedOff &&
          !(await hasRunningTelegramReply(
            delivery.sessionId,
            chatId,
            topicId,
            messageId
          )))
      )
        break;
      signal.throwIfAborted();
      if (!(await showTelegramTyping(chatId, topicId, signal))) break;
    }
    // oxlint-enable eslint/no-await-in-loop
    stop.abort();
    await settled;
  } catch {
    // Losing an ephemeral presence signal must never fail or replay the reply.
  } finally {
    stop.abort();
  }
}

export async function showTelegramTyping(
  chatId: string,
  topicId: number,
  signal?: AbortSignal
) {
  const token = readTelegramPilotEnv().TELEGRAM_BOT_TOKEN;
  if (!token) return false;
  try {
    const timeout = AbortSignal.timeout(2000);
    const response = await fetchTelegram(
      `https://api.telegram.org/bot${token}/sendChatAction`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          action: "typing",
          ...(topicId && { message_thread_id: topicId }),
        }),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      }
    );
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
