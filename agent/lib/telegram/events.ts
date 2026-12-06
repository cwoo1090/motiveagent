import { stageTelegramComparison } from "@db/services/telegram-comparison-photos";
import { startTelegramComparisonPhoto } from "./comparison-photo";
import { showTelegramTyping } from "./typing";
import { setTimeout as delay } from "node:timers/promises";
import { trace } from "@opentelemetry/api";
import type { TelegramChannelEvents } from "eve/channels/telegram";
import { call, calls, deliveries } from "eve/events";
import { z } from "zod";
import { isInvitedTelegramUser } from "@db/services/telegram-invitations";
import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import { saveTelegramMessageAnchor } from "@db/services/telegram-message-anchors";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  sentMessages,
  pendingMarketQuotes,
  chatTurnHasFollowUp,
  chatProgressForCall,
  type ChatDelivery,
} from "@shared/chat/deliveries";
import { scopeFromPrincipal } from "../principal-scope";
import { invitedTelegramPrincipal } from "../telegram-principal";
import {
  completedTelegramReply,
  telegramTaskOwnsReply,
} from "../telegram-reply";
import { captureDeliveredTelegramTurn } from "../personal-memory-delivery";
import { withTelegramProgressDeadline } from "../telegram-transport";
import { sendTelegramDelivery, StaleTelegramConversation } from "./delivery";

const typingTimestamp = z
  .string()
  .regex(/^\d{13}$/u)
  .transform(Number);
type DeliveryContext = Parameters<
  NonNullable<TelegramChannelEvents["turn.settled"]>
>[1];

function recordTelegramReceipt(
  ctx: DeliveryContext,
  event: "telegram.progress.accepted" | "telegram.final.first_accepted"
) {
  trace.getActiveSpan()?.addEvent(event);
  console.info("[telegram] delivery receipt", {
    event,
    acceptedAt: new Date().toISOString(),
    requestId: `${ctx.session.id}:${ctx.session.turn.id}`,
  });
}

async function refreshTyping({ channel, session }: DeliveryContext) {
  const actor = session.auth.current;
  if (
    actor?.authenticator === "telegram-pilot" &&
    actor.principalType === "user" &&
    channel.telegram.chatType === "private" &&
    actor.principalId === `telegram:${channel.telegram.chatId}`
  ) {
    const stamp = typingTimestamp.safeParse(
      actor.attributes.telegramTypingRequestedAt
    );
    if (stamp.success) {
      const ageMs = Date.now() - stamp.data;
      // Telegram typing expires after at most five seconds.
      if (ageMs >= 0 && ageMs < 3500) return;
    }
  }
  await channel.telegram.startTyping();
}

async function isPairedConversation({ channel, session }: DeliveryContext) {
  const principal = invitedTelegramPrincipal({ session });
  if (
    !principal ||
    channel.telegram.chatType !== "private" ||
    principal.principalId !== `telegram:${channel.telegram.chatId}`
  )
    return false;
  const [invited, current] = await Promise.all([
    isInvitedTelegramUser(channel.telegram.chatId),
    telegramConversationForMessage(
      accessScopeForUser(principal.principalId),
      channel.state.messageThreadId ?? 0
    ),
  ]);
  if (!invited) return false;
  return current === undefined
    ? principal.attributes.telegramConversationStart === undefined
    : principal.attributes.telegramConversationStart === String(current);
}

function textBubble(
  id: string,
  text: string,
  purpose: ChatDelivery["purpose"]
): ChatDelivery {
  return { id, purpose, parts: [{ type: "text", state: "done", text }] };
}

