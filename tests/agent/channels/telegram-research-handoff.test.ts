import { stopTelegramResearch } from "@agent/lib/telegram-task-stop";
import * as internalRequests from "@shared/environment/internal-agent-request";
import type * as Eve from "eve";
import { eq } from "drizzle-orm";
import { zodSchema } from "ai";
import agent from "@agent/agent";
import type * as Environment from "@shared/environment";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { RouteHandlerArgs } from "eve/channels";
import type { TelegramChannelState } from "eve/channels/telegram";
import type * as EveContext from "eve/context";
import { foldEvents, position, type Fact, type SessionView } from "eve/events";
import type { Delivery } from "eve/sessions";
import type * as EveTools from "eve/tools";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import taskChannel from "@agent/channels/chat-task";
import taskCompletion from "@agent/hooks/chat-task-completion";
import taskOrigin from "@agent/hooks/chat-task-origin";
import chatTasks from "@agent/tools/chat-tasks";
import finishTask, { chatTaskReplySchema } from "@agent/tools/finish-chat-task";
import * as Database from "@db";
import * as schema from "@db/schema";
import { claimSession } from "@db/services/sessions";
import { selectGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
} from "@tests/helpers/dynamic";
import { hookContextFor } from "@tests/helpers/hook-context";
import { viewOf } from "@tests/helpers/session-view";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("eve", async (original) => {
  const { withEvaluableDynamic } = await import("@tests/helpers/dynamic");
  return withEvaluableDynamic(await original<typeof Eve>());
});
vi.mock("@shared/environment", async (original) => {
  const actual = await original<typeof Environment>();
  return {
    ...actual,
    env: { ...actual.env, OPENROUTER_API_KEY: "synthetic-model-key" },
  };
});
vi.mock("eve/tools", async (original) => {
  const { withEvaluableDynamic } = await import("@tests/helpers/dynamic");
  return withEvaluableDynamic(await original<typeof EveTools>());
});
vi.mock("eve/context", async (original) => ({
  ...(await original<typeof EveContext>()),
  defineState<T>(_name: string, initialize: () => T) {
    let current = initialize();
    return {
      get: () => current,
      update: (apply: (previous: T) => T) => {
        current = apply(current);
      },
    };
  },
}));

const client = new PGlite();
const database = drizzle(client, { schema });
const parentId = "telegram-research-parent";
const question = "두 가상 기업의 매출 증가율을 비교해 줘.";
const acknowledgement =
  "두 기업의 공시를 확인하고 이 대화에 비교 결과를 보낼게요.";
const answer = {
  answer: "가상 기업 A의 매출은 10%, B의 매출은 20% 증가했어요.",
  followUp: "영업이익률도 비교할까요?",
};
const mainChannel = { kind: "channel:telegram", metadata: {} } as const;
const workerChannel = { kind: "channel:chat-task", metadata: {} } as const;
const owner = accessScopeForUser("telegram:7001");

beforeAll(async () => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "synthetic-bot-token");
  vi.stubEnv("TELEGRAM_WEBHOOK_SECRET_TOKEN", "synthetic-webhook");
  vi.stubEnv("TELEGRAM_PILOT_CHAT_ID", "7001");
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The replacement database uses the same production Drizzle schema and SQL.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite executes the application's PostgreSQL schema and queries in isolation.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  await selectGatewayModel(owner, openRouterHydrogen.id);
  await claimSession(owner, parentId);
}, 20_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await client.close();
});

function unavailable(): never {
  throw new Error("Unexpected Eve runtime operation in Telegram handoff.");
}

