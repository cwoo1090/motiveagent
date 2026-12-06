import { isMotiveChatChannel } from "@shared/chat/channel";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { z } from "zod";
import { defineHook } from "eve/hooks";
import { deliveries, delivery } from "eve/events";
import { chatTaskOrigin } from "@agent/lib/chat-task-origin";
import { deliveredText } from "@agent/lib/content-text";
import { capturePersonalNoteTurn } from "@agent/lib/personal-note-evidence";

const positiveDecimal = z
  .string()
  .regex(/^[1-9]\d{0,15}$/u)
  .transform(Number)
  .pipe(z.int().positive());
const telegramMessage = z.object({
  chat_type: z.literal("private"),
  chat_id: z.string(),
  user_id: z.string(),
  message_id: positiveDecimal,
  message_thread_id: positiveDecimal.optional(),
  telegramConversationStart: positiveDecimal.optional(),
});

export default defineHook({
  events: {
    "delivery.consumed"(event, ctx) {
      const telegram = ctx.channel.kind === "channel:telegram";
      if (!isMotiveChatChannel(ctx.channel.kind) || !event.data.parts.length)
        return;
      const input = delivery(ctx.view, event.data.deliveryId);
      const source = input?.source;
      if (!source || !("channel" in source) || source.hook || source.scheduleId)
        return;
      const caller = ctx.session.auth.current;
      let origin: NonNullable<
        ReturnType<typeof chatTaskOrigin.get>
      >["telegram"];
      if (telegram) {
        const member = invitedTelegramPrincipal(ctx);
        const route = telegramMessage.safeParse(member?.attributes).data;
        if (
          !route ||
          !member ||
          member.principalId !== `telegram:${route.chat_id}` ||
          route.user_id !== route.chat_id ||
          (source.channel !== "channel:telegram" &&
            source.channel !== "telegram")
        )
          return;
        origin = {
          chatId: route.chat_id,
          messageId: route.message_id,
          topicId: route.message_thread_id ?? 0,
          conversationStart: route.telegramConversationStart ?? null,
          sessionId: ctx.session.id,
        };
      }
      const captured =
        caller?.principalType === "user"
          ? capturePersonalNoteTurn(
              ctx.view,
              ctx.session.id,
              event.data.turnId,
              caller.principalId
            )
          : null;
      const admitted =
        captured && !captured.suppress
          ? captured.sources.find(
              (item) =>
                item.kind === "user_message" &&
                item.sourceId === `message:${event.data.deliveryId}`
            )
          : null;
      chatTaskOrigin.update(() => ({
        turnId: event.data.turnId,
        messageId: `${event.data.deliveryId}:user`,
        // A turn can consume several messages. A replay retains its stream position.
        revision: (input.consumedAt ?? ctx.session.turn.sequence) + 1,
        hasEarlierInput: deliveries(ctx.view, {
          turnId: event.data.turnId,
        }).some(
          (item) =>
            item.deliveryId !== event.data.deliveryId &&
            Boolean(item.parts?.length)
        ),
        ...(origin && { telegram: origin }),
        text: deliveredText(event.data.parts).trim() || "첨부 파일",
        ...(event.data.parts.some((part) => part.kind === "file") && {
          hasFiles: true,
        }),
        ...(admitted && {
          memorySource: {
            sourceId: admitted.sourceId,
            observedAt: admitted.observedAt,
          },
        }),
      }));
    },
  },
});
