import { answerTelegramAppApproval } from "./telegram/app-approval";
import { initializeTelegramFollowUps } from "@db/services/webchat-pilot";
import { runtimePersonalNoteNamespace } from "./personal-note-namespace";
import { handleTelegramApiKey } from "./telegram/api-key";
import { telegramEvents } from "./telegram/events";
import { keepTelegramTyping } from "./telegram/typing";
import { runningTelegramTasks } from "@db/services/telegram-task-control";
import { telegramAlertCommand } from "./telegram-proactive";
import { stopTelegramResearch } from "./telegram-task-stop";
import { stopTelegramTurn } from "./telegram-turn-stop";
import { quotedTelegramReply } from "./telegram-quoted-reply";
import { timingSafeEqual } from "node:crypto";
import {
  rejectedTelegramUpload,
  telegramUploadPolicy,
  verifiedTelegramEnvelope,
  privateTelegramEnvelope,
} from "./telegram-uploads";
import { trace } from "@opentelemetry/api";
import { defaultTelegramAuth, telegramChannel } from "eve/channels/telegram";
import { fetchTelegramWithBrowserPreview } from "./telegram/browser-preview";
import { foregroundMemoryRequest } from "./personal-memory-request";
import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import { isConfiguredTelegramUser } from "@shared/identity/telegram";
import {
  isInvitedTelegramUser,
  redeemTelegramInvitation,
} from "@db/services/telegram-invitations";
import { z } from "zod";
import { env, readTelegramPilotEnv } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";
import { motiveGreeting } from "@shared/chat/greeting";
import { accessScopeForUser } from "@shared/identity/access-scope";

const pilotEnv = readTelegramPilotEnv();
const botUsername =
  pilotEnv.TELEGRAM_BOT_USERNAME?.toLowerCase() ?? "motivetesttestbot";
const chartUrl = pilotEnv.TELEGRAM_MINI_APP_ORIGIN
  ? new URL("/telegram/chart", pilotEnv.TELEGRAM_MINI_APP_ORIGIN).href
  : undefined;
const localSample = Boolean(
  chartUrl &&
  env.NODE_ENV === "development" &&
  !env.VERCEL_ENV &&
  !pilotEnv.TELEGRAM_PILOT_CHAT_ID &&
  !pilotEnv.TELEGRAM_ALLOWED_USER_IDS?.length
);
const webhookSecret = pilotEnv.TELEGRAM_WEBHOOK_SECRET_TOKEN
  ? Buffer.from(pilotEnv.TELEGRAM_WEBHOOK_SECRET_TOKEN)
  : undefined;
