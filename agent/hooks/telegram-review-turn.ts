import { calls } from "eve/events";
import { defineHook } from "eve/hooks";
import { settleWebChatTurnWithoutAnswer } from "@db/services/webchat-delivered";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { completedTelegramReply } from "@agent/lib/telegram-reply";
import { isAcceptedWebChatTask } from "@agent/lib/webchat-visible-answer";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { env } from "@shared/environment";

// Proactive contacts wait while an enrolled conversation has an unfinished
// question. A cancelled, failed or delegated turn has no direct final receipt.
export default defineHook({
  events: {
    async "turn.settled"(event, ctx) {
      if (
        env.MOTIVE_PROACTIVE_REVIEW !== "1" ||
        ctx.channel.kind !== "channel:telegram"
      )
        return;
      const { outcome, turnId } = event.data;
      if (
        outcome === "completed" &&
        completedTelegramReply(ctx.view, turnId) &&
        !calls(ctx.view, { kind: "tool", turnId }).some(isAcceptedWebChatTask)
      )
        return;
      const caller = invitedTelegramPrincipal(ctx);
      if (caller)
        await settleWebChatTurnWithoutAnswer(
          scopeFromPrincipal(caller),
          ctx.session.id,
          turnId
        );
    },
  },
});
