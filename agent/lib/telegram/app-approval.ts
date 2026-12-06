import type {
  TelegramChannelConfig,
  TelegramMessage,
} from "eve/channels/telegram";
import type { Session } from "eve/sessions";
import type { SessionAuthContext } from "eve/context";
import { SessionNotActiveError } from "eve/client";
import { z } from "zod";
import { readTelegramBrowserTicket } from "@db/services/telegram-browser-handoffs";
import {
  browserInputQuestionTitle,
  browserLoginHandoffSchema,
  browserInputLifetimeMs,
} from "@shared/browser/live-view";
import {
  browserDecisionDone,
  browserDecisionQuestion,
} from "../browser-decision";
import { appApprovalDone, appApprovalResponse } from "../browser-app-approval";

type Inbound = Parameters<NonNullable<TelegramChannelConfig["onMessage"]>>[0];
const quotedKeyboard = z.object({
  reply_markup: z.object({
    inline_keyboard: z.array(
      z.array(z.object({ web_app: z.object({ url: z.string() }).optional() }))
    ),
  }),
});

async function openApprovalQuestions(session: Session, sentAt: number) {
  let lines = 48;
  let previousStart: number | undefined;
  // Read back through the lifetime of a handoff, including settlements, so a
  // long-running conversation doesn't need a full replay for a plain reply.
  const cutoff = Date.now() - browserInputLifetimeMs;
  const signal = AbortSignal.timeout(12000);
  for (;;) {
    const questions = new Map<string, string>();
    let start: number | undefined;
    let firstAt = Infinity;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Expand only when the previous slice did not reach the expiry window.
    for await (const event of session.stream({
      startIndex: -lines,
      follow: false,
      signal,
    })) {
      const at = Date.parse(event.meta.at);
      start ??= event.meta.position.line;
      firstAt = Math.min(firstAt, at);
      if (event.type === "interaction.settled")
        questions.delete(event.data.interactionId);
      if (
        event.type !== "interaction.opened" ||
        at < cutoff ||
        Math.floor(at / 1000) > sentAt
      )
        continue;
      const { request, origin, interactionId } = event.data;
      if (
        origin?.call?.name !== "run_browser" ||
        request.kind !== "question" ||
        request.title !== browserInputQuestionTitle ||
        !request.options?.some((o) => o.id === appApprovalDone.id)
      )
        continue;
      const url = URL.parse(request.prompt.split("\n\n").at(-1) ?? "");
      if (
        url &&
        (url.pathname === "/telegram/browser" ||
          browserLoginHandoffSchema.shape.liveViewUrl.safeParse(url.href)
            .success)
      )
        questions.set(interactionId, url.href);
    }
    if (!start || start === previousStart || firstAt <= cutoff)
      return questions;
    previousStart = start;
    lines *= 2;
  }
}

export async function answerTelegramAppApproval(
  inbound: Inbound,
  message: TelegramMessage,
  auth: SessionAuthContext,
  conversationId?: number
) {
  const answer = appApprovalResponse(message.text);
  const sentAt = z.int().positive().safeParse(message.raw.date).data;
  if (!sentAt || message.attachments.length) return false;
  const quoted = message.replyToMessage;
  const keyboard = quotedKeyboard.safeParse(message.raw.reply_to_message).data;
  if (quoted && !quoted.from?.isBot) return false;
  const quotedUrl = keyboard?.reply_markup.inline_keyboard
    .flat()
    .map((button) => URL.parse(button.web_app?.url ?? ""))
    .find((url) => url?.pathname === "/telegram/browser");
  if (!answer && !quotedUrl) return false;
  try {
    if (quotedUrl && quoted && message.text.trim()) {
      const ticket = await readTelegramBrowserTicket(
        quotedUrl.searchParams.get("ticket") ?? "",
        auth.principalId
      );
      // Never route an answer to an expired browser photo into a newer question.
      if (!ticket) {
        await inbound.telegram.sendMessage({
          text: "이 브라우저 안내는 만료됐어요. 현재 작업의 안내에서 선택해 주세요.",
        });
        return true;
      }
      if (ticket.decisionId) {
        const session = await inbound.resolveConversation(conversationId);
        const question =
          session?.id === ticket.rootSessionId
            ? await browserDecisionQuestion(
                session,
                ticket.decisionId,
                AbortSignal.timeout(8000)
              )
            : undefined;
        if (!session || !question?.open) {
          await inbound.telegram.sendMessage({
            text: "이 선택 요청은 이미 끝났어요. 현재 작업의 안내에서 선택해 주세요.",
          });
          return true;
        }
        await session.respond(
          [
            {
              interactionId: question.interactionId,
              ...(message.text.trim() === "직접 선택 완료"
                ? { optionId: browserDecisionDone(ticket.decisionId).id }
                : message.text.trim() === "작업 중단"
                  ? { optionId: "browser-input-cancel" }
                  : { text: message.text.trim() }),
            },
          ],
          {
            auth,
            idempotencyKey: `telegram:${message.chat.id}:${message.messageId}`,
          }
        );
        return true;
      }
    }
    if (!answer) return false;
    const session = await inbound.resolveConversation(conversationId);
    if (!session) return false;
    const questions = await openApprovalQuestions(session, sentAt);
    const matches = [...questions].filter(
      ([, url]) =>
        !quoted ||
        (quoted.text ?? "").split(/\s+/u).includes(url) ||
        keyboard?.reply_markup.inline_keyboard
          .flat()
          .some((button) => button.web_app?.url === url)
    );
    const verified = await Promise.all(
      matches.map(async ([id, url]) => {
        // When a Mini App origin is unavailable, the verified workflow uses a
        // Kernel link. Only a question recorded by this session can supply it.
        if (browserLoginHandoffSchema.shape.liveViewUrl.safeParse(url).success)
          return id;
        const ticket = await readTelegramBrowserTicket(
          new URL(url).searchParams.get("ticket") ?? "",
          auth.principalId
        );
        return ticket?.rootSessionId === session.id ? id : undefined;
      })
    );
    const pending = verified.filter((id) => id !== undefined);
    if (pending.length > 1) {
      await inbound.telegram.sendMessage({
        text: "인증을 기다리는 작업이 여러 개예요. 해당 안내 메시지의 버튼을 눌러 주시거나 그 메시지에 답장해 주세요.",
      });
      return true;
    }
    const id = pending[0];
    if (!id) return false;
    // Match Eve's ordinary Telegram message key so a webhook retry after a
    // button or text settlement cannot start another turn for this message.
    await session.respond([{ interactionId: id, ...answer }], {
      auth,
      idempotencyKey: `telegram:${message.chat.id}:${message.messageId}`,
    });
    return true;
  } catch (error) {
    if (SessionNotActiveError.is(error)) return false;
    throw error;
  }
}