async function receivePrivateQuestion(messageId = 81) {
  const { default: telegram } = await import("@agent/channels/telegram");
  const webhook = telegram.routes.find((r) => r.path === "/eve/v1/telegram");
  if (
    !webhook ||
    webhook.transport === "websocket" ||
    webhook.method !== "POST"
  )
    throw new Error("Missing Telegram webhook.");
  type From = RouteHandlerArgs<TelegramChannelState>["from"];
  const receipt = {
    sessionId: parentId,
    deliveryId: "parent-delivery",
    result: unavailable,
    stream: unavailable,
  };
  const send = vi.fn<ReturnType<From>["send"]>().mockResolvedValue(receipt);
  const background: Promise<unknown>[] = [];
  const response = await webhook.handler(
    new Request("https://fixture.example/eve/v1/telegram", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "synthetic-webhook" },
      body: JSON.stringify({
        update_id: messageId + 1,
        message: {
          message_id: messageId,
          message_thread_id: 7,
          date: 1_800_000_000,
          chat: { id: 7001, type: "private" },
          from: { id: 7001, is_bot: false },
          text: question,
        },
      }),
    }),
    {
      attachSession: unavailable,
      describe: unavailable,
      from: () => ({
        cancel: unavailable,
        clear: unavailable,
        compact: unavailable,
        create: unavailable,
        end: unavailable,
        respond: unavailable,
        send,
      }),
      invokeTool: unavailable,
      listSkillFiles: unavailable,
      params: {},
      readSkill: unavailable,
      requestIp: null,
      resolveSession: unavailable,
      to: unavailable,
      waitUntil(promise) {
        background.push(promise);
      },
    }
  );
  await Promise.all(background);
  expect(response.status).toBe(200);
  const principal = send.mock.calls[0]?.[1].auth;
  if (!principal)
    throw new Error("Signed private delivery did not authenticate.");
  return { current: principal, initiator: principal };
}

async function recordOrigin(
  auth: EveTools.ToolContext["session"]["auth"],
  turnId: string,
  deliveryId: string,
  previous?: SessionView,
  text = question
) {
  const consumed = {
    type: "delivery.consumed",
    scope: { turnId },
    data: {
      turnId,
      deliveryId,
      parts: [{ kind: "text", text } as const],
    },
  } as const;
  const facts: Fact[] = [
    {
      type: "delivery.admitted",
      data: {
        deliveryId,
        principal: { type: "user", id: owner.userId },
        source: { channel: "channel:telegram" },
      },
    },
  ];
  if (!previous)
    facts.push({
      type: "turn.started",
      data: { turnId, cause: { deliveryId }, follows: null },
    });
  facts.push(consumed);
  const parentView = previous
    ? foldEvents(
        previous,
        facts.map((fact, index) => ({
          ...fact,
          meta: {
            position: { line: position(previous), index },
            at: "2026-01-01T00:00:00.000Z",
            endOfLine: index === facts.length - 1,
          },
        }))
      )
    : viewOf([facts]);
  const origin = taskOrigin.events["delivery.consumed"];
  if (!origin) throw new Error("Missing originating delivery hook.");
  await origin(
    consumed,
    hookContextFor({
      auth,
      channel: mainChannel,
      sessionId: parentId,
      turnId,
      view: parentView,
    })
  );

  return parentView;
}

