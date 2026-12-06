import { telegramBrowserUrl } from "@db/services/telegram-browser-handoffs";
import type { saveExposedApiKey } from "@db/services/vault";
import { stageTelegramComparison } from "@db/services/telegram-comparison-photos";
import { startTelegramComparisonPhoto } from "@agent/lib/telegram/comparison-photo";
import type { readWorkspacePriceChart } from "@db/services/price-charts";
import { initializeTelegramFollowUps } from "@db/services/webchat-pilot";
import { stopTelegramResearch } from "@agent/lib/telegram-task-stop";
import {
  hasRunningTelegramReply,
  runningTelegramTasks,
} from "@db/services/telegram-task-control";
import { z } from "zod";
import type {
  saveTelegramMessageAnchor,
  readTelegramMessageAnchor,
} from "@db/services/telegram-message-anchors";
import type { FetchFileFunction, RouteHandlerArgs } from "eve/channels";
import type { JsonObject } from "eve/events";
import type { Session } from "eve/sessions";
import type * as CompiledChannel from "../../../node_modules/eve/dist/src/channel/compiled-channel.js";
import type { deliverTelegramOnce } from "@db/services/telegram-deliveries";
import type {
  TelegramChannelConfig,
  TelegramChannelState,
  TelegramChatType,
  TelegramHandle,
} from "eve/channels/telegram";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { isConfiguredTelegramUser } from "@shared/identity/telegram";
import {
  isInvitedTelegramUser,
  redeemTelegramInvitation,
} from "@db/services/telegram-invitations";
import { telegramConversationForMessage } from "@db/services/telegram-conversations";
import { ensureScope } from "@db/services/scope";
import { captureDeliveredTelegramTurn } from "@agent/lib/personal-memory-delivery";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { viewOf } from "@tests/helpers/session-view";

vi.mock("@db/services/telegram-comparison-photos", () => ({
  stageTelegramComparison: vi.fn<typeof stageTelegramComparison>(),
}));
vi.mock("@agent/lib/telegram/comparison-photo", () => ({
  startTelegramComparisonPhoto: vi.fn<typeof startTelegramComparisonPhoto>(),
}));
vi.mock(import("@db/services/price-charts"), async (original) => ({
  ...(await original()),
  readWorkspacePriceChart: vi.fn<typeof readWorkspacePriceChart>(
    async () => null
  ),
}));

const capture = vi.hoisted(() => {
  const configs: TelegramChannelConfig[] = [];
  const handles: TelegramHandle[] = [];
  return { configs, handles };
});

vi.mock(import("eve/channels/telegram"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    telegramChannel(config: TelegramChannelConfig = {}) {
      capture.configs.push(config);
      return original.telegramChannel({
        ...config,
        onMessage(ctx, message) {
          capture.handles.push(ctx.telegram);
          return config.onMessage?.(ctx, message) ?? null;
        },
      });
    },
  };
});

vi.mock(import("@db/services/webchat-pilot"), async (original) => ({
  ...(await original()),
  initializeTelegramFollowUps: vi.fn<typeof initializeTelegramFollowUps>(),
}));

vi.mock(import("@db/services/telegram-task-control"), () => ({
  runningTelegramTasks: vi.fn<typeof runningTelegramTasks>(),
  hasRunningTelegramReply: vi
    .fn<typeof hasRunningTelegramReply>()
    .mockResolvedValue(false),
}));

vi.mock(import("@db/services/telegram-invitations"), () => ({
  isInvitedTelegramUser: vi.fn<typeof isInvitedTelegramUser>(),
  redeemTelegramInvitation: vi.fn<typeof redeemTelegramInvitation>(),
}));
vi.mock(import("@db/services/telegram-conversations"), () => ({
  telegramConversationForMessage:
    vi.fn<typeof telegramConversationForMessage>(),
}));
vi.mock(import("@db/services/scope"), () => ({
  ensureScope: vi.fn<typeof ensureScope>(),
}));
vi.mock(import("@agent/lib/personal-memory-delivery"), () => ({
  captureDeliveredTelegramTurn: vi
    .fn<typeof captureDeliveredTelegramTurn>()
    .mockResolvedValue(undefined),
}));

vi.mock("@db/services/telegram-message-anchors", () => ({
  saveTelegramMessageAnchor: vi
    .fn<typeof saveTelegramMessageAnchor>()
    .mockResolvedValue(undefined),
  readTelegramMessageAnchor: vi
    .fn<typeof readTelegramMessageAnchor>()
    .mockResolvedValue(undefined),
}));

vi.mock(import("@agent/lib/telegram-task-stop"), () => ({
  stopTelegramResearch: vi.fn<typeof stopTelegramResearch>(),
}));
const resolveConversation =
  vi.fn<RouteHandlerArgs<TelegramChannelState>["resolveSession"]>();

const receipts = vi.hoisted(() => new Map<string, string>());
vi.mock(import("@db/services/telegram-deliveries"), async (original) => ({
  ...(await original()),
  deliverTelegramOnce: vi.fn<typeof deliverTelegramOnce>(
    async (chatId, key, send) => {
      const prior = receipts.get(chatId + key);
      if (prior) return prior;
      const messageId = await send();
      receipts.set(chatId + key, messageId);
      return messageId;
    }
  ),
}));
const { isCompiledChannel } = await vi.importActual<typeof CompiledChannel>(
  new URL("./channel/compiled-channel.js", import.meta.resolve("eve")).pathname
);
const send = vi.fn<typeof fetch>();
const secret = "test-webhook-secret";
const saveExposed = vi.hoisted(() => vi.fn<typeof saveExposedApiKey>());
vi.mock(import("@db/services/vault"), async (original) => ({
  ...(await original()),
  saveExposedApiKey: saveExposed,
}));
const forbidden = vi.fn<() => never>(() => {
  throw new Error("Unexpected Eve route operation.");
});
type From = RouteHandlerArgs<TelegramChannelState>["from"];
const dispatch = vi.fn<ReturnType<From>["send"]>();
const respondToButton = vi.fn<ReturnType<From>["respond"]>();
const from = vi.fn<From>(() => ({
  cancel: forbidden,
  clear: forbidden,
  compact: forbidden,
  create: forbidden,
  end: forbidden,
  respond: respondToButton,
  send: dispatch,
}));

