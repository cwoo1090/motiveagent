import { defineHook } from "eve/hooks";
import { archiveConversationTurn } from "@agent/lib/personal-memory-transcript";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";

export default defineHook({
  events: {
    async "turn.settled"(event, ctx) {
      const caller =
        ctx.channel.kind === "channel:telegram"
          ? invitedTelegramPrincipal(ctx)
          : ctx.channel.kind === "channel:eve"
            ? ctx.session.auth.current
            : null;
      if (
        caller?.principalType !== "user" ||
        ctx.session.turn.id !== event.data.turnId
      )
        return;
      try {
        await archiveConversationTurn(
          scopeFromPrincipal(caller),
          ctx.session.id,
          {
            turnId: event.data.turnId,
            turnSequence: ctx.session.turn.sequence,
          },
          ctx.view,
          ctx.occurrence.abortSignal
        );
      } catch {
        // Database driver exceptions can include SQL parameters containing the transcript.
        throw new Error("Could not persist the conversation turn.");
      }
    },
  },
});