async function finishWorker(
  auth: EveTools.ToolContext["session"]["auth"],
  workerId: string
) {
  const workerContext = { auth, channel: workerChannel, sessionId: workerId };
  await claimSession(owner, workerId);
  // Go through the same model-selection and SQL authorization gate as a real worker.
  const model = await evaluateDynamic(
    agent.model,
    dynamicContextFor(workerContext)
  );
  if (!(model instanceof Object) || !("model" in model))
    throw new Error("The Telegram research model was unavailable.");
  const generation = await model.model.doGenerate({
    prompt: [{ role: "user", content: [{ type: "text", text: question }] }],
    tools: [
      {
        type: "function",
        name: "finish-chat-task",
        inputSchema: await zodSchema(chatTaskReplySchema).jsonSchema,
      },
    ],
  });
  const toolCall = generation.content.find(
    (part) => part.type === "tool-call" && part.toolName === "finish-chat-task"
  );
  if (toolCall?.type !== "tool-call")
    throw new Error("The worker did not choose its finish tool.");
  const generatedAnswer = chatTaskReplySchema.parse(JSON.parse(toolCall.input));
  const finish = dynamicTool(
    await evaluateDynamic(finishTask, dynamicContextFor(workerContext)),
    "finish-chat-task"
  );
  const result = chatTaskReplySchema.parse(
    await finish.execute(
      generatedAnswer,
      toolContextFor({ ...workerContext, toolName: "finish-chat-task" })
    )
  );
  const scope = { turnId: "worker-turn", runId: "worker-run" };
  const callId = "finish";
  const view = viewOf([
    [
      {
        type: "delivery.admitted",
        data: {
          deliveryId: "worker-delivery",
          source: { channel: "chat-task" },
        },
      },
      {
        type: "turn.started",
        data: {
          turnId: scope.turnId,
          cause: { deliveryId: "worker-delivery" },
          follows: null,
        },
      },
      {
        type: "delivery.consumed",
        data: {
          turnId: scope.turnId,
          deliveryId: "worker-delivery",
          parts: [],
        },
      },
      {
        type: "model.requested",
        data: { runId: scope.runId, owner: { turnId: scope.turnId } },
      },
      {
        type: "call.requested",
        scope,
        data: {
          callId,
          capability: { kind: "tool", name: "finish-chat-task" },
          owner: { runId: scope.runId },
        },
      },
      {
        type: "call.settled",
        scope,
        data: { callId, outcome: "completed", output: result },
      },
      {
        type: "model.settled",
        data: {
          runId: scope.runId,
          outcome: "completed",
          finishReason: "tool-calls",
        },
      },
    ],
  ]);
  const settlement = {
    type: "turn.settled",
    scope: { turnId: scope.turnId },
    data: { turnId: scope.turnId, outcome: "completed", reply: [] },
  } as const;
  const completed = taskCompletion.events["turn.settled"];
  if (!completed) throw new Error("Missing worker completion hook.");
  const hook = hookContextFor({
    ...workerContext,
    turnId: scope.turnId,
    view,
  });
  await completed(settlement, hook);
  await completed(settlement, hook);
}