describe("Telegram pilot", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    receipts.clear();
    vi.mocked(initializeTelegramFollowUps).mockResolvedValue({
      available: true,
      enabled: true,
    });
    vi.mocked(stopTelegramResearch).mockResolvedValue(null);
    resolveConversation.mockResolvedValue(undefined);
    vi.mocked(isInvitedTelegramUser).mockImplementation(async (id) =>
      isConfiguredTelegramUser(id)
    );
    vi.mocked(redeemTelegramInvitation).mockResolvedValue(false);
    capture.configs.length = 0;
    capture.handles.length = 0;
    send.mockImplementation(async () =>
      Response.json({ ok: true, result: { message_id: 2 } })
    );
    dispatch.mockResolvedValue({
      deliveryId: "delivery-1",
      sessionId: "session-1",
      result: async () => ({
        deliveryId: "delivery-1",
        sessionId: "session-1",
        status: "completed",
        outcome: "handled",
        sessionEnded: false,
        interactions: [],
        reply: undefined,
        data: undefined,
      }),
      stream: forbidden,
    });
    vi.stubGlobal("fetch", send);
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", undefined);
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-bot-token");
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET_TOKEN", secret);
    vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "https://charts.example");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it("captures a private API credential before the model turn and returns an owner-bound rotation button", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    vi.stubEnv("BETTER_AUTH_URL", "https://motive.example");
    const value = "sk-proj-" + "test1234".repeat(4);
    const id = "exposed-" + "a".repeat(64);
    saveExposed.mockResolvedValue(id);
    await deliver(value);
    expect(saveExposed).toHaveBeenCalledExactlyOnceWith(
      accessScopeForUser("telegram:123"),
      "1",
      "OpenAI",
      value
    );
    expect(dispatch).not.toHaveBeenCalled();
    const body = z
      .object({
        text: z.string(),
        reply_markup: z.object({
          inline_keyboard: z.array(
            z.array(z.object({ web_app: z.object({ url: z.url() }) }))
          ),
        }),
      })
      .parse(await telegramReply().json());
    expect(body.text).toContain("폐기");
    expect(JSON.stringify(body)).not.toContain(value);
    const link = body.reply_markup.inline_keyboard[0]?.[0]?.web_app.url;
    const { readTelegramVaultRequest } = await import("@shared/vault/telegram");
    expect(
      readTelegramVaultRequest(
        new URL(link ?? "").searchParams.get("request") ?? ""
      )
    ).toMatchObject({
      owner: "123",
      replaceTokenId: id,
      form: { kind: "token", label: "OpenAI" },
    });
    await deliver(value, { chatId: 432, userId: 432 });
    expect(saveExposed).toHaveBeenCalledTimes(1);
    saveExposed.mockRejectedValueOnce(new Error("offline"));
    send.mockClear();
    await deliver(value, { messageId: 3 });
    expect(await telegramReply().text()).toContain("저장하지 못");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("initializes an invited private account on start and ordinary questions, without enrolling bystanders", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    await deliver("/start");
    expect(initializeTelegramFollowUps).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      accessScopeForUser("telegram:123")
    );
    vi.mocked(initializeTelegramFollowUps).mockClear();
    await deliver("삼성전자 차트");
    expect(initializeTelegramFollowUps).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      accessScopeForUser("telegram:123")
    );
    vi.mocked(initializeTelegramFollowUps).mockClear();
    await deliver("/start", { chatId: 432, userId: 432 });
    expect(initializeTelegramFollowUps).not.toHaveBeenCalled();
  });

  it("shows capabilities and only the invited chat's active research without a model turn", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    vi.mocked(runningTelegramTasks).mockResolvedValue([
      { title: "실적 비교", id: "task-id", sessionId: "test-session" },
    ]);
    await deliver("/help");
    const help = z
      .object({ text: z.string() })
      .parse(await telegramReply().json());
    expect(help.text).toContain("/alerts_on");
    expect(help.text).not.toContain("/new");
    send.mockClear();
    await deliver("/tasks", { messageId: 8 });
    expect(runningTelegramTasks).toHaveBeenCalledWith(
      accessScopeForUser("telegram:123"),
      0,
      undefined,
      8
    );
    expect(
      z.object({ text: z.string() }).parse(await telegramReply().json()).text
    ).toContain("/stop task-id");
    await deliver("/tasks", { chatId: 456, userId: 456 });
    expect(runningTelegramTasks).toHaveBeenCalledTimes(1);
    expect(from).not.toHaveBeenCalled();
  });

  it.each(["/start", "/start@motivetesttestbot"])(
    "sends a Mini App button for %s in a private chat",
    async (command) => {
      const response = await deliver(command);

      expect(response.status).toBe(200);
      expect(from).not.toHaveBeenCalled();
      await expect(telegramReply().json()).resolves.toEqual({
        link_preview_options: { is_disabled: true },
        chat_id: "123",
        text: "샘플 차트를 열어 보세요.",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "차트 열기",
                web_app: { url: "https://charts.example/telegram/chart" },
              },
            ],
          ],
        },
      });
    }
  );

  it("opens the schedule Mini App for the invited private topic without a model turn", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    await webhook({
      message: {
        chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false },
        message_id: 7,
        message_thread_id: 15,
        text: "/schedule@motivetesttestbot",
      },
    });
    await expect(telegramReply().json()).resolves.toMatchObject({
      chat_id: "123",
      message_thread_id: 15,
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "예약 보기",
              web_app: {
                url: "https://charts.example/telegram/schedule?topic=15",
              },
            },
          ],
        ],
      },
    });
    send.mockClear();
    await deliver("/schedule", { chatId: 456, userId: 456 });
    expect(send).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it.each([
    ["/start", "group"],
    ["/start@motivetesttestbot", "supergroup"],
    ["/start", "channel"],
    ["/start@otherbot", "private"],
    ["내 계좌를 보여줘", "private"],
  ] as const)(
    "ignores %s in a %s chat without pairing",
    async (command, type) => {
      const response = await deliver(command, { type });

      expect(response.status).toBe(200);
      expect(from).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it("starts typing while a question's conversation lookup runs and acknowledges durable ingress without waiting for Telegram", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    const typing = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(typing.promise);
    const lookup = Promise.withResolvers<number | undefined>();
    vi.mocked(telegramConversationForMessage).mockReturnValueOnce(
      lookup.promise
    );
    const background: Promise<unknown>[] = [];
    const response = webhook(
      {
        message: {
          chat: { id: 123, type: "private" },
          from: { id: 123, is_bot: false },
          message_id: 17,
          message_thread_id: 9,
          text: "첫 질문",
        },
      },
      secret,
      background
    );
    try {
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledOnce();
      });
      const [endpoint, options] = send.mock.calls[0] ?? [];
      expect(endpoint).toBe(
        "https://api.telegram.org/bottest-bot-token/sendChatAction"
      );
      await expect(new Response(options?.body).json()).resolves.toEqual({
        action: "typing",
        chat_id: "123",
        message_thread_id: 9,
      });
      expect(background).toHaveLength(1);
      expect(ensureScope).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      lookup.resolve(undefined);
      expect((await response).status).toBe(200);
      expect(dispatch).toHaveBeenCalledOnce();
    } finally {
      lookup.resolve(undefined);
      typing.resolve(Response.json({ ok: true, result: true }));
      await Promise.all(background);
    }
  });

  it("renews typing during a slow reply and a research handoff, then stops in the originating topic", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    const result =
      Promise.withResolvers<
        Awaited<ReturnType<Awaited<ReturnType<typeof dispatch>>["result"]>>
      >();
    dispatch.mockResolvedValueOnce({
      deliveryId: "d",
      sessionId: "s",
      stream: forbidden,
      result: () => result.promise,
    });
    const background: Promise<unknown>[] = [];
    const question = {
      message: {
        chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false },
        message_id: 88,
        message_thread_id: 9,
        text: "리서치 부탁해요",
      },
    };
    expect((await webhook(question, secret, background)).status).toBe(200);
    await vi.waitFor(
      () => {
        expect(send).toHaveBeenCalledTimes(2);
      },
      { timeout: 5500 }
    );
    vi.mocked(hasRunningTelegramReply)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    result.resolve({
      deliveryId: "d",
      sessionId: "s",
      status: "completed",
      outcome: "handled",
      sessionEnded: false,
      interactions: [],
      reply: undefined,
      data: undefined,
    });
    await Promise.all(background);
    expect(hasRunningTelegramReply).toHaveBeenCalledWith("s", "123", 9, 88);
    expect(send).toHaveBeenCalledTimes(3);
    await Promise.all(
      send.mock.calls.map(async ([, options]) => {
        await expect(new Response(options?.body).json()).resolves.toMatchObject(
          {
            chat_id: "123",
            message_thread_id: 9,
            action: "typing",
          }
        );
      })
    );
    vi.mocked(hasRunningTelegramReply).mockResolvedValue(false);
  }, 18000);

  it("acknowledges a public search before results and posts it once on replay", async () => {
    const scope = { runId: "run-1", turnId: "turn-1" };
    const [requested] = completedCall("exa_search", {}, scope);
    const { events, ctx } = await pairedEventContext(viewOf([requested]));
    await events["call.requested"]?.(requested[0], ctx);
    await events["call.requested"]?.(requested[0], ctx);
    const messages = send.mock.calls.filter(
      ([url]) =>
        url === "https://api.telegram.org/bottest-bot-token/sendMessage"
    );
    expect(messages).toHaveLength(1);
    await expect(
      new Response(messages[0]?.[1]?.body).json()
    ).resolves.toMatchObject({
      text: "관련 자료를 확인하고 있어요.",
    });
  });

  it("skips duplicate turn and call typing only while the verified webhook request is fresh", async () => {
    const { events, ctx } = await pairedEventContext(viewOf([]));
    const requestedAt = Number(
      ctx.session.auth.current.attributes.telegramTypingRequestedAt
    );
    expect(requestedAt).toBeGreaterThan(Date.now() - 3500);
    const { id: turnId } = ctx.session.turn;
    const started = {
      type: "turn.started",
      data: { cause: { deliveryId: "delivery-1" }, follows: null, turnId },
    } as const;
    const call = completedCall(
      "get_market_quote",
      {},
      { runId: "run-1", turnId }
    )[0][0];
    const now = vi.spyOn(Date, "now").mockReturnValue(requestedAt + 3499);
    try {
      await events["turn.started"]?.(started, ctx);
      await events["call.requested"]?.(call, ctx);
      expect(send).not.toHaveBeenCalled();
      now.mockReturnValue(requestedAt + 3500);
      await events["turn.started"]?.(started, ctx);
      await events["call.requested"]?.(call, ctx);
      const outgoing = completedCall(
        "send_message",
        {},
        { runId: "run-1", turnId }
      )[0][0];
      await events["call.requested"]?.(outgoing, ctx);
      expect(send).toHaveBeenCalledTimes(2);
      for (const [endpoint] of send.mock.calls) {
        expect(endpoint).toBe(
          "https://api.telegram.org/bottest-bot-token/sendChatAction"
        );
      }
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    ["legacy", {}, "telegram-pilot"],
    [
      "future clock",
      { telegramTypingRequestedAt: "9999999999999" },
      "telegram-pilot",
    ],
    ["handover", undefined, "scheduled-run"],
  ] as const)(
    "preserves native typing for %s current auth even with a freshly stamped initiator",
    async (_label, attributes, authenticator) => {
      const { events, ctx } = await pairedEventContext(viewOf([]));
      const current = {
        ...ctx.session.auth.current,
        attributes: attributes ?? ctx.session.auth.current.attributes,
        authenticator,
      };
      await events["turn.started"]?.(
        {
          type: "turn.started",
          data: {
            cause: { deliveryId: "delivery-1" },
            follows: null,
            turnId: ctx.session.turn.id,
          },
        },
        {
          ...ctx,
          session: { ...ctx.session, auth: { ...ctx.session.auth, current } },
        }
      );
      expect(send).toHaveBeenCalledOnce();
    }
  );

  it("stamps only replies to this bot in the authenticated private chat", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "999:fake");
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    const question = {
      chat: { type: "private", id: 123 },
      from: { id: 123, is_bot: false },
      text: "이 결과를 이어서 봐줘",
    };
    const quote = {
      chat: question.chat,
      from: { id: 999, is_bot: true },
      message_id: 90,
    };
    const references = [
      quote,
      { ...quote, from: { id: 998, is_bot: true } },
      { ...quote, chat: { type: "private", id: 888 } },
    ];
    for (const [index, reply] of references.entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- preserve distinct inbound message order
      await webhook({
        message: {
          ...question,
          message_id: 100 + index,
          reply_to_message: reply,
        },
      });
    }
    expect(
      dispatch.mock.calls.map(
        ([, delivery]) => delivery.auth?.attributes.telegramReplyToMessageId
      )
    ).toEqual(["90", undefined, undefined]);
  });

  it("admits the question even when the typing request fails", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    send.mockRejectedValueOnce(new Error("Chat action unavailable"));
    expect((await deliver("현재가를 알려줘")).status).toBe(200);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("skips typing and dispatch for an invalid message ID", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    expect((await deliver("질문", { messageId: 0 })).status).toBe(200);
    expect(send).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("ignores retired reset commands and continues the existing conversation", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    vi.stubEnv("TELEGRAM_BOT_USERNAME", "motivetesttestbot");
    await deliver("/new", { messageId: 10 });
    await deliver("/new@motivetesttestbot", { messageId: 11 });
    expect(send).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(telegramConversationForMessage).not.toHaveBeenCalled();

    vi.mocked(telegramConversationForMessage).mockResolvedValueOnce(7);
    await deliver("이어서 보자", { messageId: 12 });
    expect(from.mock.calls).toEqual([["123::7"]]);
    expect(
      dispatch.mock.calls[0]?.[1].auth?.attributes.telegramConversationStart
    ).toBe("7");
  });

  it("does not send a late answer from the previous conversation after a reset", async () => {
    const { ctx, events } = await pairedEventContext(viewOf([]));
    vi.mocked(telegramConversationForMessage).mockResolvedValueOnce(8);
    await events["turn.settled"]?.(
      {
        type: "turn.settled",
        scope: { turnId: ctx.session.turn.id },
        data: {
          turnId: ctx.session.turn.id,
          outcome: "failed",
          error: { code: "FAILED", message: "old failure" },
        },
      },
      ctx
    );
    expect(send).not.toHaveBeenCalled();
    expect(captureDeliveredTelegramTurn).not.toHaveBeenCalled();
  });

  it("keeps one durable delivery identity across webhook retries", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    expect((await deliver("차트를 보여줘")).status).toBe(200);
    expect((await deliver("차트를 보여줘")).status).toBe(200);
    expect((await deliver("다른 차트", { messageId: 2 })).status).toBe(200);
    expect(
      dispatch.mock.calls.map(([, options]) => options.idempotencyKey)
    ).toEqual(["telegram:123:1", "telegram:123:1", "telegram:123:2"]);
  });

  it("asks Telegram to retry when durable message ingress fails", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    dispatch.mockRejectedValueOnce(new Error("Temporary inbox failure"));
    expect((await deliver("다시 시도할 질문")).status).toBe(503);
    expect((await deliver("다시 시도할 질문")).status).toBe(200);
    expect(dispatch.mock.calls[0]?.[1].idempotencyKey).toBe(
      dispatch.mock.calls[1]?.[1].idempotencyKey
    );
  });

  it("routes successive private texts to the paired Telegram user's own workspace and session", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "");
    expect((await deliver("안녕하세요")).status).toBe(200);
    expect(
      (await deliver("삼성전자 현재가는요?", { messageId: 2 })).status
    ).toBe(200);
    expect(dispatch.mock.calls.map(([message]) => message)).toEqual([
      "안녕하세요",
      "삼성전자 현재가는요?",
    ]);
    for (const [, { auth, state }] of dispatch.mock.calls) {
      expect(auth).toMatchObject({
        authenticator: "telegram-pilot",
        principalId: "telegram:123",
        principalType: "user",
        attributes: {
          workspaceId: accessScopeForUser("telegram:123").workspaceId,
        },
      });
      expect(state).toMatchObject({ chatId: "123", chatType: "private" });
    }
    expect(from.mock.calls[0]).toEqual(from.mock.calls[1]);
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["", "/start"],
    ["https://charts.example", "/start@motivetesttestbot"],
  ])(
    "greets the paired user with chart origin %j on %s",
    async (origin, command) => {
      vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
      vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", origin);
      expect((await deliver(command)).status).toBe(200);
      expect(from).not.toHaveBeenCalled();
      await expect(telegramReply().json()).resolves.toEqual({
        link_preview_options: { is_disabled: true },
        chat_id: "123",
        text: "반가워요, 모티브예요 👋\n요즘 주식 뭐 보고 있어요?\n하이닉스, 반도체, 미장… 뭐든 편하게 얘기해줘요!",
      });
    }
  );

  it.each([
    { type: "group" },
    { type: "supergroup" },
    { type: "channel" },
    { chatId: 234 },
    { userId: 234 },
    { userId: null },
    { isBot: true },
  ] as const)(
    "does not dispatch an unpaired sender or non-private chat %o",
    async (options) => {
      vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
      const response = await deliver("테스트", options);
      expect(response.status).toBe(200);
      expect(from).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it("provisions distinct private workspaces and sessions for two invited production users", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "123, 234");
    const responses = await Promise.all(
      [123, 234, 345].map((id) =>
        deliver("거래량 차트를 보여줘", { chatId: id, userId: id })
      )
    );
    expect(responses.map(({ status }) => status)).toEqual([200, 200, 200]);
    expect(
      dispatch.mock.calls.map(([, { auth }]) => auth?.principalId)
    ).toEqual(["telegram:123", "telegram:234"]);
    expect(ensureScope).not.toHaveBeenCalled();
    expect(from.mock.calls[0]).not.toEqual(from.mock.calls[1]);
  });
  it("redeems the exact private sender's invite and never forwards the token to a model session", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    const token = "i_" + "Ab_".repeat(14) + "X";
    const privateUser = { id: 234, is_bot: false, username: "Fixture_User" };
    const text = `/start ${token}`;
    const payload = {
      message: {
        chat: { id: 234, type: "private" },
        from: privateUser,
        message_id: 1,
        text,
      },
    };
    await webhook(payload, "wrong");
    await webhook({
      message: { ...payload.message, chat: { id: 345, type: "private" } },
    });
    await webhook({
      message: { ...payload.message, chat: { id: 234, type: "group" } },
    });
    expect(redeemTelegramInvitation).not.toHaveBeenCalled();
    expect(initializeTelegramFollowUps).not.toHaveBeenCalled();
    vi.mocked(redeemTelegramInvitation).mockResolvedValueOnce(true);
    await webhook(payload);
    expect(initializeTelegramFollowUps).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      accessScopeForUser("telegram:234")
    );
    expect(redeemTelegramInvitation).toHaveBeenCalledExactlyOnceWith(
      token,
      "Fixture_User",
      "234"
    );
    expect(send).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    vi.mocked(isInvitedTelegramUser).mockResolvedValueOnce(true);
    await deliver("안녕하세요", { chatId: 234, userId: 234, messageId: 2 });
    expect(dispatch.mock.calls[0]?.[1].auth).toMatchObject({
      principalId: "telegram:234",
      attributes: {
        workspaceId: accessScopeForUser("telegram:234").workspaceId,
        telegramInviteUserId: "234",
      },
    });
  });

  it("lets a human read only their own ID before invitation", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    await deliver("/id");
    await expect(telegramReply().json()).resolves.toEqual({
      link_preview_options: { is_disabled: true },
      chat_id: "123",
      text: "내 텔레그램 ID는 123예요.",
    });
    send.mockClear();
    await deliver("/id", { userId: 234 });
    await deliver("/id", { isBot: true });
    await deliver("/id", { type: "group" });
    expect(send).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(ensureScope).not.toHaveBeenCalled();
  });

  it.each(["", "incorrect"])(
    "rejects an unverified webhook",
    async (header) => {
      vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
      const response = await deliver("삼성전자", { header });
      expect(response.status).toBe(401);
      expect(from).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it.each(["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET_TOKEN"])(
    "keeps the paired webhook disabled when %s is missing",
    async (name) => {
      vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
      vi.stubEnv(name, "");
      expect((await deliver("삼성전자")).status).toBe(401);
      expect(from).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it("ignores uninvited starts without a chart origin", async () => {
    vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "");
    expect((await deliver("/start")).status).toBe(200);
    expect(from).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["arbitrary", "eve:0", "eve_auth:0"])(
    "ignores verified callback %s before Eve can resume a session",
    async (data) => {
      vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
      const update = {
        callback_query: {
          data,
          from: { id: 123, is_bot: false },
          id: "callback-1",
          message: { chat: { id: 123, type: "private" }, message_id: 1 },
        },
      };
      expect((await webhook(update)).status).toBe(200);
      expect((await webhook(update, "incorrect")).status).toBe(401);
      expect(from).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    }
  );

  it("binds a button to the invited user's current topic, reset and posted prompt", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "777:test");
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    vi.mocked(telegramConversationForMessage).mockResolvedValueOnce(5);
    const update = {
      callback_query: {
        data: "eve:0",
        from: { id: 123, is_bot: false },
        id: "cb-1",
        message: {
          chat: { id: 123, type: "private" },
          from: { id: 777, is_bot: true },
          message_id: 8,
          message_thread_id: 3,
        },
      },
    };
    expect((await webhook(update)).status).toBe(200);
    const call = respondToButton.mock.calls[0];
    const auth = call?.[1].auth;
    if (!call || !auth) throw new Error("Expected a native button answer.");
    expect(call[1]).toMatchObject({
      auth: {
        authenticator: "telegram-pilot",
        principalId: "telegram:123",
        attributes: {
          telegramTopicId: "3",
          telegramConversationStart: "5",
          workspaceId: accessScopeForUser("telegram:123").workspaceId,
        },
      },
      state: { replyToBotMessageId: "8" },
      idempotencyKey: "telegram:123:answer:8",
    });
    const { default: channel } = await import("@agent/channels/telegram");
    if (!isCompiledChannel(channel) || !channel.adapter.deliver)
      throw new Error("Missing native Telegram adapter.");
    const button = { interactionId: "confirm-1", optionId: "approve" };
    const payload = { answers: call[0], state: call[1].state };
    const nativeContext = {
      session: { id: "session-1", auth: { current: auth, initiator: auth } },
      state: {
        hitlCallbacks: { "eve:0": button },
        hitlPrompts: { "confirm-1": { messageId: "8" } },
      },
      ctx: {
        get: forbidden,
        require: forbidden,
        has: forbidden,
        set: forbidden,
        ensure: forbidden,
      },
    };
    expect(await channel.adapter.deliver(payload, nativeContext)).toMatchObject(
      { answers: [button] }
    );
    nativeContext.state.hitlPrompts["confirm-1"].messageId = "9";
    expect(
      await channel.adapter.deliver(payload, nativeContext)
    ).toBeUndefined();
    vi.mocked(isInvitedTelegramUser).mockResolvedValue(false);
    await webhook(update);
    expect(respondToButton).toHaveBeenCalledOnce();
  });

  it.each<{ payload: JsonObject; type: string; caption: string }>([
    {
      payload: { document: { file_id: "file-1", file_name: "test.pdf" } },
      type: "application/pdf",
      caption: "파일을 설명해줘",
    },
    {
      payload: {
        document: {
          file_id: "file-1",
          file_name: "table.csv",
          mime_type: "application/octet-stream",
        },
      },
      type: "text/csv",
      caption: "표의 합계",
    },
    {
      payload: {
        photo: [{ file_id: "file-1", file_size: 100, width: 10, height: 10 }],
      },
      type: "image/jpeg",
      caption: "",
    },
  ])(
    "delivers a private $type file reference together with its caption",
    async ({ payload, type, caption }) => {
      vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
      expect(
        (
          await webhook({
            message: {
              chat: { id: 123, type: "private" },
              from: { id: 123, is_bot: false },
              message_id: 1,
              ...payload,
              caption,
            },
          })
        ).status
      ).toBe(200);
      expect(dispatch).toHaveBeenCalledOnce();
      const parts = z
        .array(
          z.looseObject({
            type: z.string(),
            data: z.instanceof(URL).optional(),
          })
        )
        .parse(dispatch.mock.calls[0]?.[0]);
      expect(parts.at(-1)?.data?.protocol).toBe("telegram-file:");
      expect(parts.at(-1)).toMatchObject({ type: "file", mediaType: type });
      expect(
        parts.filter((part) => part.type === "text").map((part) => part.text)
      ).toEqual(caption ? [caption] : []);
      const body = JSON.stringify(dispatch.mock.calls[0]?.[0]);
      expect(body).toContain("telegram-file:file-1");
      expect(body).not.toContain("test-bot-token");
    }
  );

  it.each([
    { id: 999, type: "private", size: 100, reply: false },
    { id: 123, type: "group", size: 100, reply: false },
    { id: 123, type: "private", size: 21 * 1024 * 1024, reply: true },
  ])(
    "rejects unauthorized or oversized uploads before download",
    async ({ id, type, size, reply }) => {
      vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
      await webhook({
        message: {
          chat: { id, type },
          from: { id, is_bot: false },
          message_id: 1,
          document: {
            file_id: "file-1",
            file_name: "test.pdf",
            file_size: size,
          },
        },
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(reply ? 1 : 0);
      expect(
        reply
          ? z.object({ text: z.string() }).parse(await telegramReply().json())
              .text
          : ""
      ).toBe(reply ? "20 MiB 이하의 파일을 보내 주세요." : "");
    }
  );

  it("binds a late comparison to the first confirmed answer rather than its source or follow-up, including replay", async () => {
    const scope = { runId: "run-1", turnId: "turn-1" },
      deliveryId = "inbound";
    const lines: Parameters<typeof viewOf>[0][number][] = [
      [
        {
          type: "delivery.admitted",
          data: { deliveryId, source: { channel: "channel:telegram" } },
        },
      ],
      [
        {
          type: "turn.started",
          data: { turnId: scope.turnId, cause: { deliveryId }, follows: null },
        },
      ],
      [
        {
          type: "delivery.consumed",
          data: {
            deliveryId,
            turnId: scope.turnId,
            parts: [{ kind: "text", text: "재무제표 분석" }],
          },
        },
      ],
      [
        {
          type: "model.requested",
          data: { runId: scope.runId, owner: { turnId: scope.turnId } },
        },
      ],
    ];
    const { ctx, events } = await pairedEventContext(viewOf(lines));
    let sequence = 80;
    send.mockImplementation(async () =>
      Response.json({ ok: true, result: { message_id: ++sequence } })
    );
    const imageId = "12345678-1234-4567-8123-123456789abc";
    vi.mocked(stageTelegramComparison).mockResolvedValue(imageId);
    const final = completedCall(
      "send_message",
      {
        kind: "message",
        purpose: "final",
        bubbles: ["나루가 3%p 높아요.", "다른 분기도 볼까요?"],
      },
      scope,
      "answer",
      { kind: "message", purpose: "final" }
    );
    lines.push(...final);
    ctx.view = viewOf(lines);
    await events["call.settled"]?.(final[1][0], ctx);
    expect(send).toHaveBeenCalledTimes(2);
    expect(startTelegramComparisonPhoto).not.toHaveBeenCalled();
    const figure = completedCall(
      "prepare_comparison_image",
      { comparisonImageId: imageId },
      scope
    );
    lines.push(...figure);
    ctx.view = viewOf(lines);
    await events["call.settled"]?.(figure[1][0], ctx);
    expect(stageTelegramComparison).toHaveBeenCalledWith(
      accessScopeForUser("telegram:123"),
      "session-1",
      { id: imageId, callId: undefined },
      { topicId: 0, conversationStart: null, replyMessageId: 81 }
    );
    expect(startTelegramComparisonPhoto).toHaveBeenCalledWith(imageId);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("uses the same visible sequence for a live Telegram turn as WebChat, including replays", async () => {
    const scope = { runId: "run-1", turnId: "turn-1" };
    const deliveryId = "inbound";
    const lines: Parameters<typeof viewOf>[0][number][] = [
      [
        {
          type: "delivery.admitted",
          data: { deliveryId, source: { channel: "channel:telegram" } },
        },
      ],
      [
        {
          type: "turn.started",
          data: { turnId: scope.turnId, cause: { deliveryId }, follows: null },
        },
      ],
      [
        {
          type: "delivery.consumed",
          data: {
            deliveryId,
            turnId: scope.turnId,
            parts: [{ kind: "text", text: "시세와 공시 확인" }],
          },
        },
      ],
      [
        {
          type: "model.requested",
          data: { runId: scope.runId, owner: { turnId: scope.turnId } },
        },
      ],
    ];
    const { ctx, events } = await pairedEventContext(viewOf(lines));
    const progress = completedCall(
      "send_message",
      { kind: "message", purpose: "progress", text: "공시를 확인할게요." },
      scope,
      "progress",
      { kind: "message", purpose: "progress", text: "공시를 확인할게요." }
    );
    const quote = completedCall(
      "get_market_quote",
      {
        status: "available",
        symbol: "ABC",
        price: "12.34",
        unit: "USD",
        asOf: "2026-09-01T13:00:00Z",
      },
      scope,
      "quote",
      { showWhileWorking: true }
    );
    const bubbles = [
      "매출은 늘었어요.",
      "마진은 낮아졌어요.",
      "영업이익도 볼까요?",
    ];
    const final = completedCall(
      "send_message",
      { kind: "message", purpose: "final", bubbles },
      scope,
      "final",
      { kind: "message", purpose: "final", bubbles: bubbles.slice(0, 2) }
    );
    lines.push(progress[0], quote[0], progress[1]);
    ctx.view = viewOf(lines);
    await events["call.settled"]?.(progress[1][0], ctx);
    await events["call.settled"]?.(progress[1][0], ctx);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toBe(
      "https://api.telegram.org/bottest-bot-token/sendChatAction"
    );
    lines.push(quote[1]);
    ctx.view = viewOf(lines);
    await events["call.settled"]?.(quote[1][0], ctx);
    expect(send).toHaveBeenCalledTimes(4);
    lines.push(...final);
    ctx.view = viewOf(lines);
    await events["call.settled"]?.(final[1][0], ctx);
    const ended = {
      type: "turn.settled",
      scope,
      data: { outcome: "completed", turnId: scope.turnId },
    } as const;
    lines.push([ended]);
    ctx.view = viewOf(lines);
    await events["turn.settled"]?.(ended, ctx);
    const sent = await Promise.all(
      send.mock.calls
        .filter(
          ([url]) =>
            url === "https://api.telegram.org/bottest-bot-token/sendMessage"
        )
        .map(
          async ([, init]) =>
            z
              .object({ text: z.string() })
              .parse(await new Response(init?.body).json()).text
        )
    );
    expect(sent).toEqual([
      "공시를 확인할게요.",
      "ABC · 12.34 USD\n2026-09-01T13:00:00Z",
      ...bubbles,
    ]);
  });

  it("sends one blank line between adjacent bullets in the same Telegram message", async () => {
    const scope = { runId: "run-1", turnId: "turn-1" };
    const final = completedCall(
      "send_message",
      {
        kind: "message",
        purpose: "final",
        text: "- **매출** 증가\n- 비용 감소",
      },
      scope
    );
    const { ctx, events } = await pairedEventContext(
      viewOf([
        [
          {
            type: "model.requested",
            data: { runId: scope.runId, owner: { turnId: scope.turnId } },
          },
        ],
        ...final,
      ])
    );
    await events["call.settled"]?.(final[1][0], ctx);
    expect(send).toHaveBeenCalledOnce();
    await expect(
      new Response(send.mock.calls[0]?.[1]?.body).json()
    ).resolves.toMatchObject({
      text: "• 매출 증가\n\n• 비용 감소",
      entities: [{ type: "bold", offset: 2, length: 2 }],
    });
  });

  it.each(["final", "progress", "worker acknowledgement"] as const)(
    "delivers %s after a follow-up once without resending the first message",
    async (kind) => {
      const turnId = "turn-1";
      const channel = "channel:telegram";
      const input = (deliveryId: string, text: string) =>
        [
          [
            {
              type: "delivery.admitted",
              data: { deliveryId, source: { channel } },
            },
          ],
          [
            {
              type: "delivery.consumed",
              data: { deliveryId, turnId, parts: [{ kind: "text", text }] },
            },
          ],
        ] as const;
      const firstInput = input("first", "첫 질문");
      const lines: Parameters<typeof viewOf>[0][number][] = [
        firstInput[0],
        [
          {
            type: "turn.started",
            data: { turnId, cause: { deliveryId: "first" }, follows: null },
          },
        ],
        firstInput[1],
      ];
      const { events, ctx } = await pairedEventContext(viewOf(lines));
      expect(capture.configs.at(-1)?.turnPolicy ?? "steer").toBe("steer");
      const addReply = (runId: string, text: string, updateWorker = false) => {
        const scope = { turnId, runId };
        const receipt = completedCall(
          updateWorker ? "update-chat-task" : "send_message",
          updateWorker
            ? { status: "running", acknowledgement: text }
            : {
                kind: "message",
                purpose: kind === "final" ? "final" : "progress",
                text,
              },
          scope,
          runId
        );
        lines.push(
          [{ type: "model.requested", data: { runId, owner: { turnId } } }],
          ...receipt
        );
        ctx.view = viewOf(lines);
        return receipt[1][0];
      };
      const first = addReply("run-1", "첫 답변이에요.");
      await events["call.settled"]?.(first, ctx);
      lines.push(...input("second", "두 번째 질문"));
      const second = addReply(
        "run-2",
        "두 번째 답변이에요.",
        kind === "worker acknowledgement"
      );
      await events["call.settled"]?.(second, ctx);
      await events["call.settled"]?.(second, ctx);
      const texts = await Promise.all(
        send.mock.calls
          .filter(
            ([url]) =>
              url === "https://api.telegram.org/bottest-bot-token/sendMessage"
          )
          .map(
            async ([, init]) =>
              z
                .object({ text: z.string() })
                .parse(await new Response(init?.body).json()).text
          )
      );
      expect(texts).toEqual(["첫 답변이에요.", "두 번째 답변이에요."]);
    }
  );

  it.each([200, 429])(
    "posts progress while a sibling lookup is pending and sends the final answer after progress HTTP %i",
    async (status) => {
      const scope = { runId: "run-1", turnId: "turn-1" };
      const progress = {
        kind: "message",
        purpose: "progress",
        text: "코스피를 어제 종가와 비교해 볼게요.",
      };
      const started = [
        {
          type: "model.requested",
          data: { runId: scope.runId, owner: { turnId: scope.turnId } },
        },
      ] as const;
      const lookup = completedCall("get_market_quote", {}, scope);
      const first = completedCall("send_message", progress, scope, "first", {
        purpose: progress.purpose,
        text: progress.text,
      });
      const repeated = completedCall(
        "send_message",
        { ...progress, text: "계속 확인할게요." },
        scope,
        "second",
        { purpose: "progress", text: "계속 확인할게요." }
      );
      // Tool results can settle in the opposite order to their requests.
      const pending = [started, lookup[0], first[0], ...repeated];
      const { events, ctx } = await pairedEventContext(viewOf(pending));
      const settled = events["call.settled"];
      if (!settled) throw new Error("Missing Telegram progress handler.");
      await settled(repeated[1][0], ctx);
      expect(send).not.toHaveBeenCalled();
      if (status === 429) {
        send.mockResolvedValueOnce(
          Response.json(
            { ok: false, error_code: 429, parameters: { retry_after: 0 } },
            { status }
          )
        );
      }
      await settled(first[1][0], {
        ...ctx,
        view: viewOf([...pending, first[1]]),
      });
      expect(send).toHaveBeenCalledTimes(status === 200 ? 2 : 1);
      expect(
        await new Response(send.mock.calls[0]?.[1]?.body).json()
      ).toMatchObject({ text: progress.text });
      expect(captureDeliveredTelegramTurn).not.toHaveBeenCalled();

      const answer = {
        kind: "message",
        purpose: "final",
        text: "전일 대비 0.6% 올랐어요.",
      };
      const final = completedCall("send_message", answer, scope, "answer");
      const finished = {
        ...ctx,
        view: viewOf([...pending, first[1], lookup[1], ...final]),
      };
      await settled(final[1][0], finished);
      await events["turn.settled"]?.(
        {
          type: "turn.settled",
          scope,
          data: { turnId: scope.turnId, outcome: "completed" },
        },
        finished
      );
      expect(send).toHaveBeenCalledTimes(status === 200 ? 3 : 2);
      expect(
        await new Response(send.mock.calls.at(-1)?.[1]?.body).json()
      ).toMatchObject({ text: answer.text });
      expect(captureDeliveredTelegramTurn).toHaveBeenCalledOnce();
    }
  );

  it("leaves the acknowledgement to a research handoff requested in the same step", async () => {
    const scope = { runId: "run-1", turnId: "turn-1" };
    const handoff = completedCall(
      "start-chat-task",
      { status: "acknowledged" },
      scope
    );
    const progress = completedCall(
      "send_message",
      { kind: "message", purpose: "progress", text: "조사해 볼게요." },
      scope
    );
    const view = viewOf([
      [
        {
          type: "model.requested",
          data: { runId: scope.runId, owner: { turnId: scope.turnId } },
        },
      ],
      handoff[0],
      ...progress,
    ]);
    const { events, ctx } = await pairedEventContext(view);
    await events["call.settled"]?.(progress[1][0], ctx);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["acknowledged", "ack_suppressed", "not_started"])(
    "delivers the independent quick answer only after the research handoff: %s",
    async (status) => {
      const { completedTelegramReply } =
        await import("@agent/lib/telegram-reply");
      const scope = { runId: "run-1", turnId: "turn-1" };
      const view = viewOf([
        [
          {
            type: "model.requested",
            data: { runId: scope.runId, owner: { turnId: scope.turnId } },
          },
        ],
        ...completedCall(
          "send-immediate-answer",
          { text: "Quick answer.", originMessageId: "m1", revision: 1 },
          scope
        ),
        ...completedCall("start-chat-task", { status }, scope),
      ]);
      expect(completedTelegramReply(view, "turn-1")).toEqual(
        status === "acknowledged" ? { text: "Quick answer." } : null
      );
    }
  );

  it.each([
    [["ack_suppressed", "not_started"], null],
    [["ack_suppressed", "ack_pending"], "Quick answer."],
  ] as const)(
    "lets registered grouped jobs own the final reply while excluding a suppressed-only quick answer: %j",
    async (statuses, quick) => {
      const { completedTelegramReply, telegramTaskOwnsReply } =
        await import("@agent/lib/telegram-reply");
      const scope = { runId: "run-1", turnId: "turn-1" };
      const view = viewOf([
        [
          {
            type: "model.requested",
            data: { runId: scope.runId, owner: { turnId: scope.turnId } },
          },
        ],
        ...completedCall(
          "send-immediate-answer",
          { text: "Quick answer.", originMessageId: "m1", revision: 1 },
          scope
        ),
        ...completedCall(
          "send_message",
          { text: "Fallback.", kind: "message", purpose: "final" },
          scope
        ),
        ...completedCall(
          "start-chat-tasks",
          { tasks: statuses.map((status) => ({ status })) },
          scope
        ),
      ]);
      expect(telegramTaskOwnsReply(view, scope.turnId)).toBe(true);
      expect(completedTelegramReply(view, scope.turnId)?.text ?? null).toBe(
        quick
      );
    }
  );

  it("resolves the file reference privately through getFile, keeping credential URLs out of the model input", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    const bytes = new TextEncoder().encode("%PDF-1.7\nFixture report");
    send.mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.endsWith("/getFile"))
        return Response.json({
          ok: true,
          result: { file_path: "documents/fixture.pdf" },
        });
      if (url.includes("/file/bot"))
        return new Response(bytes, {
          headers: { "content-type": "application/pdf" },
        });
      return Response.json({ ok: true, result: { message_id: 2 } });
    });
    await webhook({
      message: {
        chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false },
        message_id: 4,
        document: {
          file_id: "fixture",
          file_name: "분기 보고서.pdf",
          mime_type: "application/pdf",
        },
        caption: "요약해줘",
      },
    });
    const parts = z
      .array(
        z.looseObject({ type: z.string(), data: z.instanceof(URL).optional() })
      )
      .parse(dispatch.mock.calls[0]?.[0]);
    const ref = parts.find((part) => part.type === "file")?.data;
    expect(ref?.protocol).toBe("telegram-file:");
    expect(JSON.stringify(parts)).not.toContain("test-bot-token");
    const { default: channel } =
      await import("@agent/lib/telegram-pilot-channel");
    const { adapter } = z
      .object({
        adapter: z.object({
          fetchFile: z.custom<FetchFileFunction>(
            (value) => value instanceof Function
          ),
        }),
      })
      .parse(channel);
    const resolved = await adapter.fetchFile(String(ref));
    expect(resolved).toMatchObject({
      filename: "분기 보고서.pdf",
      mediaType: "application/pdf",
      bytes: Buffer.from(bytes),
    });
    expect(
      send.mock.calls.find(([url]) =>
        (url instanceof Request ? url.url : url.toString()).includes(
          "/file/bot"
        )
      )?.[1]
    ).toMatchObject({ cache: "no-store", redirect: "error" });
  });

  it.each([
    ["인증했어.", "done"],
    ["방금 승인했어요!", "done"],
    ["인증 요청이 안 왔어", "missing"],
    ["아직 앱에서 승인 알림을 못 받았어요", "missing"],
    ["인증이 안 돼요", "trouble"],
    ["인증했어?", "ordinary"],
    ["삼성전자 주가 알려줘", "ordinary"],
    ["인증했어.", "settled"],
    ["인증했어.", "wrong-session"],
  ])(
    "routes a plain app approval report (%s, %s) inside its pending task",
    async (text, kind) => {
      vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
      vi.stubEnv("TELEGRAM_MINI_APP_ORIGIN", "https://motive.example");
      vi.mocked(telegramConversationForMessage).mockResolvedValueOnce(9);
      const now = Date.now();
      const url = await telegramBrowserUrl({
        userId: "telegram:123",
        rootSessionId: kind === "wrong-session" ? "other" : "owned-session",
        expiresAt: now + 60000,
        liveViewUrl: "https://live.kernel.sh/browser/live/test",
      });
      const session = {
        id: "owned-session",
        send: forbidden,
        cancel: forbidden,
        prewarm: forbidden,
        clear: forbidden,
        compact: forbidden,
        end: forbidden,
        respond: vi.fn<Session["respond"]>().mockResolvedValue({
          sessionId: "owned-session",
          deliveryId: "answer",
          result: forbidden,
          stream: forbidden,
        }),
        async *stream() {
          const meta = {
            at: new Date(now - 2000).toISOString(),
            position: { line: 0, index: 0 },
          };
          yield {
            type: "interaction.opened",
            data: {
              interactionId: "pending",
              subject: { taskId: "browser-task" },
              origin: {
                sessionId: "child",
                interactionId: "question",
                call: { callId: "call", name: "run_browser" },
              },
              request: {
                kind: "question",
                title: "브라우저 입력",
                prompt: "앱에서 승인해 주세요.\n\n" + url,
                options: [
                  { id: "browser-app-approval-done", label: "인증 완료" },
                ],
              },
            },
            meta,
          } as const;
          if (kind === "settled")
            yield {
              type: "interaction.settled",
              data: { interactionId: "pending", outcome: "accepted" },
              meta,
            } as const;
        },
      } satisfies Session;
      resolveConversation.mockResolvedValue(session);
      await webhook({
        message: {
          text,
          chat: { id: 123, type: "private" },
          from: { id: 123, is_bot: false },
          message_id: 21,
          message_thread_id: 3,
          date: Math.floor(now / 1000),
        },
      });
      const handled = ["done", "missing", "trouble"].includes(kind);
      const answer =
        kind === "done"
          ? { optionId: "browser-app-approval-done" }
          : {
              text:
                kind === "missing"
                  ? "앱에서 인증 요청을 받지 못했어요."
                  : "앱에서 인증을 완료하지 못했어요.",
            };
      const calls = session.respond.mock.calls.map(([answers, options]) => ({
        answers,
        key: options.idempotencyKey,
      }));
      expect(calls).toEqual(
        handled
          ? [
              {
                answers: [{ interactionId: "pending", ...answer }],
                key: "telegram:123:21",
              },
            ]
          : []
      );
      expect(dispatch).toHaveBeenCalledTimes(handled ? 0 : 1);
      expect(resolveConversation.mock.calls).toEqual(
        kind === "ordinary" ? [] : [["123:3:9"]]
      );
    }
  );

  it("resolves a foreground stop only inside the invited private chat's exact topic and conversation", async () => {
    vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
    vi.mocked(telegramConversationForMessage).mockResolvedValueOnce(9);
    const session = {
      id: "owned-session",
      send: forbidden,
      respond: forbidden,
      prewarm: forbidden,
      clear: forbidden,
      compact: forbidden,
      end: forbidden,
      async *stream() {
        yield {
          type: "turn.started",
          data: {
            turnId: "turn-A",
            cause: { deliveryId: "start" },
            follows: null,
          },
          meta: { at: "2026-12-01T00:00:00Z", position: { line: 0, index: 0 } },
        } as const;
      },
      cancel: vi.fn<Session["cancel"]>().mockResolvedValue({
        sessionId: "owned-session",
        deliveryId: "cancelled",
        result: forbidden,
        stream: forbidden,
      }),
    } satisfies Session;
    resolveConversation.mockResolvedValueOnce(session);
    await webhook({
      message: {
        text: "/stop",
        chat: { id: 123, type: "private" },
        from: { id: 123, is_bot: false },
        message_id: 11,
        message_thread_id: 3,
        date: 1796083205,
      },
    });
    expect(resolveConversation).toHaveBeenCalledWith("123:3:9");
    expect(session.cancel).toHaveBeenCalledWith({ turnId: "turn-A" });
    expect(dispatch).not.toHaveBeenCalled();
    expect(
      z.object({ text: z.string() }).parse(await telegramReply().json()).text
    ).toContain("중지했어요");
  });

  const chartId = "ae94ee1e-71db-46f3-9572-c9ec00b0ca93";
  const chartText = "삼성전자 일봉 차트예요.";
  const text = "예시 응답이에요.";
  it.each<{
    label: string;
    chart: JsonObject | null;
    button: boolean;
    toolName?: string;
    attachment?: string;
  }>([
    { label: "text only", chart: null, button: false },
    {
      label: "the requested created chart accompanies its analysis",
      chart: {
        status: "chart_ready",
        id: chartId,
        text: chartText,
        evidence: {},
      },
      toolName: "create_price_chart",
      attachment: chartId,
      button: true,
    },
    {
      label: "an annotated chart accompanies its final caption",
      chart: {
        status: "chart_ready",
        id: chartId,
        text: chartText,
        evidence: {},
      },
      toolName: "annotate_price_chart",
      attachment: chartId,
      button: true,
    },
    {
      label:
        "a ready chart stays private when the final message does not attach it",
      chart: { status: "chart_ready", id: chartId, text: chartText },
      toolName: "create_price_chart",
      button: false,
    },
    {
      label: "a different chart ID from the requested attachment is discarded",
      chart: {
        status: "chart_ready",
        id: "aaba5026-54db-47eb-8fa2-f5874826aadd",
        text: chartText,
      },
      toolName: "create_price_chart",
      attachment: chartId,
      button: false,
    },
    {
      label: "a malformed chart reference preserves the verified answer",
      chart: null,
      attachment: "//untrusted.example",
      button: false,
    },
    {
      label: "clarification after an ambiguous chart",
      chart: { status: "ambiguous" },
      button: false,
    },
    {
      label: "chart takes precedence over a parallel text call",
      chart: { status: "chart_ready", id: chartId, text: chartText },
      button: true,
    },
    {
      label: "invalid chart ID cannot redirect to an untrusted host",
      chart: {
        status: "chart_ready",
        id: "//untrusted.example",
        text: chartText,
      },
      button: false,
    },
  ])(
    "delivers once on a completed turn: $label",
    async ({ chart, button, toolName, attachment }) => {
      const scope = { runId: "run-1", turnId: "turn-1" };
      const view = viewOf([
        [
          {
            type: "model.requested",
            data: { runId: scope.runId, owner: { turnId: scope.turnId } },
          },
        ],
        ...(chart
          ? completedCall(toolName ?? "send_price_chart", chart, scope)
          : []),
        ...completedCall(
          "send_message",
          {
            kind: "message",
            purpose: "final",
            text,
            ...(attachment && { chartId: attachment }),
          },
          scope
        ),
      ]);
      const { ctx, events } = await pairedEventContext(view);
      const completed = events["content.completed"];
      const settled = events["turn.settled"];
      if (!completed || !settled)
        throw new Error("Missing Telegram delivery handlers.");
      await completed(
        {
          type: "content.completed",
          scope,
          data: {
            kind: "text",
            partId: "part-1",
            phase: "reply",
            runId: scope.runId,
            value: text,
          },
        },
        ctx
      );
      await settled(
        {
          type: "turn.settled",
          scope,
          data: { outcome: "completed", turnId: scope.turnId },
        },
        ctx
      );
      expect(captureDeliveredTelegramTurn).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(1);
      await expect(telegramReply().json()).resolves.toEqual(
        button
          ? {
              chat_id: "123",
              link_preview_options: { is_disabled: true },
              text: attachment ? text : chartText,
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: "차트 열기",
                      web_app: {
                        url: `https://charts.example/telegram/chart/${chartId}`,
                      },
                    },
                  ],
                ],
              },
            }
          : {
              chat_id: "123",
              text,
              link_preview_options: { is_disabled: true },
            }
      );
    }
  );

  const bubbles = [
    "첫 번째 관찰이에요.",
    "두 번째 관찰이에요.",
    "무엇을 더 볼까요?",
  ];

  async function splitReply() {
    const scope = { runId: "run-1", turnId: "turn-1" };
    const view = viewOf([
      [
        {
          type: "model.requested",
          data: { runId: scope.runId, owner: { turnId: scope.turnId } },
        },
      ],
      ...completedCall(
        "create_price_chart",
        { status: "chart_ready", id: chartId },
        scope
      ),
      ...completedCall(
        "send_message",
        { kind: "message", purpose: "final", chartId, bubbles },
        scope
      ),
    ]);
    const { ctx, events } = await pairedEventContext(view);
    const settled = events["turn.settled"];
    if (!settled) throw new Error("Missing Telegram delivery handler.");
    return () =>
      settled(
        {
          type: "turn.settled",
          scope,
          data: { outcome: "completed", turnId: scope.turnId },
        },
        ctx
      );
  }

  it("sends ordered answer bubbles and the follow-up with the chart only on the first bubble", async () => {
    const deliverReply = await splitReply();
    const postedAt: number[] = [];
    send.mockImplementation(async () => {
      postedAt.push(performance.now());
      return Response.json({
        ok: true,
        result: { message_id: postedAt.length },
      });
    });
    await deliverReply();
    expect(postedAt).toHaveLength(3);
    for (const [i, at] of postedAt.slice(1).entries())
      expect(at - (postedAt[i] ?? at)).toBeGreaterThanOrEqual(990);
    await expect(
      Promise.all(
        send.mock.calls.map(([, init]) => new Response(init?.body).json())
      )
    ).resolves.toEqual([
      {
        chat_id: "123",
        link_preview_options: { is_disabled: true },
        text: bubbles[0],
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "차트 열기",
                web_app: {
                  url: `https://charts.example/telegram/chart/${chartId}`,
                },
              },
            ],
          ],
        },
      },
      {
        chat_id: "123",
        text: bubbles[1],
        link_preview_options: { is_disabled: true },
      },
      {
        chat_id: "123",
        text: bubbles[2],
        link_preview_options: { is_disabled: true },
      },
    ]);
    expect(captureDeliveredTelegramTurn).toHaveBeenCalledOnce();
  });

  it("retries only a rate-limited physical chunk of a single long message", async () => {
    const { ctx } = await pairedEventContext(viewOf([]));
    send.mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 5 } })
    );
    send.mockResolvedValueOnce(
      Response.json(
        { ok: false, error_code: 429, parameters: { retry_after: 0 } },
        { status: 429 }
      )
    );
    await ctx.channel.telegram.sendMessage("a".repeat(4096) + "b");
    await expect(
      Promise.all(
        send.mock.calls.map(([, init]) => new Response(init?.body).json())
      )
    ).resolves.toEqual([
      {
        chat_id: "123",
        text: "a".repeat(4096),
        link_preview_options: { is_disabled: true },
      },
      {
        chat_id: "123",
        text: "b",
        link_preview_options: { is_disabled: true },
      },
      {
        chat_id: "123",
        text: "b",
        link_preview_options: { is_disabled: true },
      },
    ]);
  });

  it.each([
    "ambiguous transport",
    "missing message ID",
    "long rate limit",
  ] as const)(
    "stops after %s without resending a prefix or capturing an incomplete reply",
    async (failure) => {
      const deliverReply = await splitReply();
      send.mockResolvedValueOnce(
        Response.json({ ok: true, result: { message_id: 5 } })
      );
      if (failure === "ambiguous transport") {
        send.mockRejectedValueOnce(new Error("Transport interrupted"));
      } else if (failure === "missing message ID") {
        send.mockResolvedValueOnce(Response.json({ ok: true, result: {} }));
      } else {
        send.mockResolvedValueOnce(
          Response.json(
            { ok: false, error_code: 429, parameters: { retry_after: 60 } },
            { status: 429 }
          )
        );
      }
      await expect(deliverReply()).rejects.toThrow("1 of 3 confirmed bubbles");
      expect(send).toHaveBeenCalledTimes(2);
      expect(captureDeliveredTelegramTurn).not.toHaveBeenCalled();
    }
  );

  it.each([0, 1])(
    "stops a direct reply when the invite is revoked after %i accepted bubbles",
    async (accepted) => {
      const deliverReply = await splitReply();
      const grants = vi.mocked(isInvitedTelegramUser);
      if (accepted === 1) grants.mockResolvedValueOnce(true);
      grants.mockResolvedValue(false);
      await deliverReply();
      expect(send).toHaveBeenCalledTimes(accepted);
      expect(captureDeliveredTelegramTurn).not.toHaveBeenCalled();
    }
  );

  it("stops the remaining bubbles after the owner starts a new conversation", async () => {
    const deliverReply = await splitReply();
    vi.mocked(telegramConversationForMessage)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(10);
    await deliverReply();
    expect(send).toHaveBeenCalledOnce();
    expect(captureDeliveredTelegramTurn).not.toHaveBeenCalled();
  });

  it.each(["completed", "failed"] as const)(
    "leaves the %s parent reply to the acknowledged task",
    async (outcome) => {
      const scope = { runId: "run-1", turnId: "turn-1" };
      const view = viewOf([
        [
          {
            type: "model.requested",
            data: { runId: scope.runId, owner: { turnId: scope.turnId } },
          },
        ],
        ...completedCall("start-chat-task", { status: "acknowledged" }, scope),
        ...completedCall(
          "send_message",
          { kind: "message", purpose: "final", text: "duplicate" },
          scope
        ),
      ]);
      const { events, ctx } = await pairedEventContext(view);
      await events["turn.settled"]?.(
        {
          type: "turn.settled",
          scope,
          data: { turnId: scope.turnId, outcome },
        },
        ctx
      );
      expect(send).not.toHaveBeenCalled();
      expect(captureDeliveredTelegramTurn).not.toHaveBeenCalled();
    }
  );

  it("returns a generic failure notice without displaying the provider error", async () => {
    const { ctx, events } = await pairedEventContext(viewOf([]));
    const turnSettled = events["turn.settled"];
    const sessionEnded = events["session.ended"];
    if (!turnSettled || !sessionEnded)
      throw new Error("Missing Telegram failure handlers.");
    const error = {
      code: "PROVIDER_ERROR",
      message: "internal configuration detail",
    };
    const turnId = ctx.session.turn.id;
    await turnSettled(
      {
        type: "turn.settled",
        scope: { turnId },
        data: { error, outcome: "failed", turnId },
      },
      ctx
    );
    await sessionEnded(
      { type: "session.ended", data: { error, outcome: "failed" } },
      ctx
    );
    await expect(telegramReply().json()).resolves.toEqual({
      link_preview_options: { is_disabled: true },
      chat_id: "123",
      text: "답변을 보내지 못했어요. 잠시 후 다시 시도해 주세요.",
    });
  });
});