const channel = telegramChannel({
  botUsername,
  includeTelegramContext: false,
  async authorizeCallback({ from, message }) {
    if (
      message?.chat.type !== "private" ||
      from.isBot ||
      from.id !== message.chat.id ||
      !message.from?.isBot ||
      message.from.id !== pilotEnv.TELEGRAM_BOT_TOKEN?.split(":")[0] ||
      !(await isInvitedTelegramUser(from.id))
    )
      return null;
    const auth = defaultTelegramAuth({ ...message, from });
    if (!auth) return null;
    const scope = accessScopeForUser(auth.principalId);
    const topic = message.messageThreadId ?? 0;
    const start = await telegramConversationForMessage(scope, topic);
    const messageId = Number(message.messageId);
    if (!Number.isSafeInteger(messageId) || messageId <= (start ?? 0))
      return null;
    return {
      conversationId: start,
      auth: {
        ...auth,
        authenticator: "telegram-pilot",
        attributes: {
          ...auth.attributes,
          conversationChannel: "telegram",
          conversationId: from.id,
          telegramMessageId: message.messageId,
          telegramTopicId: String(topic),
          workspaceId: scope.workspaceId,
          ...(start !== undefined && {
            telegramConversationStart: String(start),
          }),
          ...(!isConfiguredTelegramUser(from.id) && {
            telegramInviteUserId: from.id,
          }),
        },
      },
    };
  },
  api: { fetch: fetchTelegramWithBrowserPreview },
  credentials:
    pilotEnv.TELEGRAM_BOT_TOKEN && webhookSecret
      ? {
          botToken: pilotEnv.TELEGRAM_BOT_TOKEN,
          webhookVerifier(request, body) {
            const header = Buffer.from(
              request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? ""
            );
            if (
              header.length !== webhookSecret.length ||
              !timingSafeEqual(header, webhookSecret)
            )
              return false;
            // Normalize media while retaining the signed button update for authorizeCallback.
            try {
              return privateTelegramEnvelope(verifiedTelegramEnvelope(body));
            } catch {
              return "{}";
            }
          },
        }
      : { webhookVerifier: () => false },
  uploadPolicy: telegramUploadPolicy,
  async onMessage(inbound, message) {
    const { telegram, waitUntil } = inbound;
    if (
      message.chat.type !== "private" ||
      !message.from ||
      message.from.isBot ||
      message.from.id !== message.chat.id
    )
      return null;
    const command = message.text.trim().toLowerCase();
    if (command === "/id" || command === `/id@${botUsername}`) {
      await telegram.sendMessage({
        text: `내 텔레그램 ID는 ${message.from.id}예요.`,
      });
      return null;
    }
    // Keep the payload's original case. An invite is consumed inside the
    // authenticated private webhook, before any user text reaches the model.
    const [commandName, argument, ...extra] = message.text.trim().split(/\s+/u);
    const namedCommand = commandName?.toLowerCase() ?? "";
    const suffix = `@${botUsername}`;
    const commandForBot = namedCommand.endsWith(suffix)
      ? namedCommand.slice(0, -suffix.length)
      : namedCommand;
    const invite =
      commandForBot === "/start" &&
      !extra.length &&
      /^i_[A-Za-z0-9_-]{43}$/u.test(argument ?? "")
        ? argument
        : undefined;
    if (invite) {
      if (
        await redeemTelegramInvitation(
          invite,
          message.from.username,
          message.from.id
        )
      ) {
        await initializeTelegramFollowUps(
          runtimePersonalNoteNamespace(),
          accessScopeForUser(`telegram:${message.from.id}`)
        );
        await telegram.sendMessage({ text: motiveGreeting });
      }
      return null;
    }
    const paired = await isInvitedTelegramUser(message.chat.id);
    if (paired && (await handleTelegramApiKey(telegram, message))) return null;
    if (paired && (command === "/help" || command === `/help@${botUsername}`)) {
      await telegram.sendMessage({
        text: [
          "사진이나 파일을 보내고 궁금한 점을 함께 적어 주세요. 공시 조사, 시세 차트, 표 계산과 예약 검토도 요청할 수 있어요.",
          "이전 분석을 수정하거나 같은 차트를 다시 보려면 해당 메시지에 답장해 주세요.",
          "/tasks · 이 대화의 리서치 작업 보기",
          "/stop · 진행 중인 작업 중지",
          "/schedule · 내 예약 보기",
          "/alerts · 자동 후속 알림 상태 확인 (기본 켜짐)",
          "/alerts_on · 자동 후속 알림 켜기",
          "/alerts_off · 자동 후속 알림 끄기",
        ].join("\n\n"),
      });
      return null;
    }
    if (paired && commandForBot === "/schedule" && !argument) {
      const url = new URL(
        "/telegram/schedule",
        pilotEnv.TELEGRAM_MINI_APP_ORIGIN ?? applicationOrigin()
      );
      if (url.protocol !== "https:") {
        await telegram.sendMessage({
          text: "지금은 예약 화면을 열 수 없어요. 이 채팅에서 예약 목록을 물어볼 수 있어요.",
        });
        return null;
      }
      if (message.messageThreadId)
        url.searchParams.set("topic", String(message.messageThreadId));
      await telegram.sendMessage({
        text: "예약 일정과 다음 실행을 확인할 수 있어요.",
        reply_markup: {
          inline_keyboard: [
            [{ text: "예약 보기", web_app: { url: url.href } }],
          ],
        },
      });
      return null;
    }
    if (command === "/start" || command === `/start@${botUsername}`) {
      if (paired) {
        await initializeTelegramFollowUps(
          runtimePersonalNoteNamespace(),
          accessScopeForUser(`telegram:${message.from.id}`)
        );
        await telegram.sendMessage({ text: motiveGreeting });
      } else if (localSample && chartUrl) {
        await telegram.sendMessage({
          text: "샘플 차트를 열어 보세요.",
          reply_markup: {
            inline_keyboard: [
              [{ text: "차트 열기", web_app: { url: chartUrl } }],
            ],
          },
        });
      }
      return null;
    }
    if (paired && command.startsWith("/alerts")) {
      const status = await telegramAlertCommand(command, message.from.id);
      if (status) await telegram.sendMessage({ text: status });
      return null;
    }
    const listTasks =
      command === "/tasks" || command === `/tasks@${botUsername}`;
    const stop =
      commandForBot === "/stop"
        ? [command, [argument, ...extra].filter(Boolean).join(" ")]
        : undefined;
    if (
      !paired ||
      (!command && !message.caption && !message.attachments.length) ||
      (command.startsWith("/") && !stop && !listTasks)
    )
      return null;
    const uploadError = rejectedTelegramUpload(message.attachments);
    if (uploadError) {
      await telegram.sendMessage({ text: uploadError });
      return null;
    }
    const auth = defaultTelegramAuth(message);
    if (!auth) return null;
    const scope = accessScopeForUser(auth.principalId);
    const messageId = Number(message.messageId);
    if (!Number.isSafeInteger(messageId) || messageId < 1) return null;
    const topicId = message.messageThreadId ?? 0;
    if (listTasks) {
      const start = await telegramConversationForMessage(
        scope,
        topicId,
        messageId
      );
      const tasks = await runningTelegramTasks(
        scope,
        topicId,
        start,
        messageId
      );
      await telegram.sendMessage({
        text: tasks.length
          ? tasks.map(({ title, id }) => `${title}\n/stop ${id}`).join("\n\n")
          : "이 대화에서 진행 중인 리서치가 없어요.",
      });
      return null;
    }
    if (stop) {
      const start = await telegramConversationForMessage(
        scope,
        topicId,
        messageId
      );
      const task = await stopTelegramResearch(
        scope,
        topicId,
        start,
        messageId,
        stop[1]
      );
      const cancelled =
        task === null &&
        !stop[1] &&
        (await stopTelegramTurn(
          (id) => inbound.resolveConversation(id),
          start,
          z.int().positive().safeParse(message.raw.date).data
        ));
      await telegram.sendMessage({
        text:
          task ??
          (cancelled
            ? "현재 답변 생성을 중지했어요."
            : "중지할 실행 중인 답변이 없어요."),
      });
      return null;
    }
    const typingRequestedAt = Date.now();
    trace.getActiveSpan()?.addEvent("telegram.typing.requested");
    waitUntil(telegram.startTyping());
    const [conversationId] = await Promise.all([
      telegramConversationForMessage(scope, topicId, messageId),
      initializeTelegramFollowUps(runtimePersonalNoteNamespace(), scope),
    ]);
    const reply = await quotedTelegramReply(
      message,
      {
        ...auth,
        authenticator: "telegram-pilot",
        attributes: {
          ...auth.attributes,
          conversationChannel: "telegram",
          conversationId: message.chat.id,
          telegramTypingRequestedAt: String(typingRequestedAt),
          telegramMessageId: message.messageId,
          telegramTopicId: String(topicId),
          ...(conversationId !== undefined && {
            telegramConversationStart: String(conversationId),
          }),
          workspaceId: scope.workspaceId,
          ...(!isConfiguredTelegramUser(message.from.id) && {
            telegramInviteUserId: message.from.id,
          }),
          ...(foregroundMemoryRequest(message.text || message.caption) && {
            webChatMemoryWrite: "explicit",
          }),
        },
      },
      conversationId ?? 0
    );
    const quoted = message.replyToMessage;
    if (
      (!quoted ||
        (quoted.from?.isBot &&
          quoted.from.id === pilotEnv.TELEGRAM_BOT_TOKEN?.split(":")[0] &&
          quoted.chat.type === "private" &&
          quoted.chat.id === message.chat.id &&
          (quoted.messageThreadId ?? 0) === topicId &&
          Number(quoted.messageId) < messageId)) &&
      (await answerTelegramAppApproval(
        inbound,
        message,
        reply.auth,
        conversationId
      ))
    )
      return null;
    return { conversationId, ...reply };
  },
  events: telegramEvents,
});

export default {
  ...channel,
  routes: channel.routes.map((route) => {
    if (route.transport === "websocket" || route.method !== "POST")
      return route;
    const handler: typeof route.handler = (request, ctx) =>
      route.handler(request, {
        ...ctx,
        from(address) {
          const session = ctx.from(address);
          return {
            ...session,
            async send(message, options) {
              const receipt = await session.send(message, options);
              if (options.auth)
                ctx.waitUntil(keepTelegramTyping(options.auth, receipt));
              return receipt;
            },
          };
        },
      });
    return Object.assign({}, route, { handler });
  }),
} satisfies typeof channel;