it.each([
  { first: "worker", messageId: 81 },
  { first: "acknowledgement", messageId: 82 },
])(
  "admits research during a pending Telegram ACK and delivers once when $first finishes first",
  async ({ first, messageId }) => {
    const ackRequested = Promise.withResolvers<undefined>();
    const ackAccepted = Promise.withResolvers<undefined>();
    const packetSchema = z.object({
      chat_id: z.string(),
      message_thread_id: z.number(),
      reply_parameters: z.object({ message_id: z.number() }),
      text: z.string(),
    });
    const packets: z.output<typeof packetSchema>[] = [];
    const modelReply = vi.fn<() => Response>(() =>
      Response.json({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "finish",
                  type: "function",
                  function: {
                    name: "finish-chat-task",
                    arguments: JSON.stringify(answer),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      })
    );
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        if (input === "https://openrouter.ai/api/v1/chat/completions")
          return modelReply();
        if (
          input ===
          "https://api.telegram.org/botsynthetic-bot-token/sendChatAction"
        )
          return Response.json({ ok: true, result: true });
        expect(input).toBe(
          "https://api.telegram.org/botsynthetic-bot-token/sendMessage"
        );
        const packet = packetSchema.parse(
          await new Response(init?.body).json()
        );
        packets.push(packet);
        const id = messageId * 10 + packets.length;
        if (packet.text === acknowledgement) {
          ackRequested.resolve(undefined);
          await ackAccepted.promise;
        }
        return Response.json({
          ok: true,
          result: { message_id: id, chat: { id: 7001, type: "private" } },
        });
      })
    );
    const auth = await receivePrivateQuestion(messageId);
    const main = toolContextFor({
      auth,
      channel: mainChannel,
      sessionId: parentId,
      toolName: "start-chat-task",
    });
    const parentView = await recordOrigin(
      auth,
      main.session.turn.id,
      `parent-delivery-${String(messageId)}`
    );
    const workerId = `telegram-research-worker-${String(messageId)}`;
    const send = vi
      .fn<ReturnType<EveTools.ToolContext["to"]>["send"]>()
      .mockResolvedValue({
        sessionId: workerId,
        deliveryId: "worker-delivery",
        result: vi.fn<Delivery["result"]>(),
        stream: vi.fn<Delivery["stream"]>(),
      });
    const to = vi.fn<EveTools.ToolContext["to"]>(() => ({ send }));
    const start = dynamicTool(
      await evaluateDynamic(
        chatTasks,
        dynamicContextFor({
          auth,
          channel: mainChannel,
          sessionId: parentId,
          view: parentView,
        })
      ),
      "start-chat-task"
    );
    const request = {
      acknowledgement,
      title: "공시 비교",
      assignment: question,
    };
    const context = { ...main, to };
    const handoff = start.execute(request, context);
    try {
      await ackRequested.promise;
      await vi.waitFor(() => {
        expect(send).toHaveBeenCalledOnce();
      });
      const [pending] = await database
        .select()
        .from(schema.telegramTaskDeliveries)
        .where(eq(schema.telegramTaskDeliveries.messageId, messageId));
      if (!pending) throw new Error("Missing registered Telegram assignment");
      expect(pending).toMatchObject({
        chatId: "7001",
        topicId: 7,
        messageId,
        acknowledgement,
        phase: "ack",
        state: "sending",
        ackMessageIds: [],
        resultMessageIds: [],
      });
      expect(to).toHaveBeenCalledWith(taskChannel, { taskId: pending.taskId });
      const worker = send.mock.calls[0]?.[1].auth;
      if (!worker) throw new Error("Missing admitted worker identity.");
      const finish = () =>
        finishWorker({ current: worker, initiator: worker }, workerId);
      if (first === "worker") await finish();
      const [beforeAck] = await database
        .select()
        .from(schema.chatTasks)
        .where(eq(schema.chatTasks.id, pending.taskId));
      expect(beforeAck).toMatchObject({
        createdByUserId: owner.userId,
        workspaceId: owner.workspaceId,
        chatSessionId: parentId,
        ...(first === "worker"
          ? {
              status: "completed",
              result: answer.answer,
              followUp: answer.followUp,
              workerSessionId: workerId,
            }
          : { status: "running", result: null }),
      });
      expect(modelReply).toHaveBeenCalledTimes(first === "worker" ? 1 : 0);
      expect(packets.map((p) => p.text)).toEqual([acknowledgement]);
      ackAccepted.resolve(undefined);
      await expect(handoff).resolves.toMatchObject({ status: "acknowledged" });
      if (first === "acknowledgement") await finish();
      // The original tool/hook completes both deliveries directly. No recovery tick.
      expect(packets.map((p) => p.text)).toEqual([
        acknowledgement,
        answer.answer,
        answer.followUp,
      ]);
      await start.execute(request, context);
      expect(send).toHaveBeenCalledOnce();
      expect(modelReply).toHaveBeenCalledOnce();
      expect(packets).toHaveLength(3);
      for (const packet of packets)
        expect(packet).toMatchObject({
          chat_id: "7001",
          message_thread_id: 7,
          reply_parameters: { message_id: messageId },
        });
      const [delivered] = await database
        .select()
        .from(schema.telegramTaskDeliveries)
        .where(eq(schema.telegramTaskDeliveries.taskId, pending.taskId));
      expect(delivered).toMatchObject({
        phase: "result",
        state: "confirmed",
        ackMessageIds: [messageId * 10 + 1],
        resultMessageIds: [messageId * 10 + 2, messageId * 10 + 3],
      });
    } finally {
      ackAccepted.resolve(undefined);
      await handoff;
    }
  }
);