function completedCall(
  name: string,
  output: JsonObject,
  scope: { runId: string; turnId: string },
  callId = `call-${name}`,
  input: JsonObject = {}
) {
  return [
    [
      {
        type: "call.requested",
        scope,
        data: {
          callId,
          capability: { kind: "tool", name },
          input,
          owner: { runId: scope.runId },
        },
      },
    ],
    [
      {
        type: "call.settled",
        scope,
        data: { callId, outcome: "completed", output },
      },
    ],
  ] as const;
}

async function pairedEventContext(view: ReturnType<typeof viewOf>) {
  vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "123");
  await deliver("삼성전자 현재가는요?");
  const auth = dispatch.mock.calls[0]?.[1].auth;
  const telegram = capture.handles.at(-1);
  const events = capture.configs.at(-1)?.events;
  if (!auth || !telegram || !events)
    throw new Error("Missing authenticated Telegram delivery context.");
  send.mockClear();
  const ctx = {
    channel: {
      telegram,
      state: {
        chatId: "123",
        chatType: "private" as const,
        conversationId: null,
        messageThreadId: null,
        triggeringUserId: "123",
      },
    },
    getSandbox: forbidden,
    position: { index: 0, line: 2 },
    session: {
      id: "session-1",
      auth: { current: auth, initiator: auth },
      turn: { id: "turn-1", sequence: 0 },
    },
    view,
  };
  return { ctx, events };
}