function messagesForTurn(
  ctx: DeliveryContext,
  turnId: string,
  settled: boolean
) {
  const projected =
    sentMessages(ctx.view, turnId).get(`${turnId}:assistant`) ?? [];
  if (chatTurnHasFollowUp(ctx.view, turnId))
    return projected.filter((message) => message.purpose !== "progress");
  const immediate = projected.filter(
    (message) => message.purpose === "immediate"
  );
  const reply = completedTelegramReply(ctx.view, turnId);
  // The research worker owns its acknowledgement and result. The immediate part
  // of a mixed request still belongs to the parent.
  if (telegramTaskOwnsReply(ctx.view, turnId)) {
    if (!reply && settled) return [];
    if (immediate.length || !reply) return immediate;
    return [textBubble("immediate", reply.text, "immediate")];
  }
  const chartCalls = calls(ctx.view, {
    kind: "tool",
    turnId,
    name: "send_price_chart",
  });
  if (chartCalls.some((item) => !item.outcome && item.state !== "completed"))
    return immediate;
  const legacyChart = chartCalls.some(
    (item) =>
      item.outcome === "completed" &&
      z
        .object({ status: z.literal("chart_ready"), id: z.uuid() })
        .safeParse(item.output).success
  );
  const final = projected.filter(
    (message) =>
      message.purpose !== "immediate" && message.purpose !== "progress"
  );
  if (reply && (legacyChart || !final.length)) {
    const result = [...immediate];
    for (const [index, text] of (reply.bubbles ?? [reply.text]).entries()) {
      const part = textBubble(`final:${String(index)}`, text, "final");
      if (index === 0 && reply.chartId) part.chart = { id: reply.chartId };
      result.push(part);
    }
    return result;
  }
  // Current tool receipts validate the owner's chart. Earlier unscoped
  // histories can attach one only if the chart tool issued it in that turn.
  const scoped = deliveries(ctx.view).some(
    (item) =>
      item.turnId === turnId &&
      item.source &&
      "channel" in item.source &&
      item.source.channel === "channel:telegram"
  );
  if (!scoped) {
    for (const item of final) {
      if (item.chart && item.chart.id !== reply?.chartId) delete item.chart;
    }
  }
  return [...immediate, ...final];
}

async function deliver(
  ctx: DeliveryContext,
  turnId: string,
  messages: ChatDelivery[]
) {
  const actor = invitedTelegramPrincipal({ session: ctx.session });
  if (!actor || !messages.length) return false;
  const scope = scopeFromPrincipal(actor);
  const source = { scope, rootSessionId: ctx.session.id };
  const topicId = ctx.channel.state.messageThreadId ?? 0;
  let confirmed = 0;
  const answerAnchors = new Map<string, string>();
  try {
    for (const item of messages) {
      const target = {
        chatId: ctx.channel.telegram.chatId,
        threadId: topicId ? String(topicId) : undefined,
        replyTo:
          confirmed === 0 && actor.attributes.telegramReplyToMessageId
            ? z.string().safeParse(actor.attributes.telegramMessageId).data
            : undefined,
        async canSend() {
          if (
            item.purpose === "final" &&
            messages[confirmed - 1]?.purpose === "final"
          )
            await delay(1_000);
          return isPairedConversation(ctx);
        },
        async accepted(messageId: string) {
          if (item.purpose === "progress" || item.purpose === "immediate") {
            await showTelegramTyping(ctx.channel.telegram.chatId, topicId);
          }
          if (item.purpose === "progress") {
            recordTelegramReceipt(ctx, "telegram.progress.accepted");
            return;
          }
          if (!confirmed)
            recordTelegramReceipt(ctx, "telegram.final.first_accepted");
          await saveTelegramMessageAnchor(scope, {
            sessionId: ctx.session.id,
            messageId,
            topicId,
            conversationStart: Number(
              actor.attributes.telegramConversationStart ?? 0
            ),
            chartId: item.chart?.id,
          }).catch(() => {
            console.error(
              "Could not record a delivered Telegram message anchor."
            );
          });
        },
      };
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each accepted message must precede the next.
      const sentId = await sendTelegramDelivery(
        target,
        `${ctx.session.id}:${turnId}:${item.id}`,
        item,
        source
      );
      confirmed++;
      if (item.purpose === "final" && sentId) {
        const group = item.id.replace(/:bubble-\d+$/u, "");
        const anchor = answerAnchors.get(group) ?? sentId;
        answerAnchors.set(group, anchor);
        if (item.comparisonImageId || item.comparisonCallId) {
          // A replay returns the original text receipt, even when no new text was sent.
          // oxlint-disable-next-line eslint/no-await-in-loop -- Persist the attachment after Telegram confirms the text.
          const image = await stageTelegramComparison(
            scope,
            ctx.session.id,
            { id: item.comparisonImageId, callId: item.comparisonCallId },
            {
              topicId,
              replyMessageId: Number(anchor),
              conversationStart: actor.attributes.telegramConversationStart
                ? Number(actor.attributes.telegramConversationStart)
                : null,
            }
          );
          if (image) startTelegramComparisonPhoto(image);
        }
      }
    }
  } catch (error) {
    if (error instanceof StaleTelegramConversation) return false;
    trace.getActiveSpan()?.addEvent("telegram.reply.delivery_failed", {
      confirmedBubbles: confirmed,
      totalBubbles: messages.length,
    });
    throw new Error(
      `Telegram reply stopped after ${String(confirmed)} of ${String(messages.length)} confirmed bubbles.`,
      { cause: error }
    );
  }
  return true;
}

