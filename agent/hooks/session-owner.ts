import { isMotiveChatChannel } from "@shared/chat/channel";
import type { AccessScope } from "@shared/identity/access-scope";
import { z } from "zod";
import { saveTelegramMessageAnchor } from "@db/services/telegram-message-anchors";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { defineHook, type HookContext } from "eve/hooks";
import {
  recordSessionUsage,
  recordOwnedChatActivity,
} from "@db/services/chats";
import { chatTaskChannel } from "@db/services/chat-tasks";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import { measuredSessionUsage } from "@agent/lib/session-usage";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";

export default defineHook({
  events: {
    async "session.started"(_event, ctx) {
      const initiator = ctx.session.auth.initiator;
      if (initiator && initiator.authenticator !== "personal-review-worker")
        await claimOwnedSession(scopeFromPrincipal(initiator), ctx.session.id);
    },
    async "delivery.consumed"(_event, ctx) {
      const initiator = ctx.session.auth.initiator;
      if (!initiator || initiator.authenticator === "personal-review-worker")
        return;
      const scope = scopeFromPrincipal(initiator);
      const sessionId = ctx.session.id;
      const channel =
        initiator.authenticator === "chat-task-worker"
          ? chatTaskChannel
          : ctx.channel.kind;
      if (!(await recordOwnedChatActivity(scope, sessionId, channel))) {
        await claimOwnedSession(scope, sessionId);
        if (!(await recordOwnedChatActivity(scope, sessionId, channel))) return;
      }
      if (channel === "channel:telegram") await recordIncomingTelegram(ctx);
    },
    async "turn.settled"(_event, ctx) {
      const initiator = ctx.session.auth.initiator;
      if (!initiator) return;
      const isChatTask = initiator.authenticator === "chat-task-worker";
      if (!isChatTask && !isMotiveChatChannel(ctx.channel.kind)) return;
      try {
        await recordSessionUsage(
          scopeFromPrincipal(initiator),
          ctx.session.id,
          isChatTask ? chatTaskChannel : ctx.channel.kind,
          measuredSessionUsage(ctx.view)
        );
      } catch (error) {
        console.warn("[chat-usage] terminal snapshot could not be saved", {
          sessionId: ctx.session.id,
          cause: error,
        });
      }
    },
  },
});

async function claimOwnedSession(scope: AccessScope, sessionId: string) {
  await ensureScope(scope);
  await claimSession(scope, sessionId);
}

async function recordIncomingTelegram(ctx: HookContext) {
  const actor = invitedTelegramPrincipal(ctx);
  const messageId = z
    .string()
    .regex(/^[1-9]\d*$/u)
    .safeParse(actor?.attributes.telegramMessageId).data;
  if (!actor || !messageId) return;
  await saveTelegramMessageAnchor(scopeFromPrincipal(actor), {
    sessionId: ctx.session.id,
    topicId: Number(actor.attributes.telegramTopicId ?? 0),
    conversationStart: Number(actor.attributes.telegramConversationStart ?? 0),
    messageId,
  });
}