function telegramReply() {
  expect(send).toHaveBeenCalledOnce();
  const [endpoint, options] = send.mock.calls[0] ?? [];
  expect(endpoint).toBe(
    "https://api.telegram.org/bottest-bot-token/sendMessage"
  );
  expect(options?.method).toBe("POST");
  return new Response(options?.body);
}

async function deliver(
  text: string,
  {
    type = "private",
    header = secret,
    chatId = 123,
    userId = 123,
    isBot = false,
    messageId = 1,
  }: {
    type?: TelegramChatType;
    header?: string;
    chatId?: number;
    userId?: number | null;
    isBot?: boolean;
    messageId?: number;
  } = {}
) {
  return webhook(
    {
      message: {
        chat: { id: chatId, type },
        from: userId === null ? null : { id: userId, is_bot: isBot },
        message_id: messageId,
        text,
      },
    },
    header
  );
}

async function webhook(
  body: JsonObject,
  header = secret,
  background?: Promise<unknown>[]
) {
  const { default: telegram } = await import("@agent/channels/telegram");
  const route = telegram.routes.find(
    (item) => item.path === "/eve/v1/telegram"
  );
  if (!route || route.transport === "websocket" || route.method !== "POST")
    throw new Error("Missing Telegram webhook route.");
  const tasks = background ?? [];
  const request = new Request("https://untrusted.example/eve/v1/telegram", {
    body: JSON.stringify(body),
    headers: header ? { "X-Telegram-Bot-Api-Secret-Token": header } : {},
    method: "POST",
  });
  const response = await route.handler(request, {
    attachSession: forbidden,
    describe: forbidden,
    from,
    invokeTool: forbidden,
    listSkillFiles: forbidden,
    params: {},
    readSkill: forbidden,
    requestIp: null,
    resolveSession: resolveConversation,
    to: forbidden,
    waitUntil(task) {
      tasks.push(task);
    },
  });
  if (!background) await Promise.all(tasks);
  expect(forbidden).not.toHaveBeenCalled();
  return response;
}