it("steers only the selected Telegram worker from a new message in the same turn", async () => {
  let seq = 300;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      if (
        input ===
        "https://api.telegram.org/botsynthetic-bot-token/sendChatAction"
      )
        return Response.json({ ok: true, result: true });
      return Response.json({
        ok: true,
        result: { message_id: ++seq, chat: { id: 7001, type: "private" } },
      });
    })
  );
  const auth = await receivePrivateQuestion();
  const main = toolContextFor({
    auth,
    channel: mainChannel,
    sessionId: parentId,
  });
  const view = await recordOrigin(auth, main.session.turn.id, "group-delivery");
  const available = await evaluateDynamic(
    chatTasks,
    dynamicContextFor({ auth, channel: mainChannel, sessionId: parentId, view })
  );
  const send = vi
    .fn<ReturnType<EveTools.ToolContext["to"]>["send"]>()
    .mockImplementation(async (_msg, opts) => ({
      sessionId: "worker-" + z.uuid().parse(opts.auth?.attributes.chatTaskId),
      deliveryId: "delivery",
      result: unavailable,
      stream: unavailable,
    }));
  const to = vi.fn<EveTools.ToolContext["to"]>(() => ({ send }));
  const start = dynamicTool(available, "start-chat-tasks");
  const assignment = {
    acknowledgement: "두 조사를 확인할게요.",
    assignments: [
      { title: "자료 A", assignment: "회사 A의 자료 확인" },
      { title: "자료 B", assignment: "회사 B의 자료 확인" },
    ],
  };
  await start.execute(assignment, { ...main, to });
  expect(send).toHaveBeenCalledTimes(2);
  const list = dynamicTool(available, "list-chat-tasks");
  const summaries = z
    .array(
      z.object({ title: z.string(), taskId: z.uuid(), status: z.string() })
    )
    .parse(await list.execute({}, main));
  const first = summaries.find((t) => t.title === "자료 A");
  if (!first) throw new Error("Missing first independent assignment");
  expect(summaries.find((t) => t.title === "자료 B")?.status).toBe("running");
  const update = dynamicTool(available, "update-chat-task");
  const correction = "자료 A에 작년까지 포함해 주세요.";
  const changeAcknowledgement = "네, 자료 A는 작년까지 포함해서 볼게요.";
  const followUpAuth = await receivePrivateQuestion(82);
  const afterFirst = await recordOrigin(
    followUpAuth,
    main.session.turn.id,
    "correction-delivery",
    view,
    correction
  );
  const next = {
    ...main,
    session: {
      ...main.session,
      auth: followUpAuth,
    },
    view: afterFirst,
  };
  const updated = await update.execute(
    {
      taskId: first.taskId,
      prompt: correction,
      acknowledgement: changeAcknowledgement,
    },
    { ...next, to }
  );
  expect(updated).toMatchObject({
    status: "running",
    acknowledgement: changeAcknowledgement,
  });
  expect(send.mock.lastCall?.[1]).toMatchObject({
    turnPolicy: "steer",
    auth: {
      attributes: { conversationChannel: "telegram", chatTaskId: first.taskId },
    },
  });
  await update.execute(
    { taskId: first.taskId, prompt: correction },
    { ...next, to }
  );
  expect(send).toHaveBeenCalledTimes(3);
  const stop = vi
    .spyOn(internalRequests, "stopChatTaskWorker")
    .mockResolvedValue(undefined);
  expect(await stopTelegramResearch(owner, 7, undefined, 100)).toContain(
    first.taskId
  );
  expect(stop).not.toHaveBeenCalled();
  expect(
    await stopTelegramResearch(owner, 7, undefined, 100, first.taskId)
  ).toContain(first.title);
  expect(stop).toHaveBeenCalledWith(first.taskId);
});