export const telegramEvents = {
  "turn.started": (_event, ctx) => refreshTyping(ctx),
  async "call.requested"(event, ctx) {
    const { capability } = event.data;
    if (capability.kind === "tool" && capability.name === "send_message")
      return;
    if (
      capability.kind === "tool" &&
      capability.name === "send-immediate-answer" &&
      event.scope?.turnId
    ) {
      const items = messagesForTurn(ctx, event.scope.turnId, false).filter(
        (item) => item.purpose === "immediate"
      );
      await deliver(ctx, event.scope.turnId, items);
    }
    const turnId = event.scope?.turnId;
    if (
      turnId &&
      capability.kind === "tool" &&
      ["exa_search", "openrouter_web_search", "web_search"].includes(
        capability.name
      )
    ) {
      const tools = calls(ctx.view, { turnId, kind: "tool" });
      if (
        !tools.some((item) =>
          [
            "send_message",
            "start-chat-task",
            "start-chat-tasks",
            "send-immediate-answer",
          ].includes(item.name)
        )
      ) {
        try {
          await withTelegramProgressDeadline(() =>
            deliver(ctx, turnId, [
              textBubble(
                "progress",
                "관련 자료를 확인하고 있어요.",
                "progress"
              ),
            ])
          );
        } catch {
          trace.getActiveSpan()?.addEvent("telegram.progress.unconfirmed");
        }
      }
    }
    await refreshTyping(ctx);
  },
  async "call.settled"(event, ctx) {
    const finished = call(ctx.view, event.data.callId);
    const turnId = finished?.turnId;
    if (!turnId || event.data.outcome !== "completed") return;
    const progress = chatProgressForCall(ctx.view, event.data.callId);
    if (progress) {
      try {
        trace.getActiveSpan()?.addEvent("telegram.progress.submitted");
        // Preserve the receipt used for the first notice and older Telegram turns.
        const id =
          progress.id === `${turnId}:assistant:progress`
            ? "progress"
            : progress.id;
        await withTelegramProgressDeadline(() =>
          deliver(ctx, turnId, [{ ...progress, id }])
        );
      } catch {
        trace.getActiveSpan()?.addEvent("telegram.progress.unconfirmed");
      }
      return;
    }
    const messages = messagesForTurn(ctx, turnId, false);
    if (messages.length) await deliver(ctx, turnId, messages);
    else if (finished.name === "get_market_quote") {
      const quotes = pendingMarketQuotes(ctx.view, turnId);
      await deliver(
        ctx,
        turnId,
        quotes.map((quote) =>
          textBubble(
            `quote:${quote.symbol}:${quote.asOf}`,
            `${quote.symbol} · ${quote.price} ${quote.unit === "POINTS" ? "pt" : quote.unit}\n${quote.asOf}`,
            "immediate"
          )
        )
      );
    }
  },
  "content.completed": () => undefined,
  async "turn.settled"(event, ctx) {
    const { turnId, outcome } = event.data;
    if (outcome === "cancelled") return;
    const messages = messagesForTurn(ctx, turnId, true);
    if (
      !messages.length &&
      outcome === "failed" &&
      !telegramTaskOwnsReply(ctx.view, turnId)
    ) {
      await deliver(ctx, turnId, [
        textBubble(
          "failure",
          "답변을 보내지 못했어요. 잠시 후 다시 시도해 주세요.",
          "final"
        ),
      ]);
      return;
    }
    if (!(await deliver(ctx, turnId, messages)) || outcome !== "completed")
      return;
    trace.getActiveSpan()?.addEvent("telegram.reply.accepted");
    await captureDeliveredTelegramTurn(ctx, turnId).catch(() => {
      console.error("Could not capture the delivered Telegram turn.");
    });
  },
  "session.ended": () => undefined,
} satisfies TelegramChannelEvents;
