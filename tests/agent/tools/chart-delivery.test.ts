import { hasTelegramSessionChart } from "@db/services/telegram-message-anchors";
import type * as EveTools from "eve/tools";
import type { Fact, SessionView } from "eve/events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import { viewOf } from "@tests/helpers/session-view";
import { hasCompletedChatTaskChart } from "@db/services/chat-tasks";
import { hasPublishedChartFinding } from "@db/services/chat-findings";
import { readWorkspacePriceChart } from "@db/services/price-charts";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock("eve/context", () => ({
  defineState<T>(_name: string, initial: () => T) {
    let value = initial();
    return {
      get: () => value,
      update(update: (previous: T) => T) {
        value = update(value);
      },
    };
  },
}));
vi.mock("@db/services/chat-tasks", () => ({
  hasCompletedChatTaskChart: vi.fn<typeof hasCompletedChatTaskChart>(),
}));
vi.mock("@db/services/chat-findings", () => ({
  hasPublishedChartFinding: vi.fn<typeof hasPublishedChartFinding>(),
}));
vi.mock("@db/services/telegram-message-anchors", () => ({
  hasTelegramSessionChart: vi
    .fn<typeof hasTelegramSessionChart>()
    .mockResolvedValue(false),
}));
vi.mock("@db/services/price-charts", () => ({
  readWorkspacePriceChart: vi.fn<typeof readWorkspacePriceChart>(),
}));

import {
  isCreatedPriceChart,
  recordCreatedPriceChart,
} from "@agent/lib/market-quotes/chart-delivery";
import messaging from "@agent/tools/messaging";
import { accessScopeForUser } from "@shared/identity/access-scope";

const chartId = "21daf4a6-4a5b-4ee2-9e7e-5fa28e1b5b87";
const hiddenId = "764b5a86-1b43-4d4c-aa75-25a5288489bf";
const user = {
  principalType: "user" as const,
  principalId: "user-1",
  authenticator: "authjs",
  attributes: { workspaceId: "workspace-1" },
};
const auth = { current: user, initiator: user };
const telegramUser = {
  principalId: "telegram:123",
  principalType: "user" as const,
  authenticator: "telegram-pilot",
  attributes: {
    workspaceId: accessScopeForUser("telegram:123").workspaceId,
    conversationChannel: "telegram",
    telegramInviteUserId: "123",
  },
};
const web = {
  kind: "message",
  purpose: "final",
  text: "Answer.",
  followUp: "Next?",
};

function priorChartView(
  id: string,
  owner = user.principalId,
  legacyTelegram = false
) {
  const turnId = "earlier",
    runId = "run-1",
    deliveryId = "question-1";
  const facts: Fact[] = [
    {
      type: "delivery.admitted",
      data: {
        deliveryId,
        principal: { type: "user", id: owner },
        source: {
          channel: legacyTelegram ? "channel:telegram" : "channel:eve",
        },
      },
    },
    {
      type: "turn.started",
      data: { turnId, cause: { deliveryId }, follows: null },
    },
    {
      type: "delivery.consumed",
      scope: { turnId },
      data: {
        turnId,
        deliveryId,
        parts: [{ kind: "text", text: "차트 보여줘" }],
      },
    },
    { type: "model.requested", data: { runId, owner: { turnId } } },
  ];
  if (legacyTelegram) {
    facts.push(
      {
        type: "call.requested",
        scope: { runId, turnId },
        data: {
          callId: "legacy",
          owner: { runId },
          capability: { kind: "tool", name: "send_price_chart" },
          input: {},
        },
      },
      {
        type: "call.settled",
        scope: { runId, turnId },
        data: {
          callId: "legacy",
          outcome: "completed",
          output: { status: "chart_ready", id, text: "삼성전자 일봉" },
        },
      },
      { type: "turn.settled", data: { turnId, outcome: "completed" } }
    );
    return viewOf(facts.map((fact) => [fact]));
  }
  for (const [callId, chart] of [
    ["published", id],
    ["hidden", hiddenId],
  ] as const) {
    const output = {
      kind: "message",
      purpose: "final",
      text: "삼성전자 일봉",
      chartId: chart,
    };
    facts.push(
      {
        type: "call.requested",
        scope: { runId, turnId },
        data: {
          callId,
          owner: { runId },
          capability: { kind: "tool", name: "send_message" },
          input: output,
        },
      },
      { type: "call.started", scope: { runId, turnId }, data: { callId } },
      {
        type: "call.settled",
        scope: { runId, turnId },
        data: { callId, outcome: "completed", output },
      }
    );
  }
  facts.push({ type: "turn.settled", data: { turnId, outcome: "completed" } });
  return viewOf(facts.map((fact) => [fact]));
}

async function messageTool(telegram = false, view?: SessionView) {
  const caller = telegram ? telegramUser : user;
  const context = dynamicContextFor({
    view,
    auth: { current: caller, initiator: caller },
    channel: {
      kind: telegram ? "channel:telegram" : "channel:eve",
      metadata: {},
    },
  });
  const tool = dynamicTool(
    await evaluateDynamic(messaging, {
      ...context,
      turn: { id: "test-turn", input: [], status: "running" },
    }),
    "send_message"
  );
  if (!(tool.inputSchema instanceof z.ZodType))
    throw new Error("Missing input schema.");
  return { tool, input: tool.inputSchema };
}

it("delivers a direct answer when the model adds a redundant ID to the current reply", async () => {
  const { tool, input } = await messageTool();
  const message = input.parse({
    kind: "message",
    text: "40",
    replyTo: { kind: "current", id: "current" },
  });
  expect(await tool.execute(message, toolContextFor({ auth }))).toMatchObject({
    text: "40",
    replyTo: { kind: "current" },
  });
});

describe("final chart attachment", () => {
  beforeEach(() => {
    vi.mocked(hasPublishedChartFinding).mockReset().mockResolvedValue(false);
    vi.mocked(hasCompletedChatTaskChart).mockReset().mockResolvedValue(false);
    vi.mocked(readWorkspacePriceChart, { partial: true })
      .mockReset()
      .mockResolvedValue({ symbol: "005930" });
  });
  it("emits authored Telegram bubbles and a separate follow-up from one final tool call", async () => {
    const { tool, input } = await messageTool(true);
    const ctx = toolContextFor({
      auth: { current: telegramUser, initiator: telegramUser },
    });
    const followUp = "다음 분기도 비교할까요?";
    const answer = ["영업이익이 늘었어요.", "원가는 내려갔어요."] as const;
    expect(
      tool.execute(
        input.parse({
          bubbles: [answer[0], answer[1] + " " + followUp],
          followUp,
        }),
        ctx
      )
    ).toEqual({
      purpose: "final",
      kind: "message",
      bubbles: [...answer, followUp],
    });
    expect(input.safeParse({ text: "Answer.", bubbles: answer }).success).toBe(
      false
    );
    expect(
      input.safeParse({ bubbles: Array<string>(6).fill("Answer.") }).success
    ).toBe(false);
    expect(
      input.safeParse({ text: "한 번에.", singleMessage: true, followUp })
        .success
    ).toBe(false);
  });

  it("delivers key sources between the answer and follow-up and honors a single message", async () => {
    const { tool, input } = await messageTool(true);
    const ctx = toolContextFor({
      auth: { current: telegramUser, initiator: telegramUser },
    });
    const text = "영업이익이 늘었어요.";
    const keySources = [
      "https://example.com/results",
      "https://example.com/filing",
    ];
    const followUp = "다음 분기도 비교할까요?";
    expect(
      tool.execute(input.parse({ text, keySources, followUp }), ctx)
    ).toMatchObject({ bubbles: [text, ...keySources, followUp], keySources });
    expect(
      tool.execute(input.parse({ text, keySources, singleMessage: true }), ctx)
    ).toEqual({
      kind: "message",
      purpose: "final",
      text: `${text}\n\n${keySources.join("\n")}`,
    });
    expect(
      tool.execute(
        input.parse({ text, keySources: [keySources[0], keySources[0]] }),
        ctx
      )
    ).toMatchObject({ bubbles: [text, keySources[0]] });
    expect(
      input.safeParse({ text, keySources: [...keySources, keySources[0]] })
        .success
    ).toBe(false);
  });

  it("splits a long final body before its follow-up and keeps the heading with its content", async () => {
    const { tool, input } = await messageTool(true);
    const ctx = toolContextFor({
      auth: { current: telegramUser, initiator: telegramUser },
    });
    const first = "첫 번째 관찰이에요. ".repeat(27).trim();
    const heading = "**다음 관찰**";
    const detail = "두 번째 관찰이에요. ".repeat(20).trim();
    const question = "어떤 변화가 더 궁금해요?";
    const body = [first, heading, detail].join("\n\n");
    expect(
      tool.execute(input.parse({ text: body, followUp: question }), ctx)
    ).toMatchObject({
      bubbles: [first, heading + "\n\n" + detail, question],
    });
    expect(
      tool.execute(input.parse({ text: body, singleMessage: true }), ctx)
    ).toMatchObject({ text: body });
  });

  it("keeps the Telegram turn open for a single progress message and ends it after the final answer", async () => {
    const { tool, input } = await messageTool(true);
    const ctx = toolContextFor({
      auth: { current: telegramUser, initiator: telegramUser },
    });
    const text = "코스피를 어제 종가와 비교해 볼게요.";
    const progress = await tool.execute(
      input.parse({ purpose: "progress", text }),
      ctx
    );
    expect(progress).toEqual({ kind: "message", purpose: "progress", text });
    if (!(tool.endsTurn instanceof Function))
      throw new Error("Expected a conditional final reply.");
    expect(await tool.endsTurn(progress)).toBe(false);
    const final = await tool.execute(
      input.parse({ text: "전일 대비 0.6% 올랐어요." }),
      ctx
    );
    expect(await tool.endsTurn(final)).toBe(true);
  });

  it("automatically splits plain Telegram text like WebChat and preserves an explicitly single reply", async () => {
    const { tool, input } = await messageTool(true);
    const ctx = toolContextFor({
      auth: { current: telegramUser, initiator: telegramUser },
    });
    const text = "영업이익이 늘었어요. 다음 분기도 비교할까요?";
    expect(tool.execute(input.parse({ text }), ctx)).toEqual({
      purpose: "final",
      kind: "message",
      bubbles: ["영업이익이 늘었어요.", "다음 분기도 비교할까요?"],
    });
    expect(
      tool.execute(input.parse({ text, singleMessage: true }), ctx)
    ).toEqual({
      purpose: "final",
      kind: "message",
      text,
    });
    const first = "매출 상승에 대한 설명입니다. ".repeat(20).trim();
    const second = "영업이익에 대한 설명입니다. ".repeat(20).trim();
    const source = "https://example.com/report";
    expect(
      tool.execute(
        input.parse({ text: first + "\n\n" + second + "\n\n" + source }),
        ctx
      )
    ).toEqual({
      purpose: "final",
      kind: "message",
      bubbles: [first, second + "\n\n" + source],
    });
  });

  it("attaches a previously created chart to WebChat's final bubbles and preserves text-only replies", async () => {
    const { tool, input } = await messageTool();
    const ctx = toolContextFor({ auth });
    recordCreatedPriceChart(chartId, ctx);
    const answer = {
      kind: "message",
      purpose: "final",
      bubbles: ["Answer.", "Next?"],
    };
    expect(tool.execute(input.parse({ ...web, chartId }), ctx)).toEqual({
      ...answer,
      chartId,
    });
    expect(tool.execute(input.parse(web), ctx)).toEqual(answer);
    expect(() =>
      tool.execute(
        input.parse({ ...web, chartId, purpose: "progress", followUp: null }),
        ctx
      )
    ).toThrow(/final text answer/u);
  });

  it("keeps unrelated turns, principals, sessions and worker revisions from attaching a saved ID", async () => {
    const { tool } = await messageTool();
    const worker = {
      ...user,
      authenticator: "chat-task-worker",
      attributes: {
        ...user.attributes,
        chatTaskId: "task-1",
        chatTaskRevision: "1",
      },
    };
    const creator = toolContextFor({
      auth: { current: worker, initiator: worker },
    });
    recordCreatedPriceChart(chartId, creator);
    const session = creator.session;
    const revised = {
      ...worker,
      attributes: { ...worker.attributes, chatTaskRevision: "2" },
    };
    await Promise.all(
      [
        { ...session, id: "another-session" },
        { ...session, turn: { ...session.turn, id: "another-turn" } },
        {
          ...session,
          auth: {
            ...session.auth,
            current: { ...worker, principalId: "another-user" },
          },
        },
        { ...session, auth: { ...session.auth, current: revised } },
      ].map((other) =>
        expect(
          tool.execute({ ...web, chartId }, { ...creator, session: other })
        ).rejects.toThrow(/create_price_chart/u)
      )
    );
  });

  it("rejects a guessed UUID in WebChat and limits Telegram attachments to the issuing private turn", async () => {
    const { tool, input } = await messageTool();
    const ctx = toolContextFor({ auth });
    recordCreatedPriceChart(chartId, ctx);
    await expect(
      tool.execute(
        input.parse({
          ...web,
          chartId: "ed424c49-23b1-42f5-af30-99eb6ac252ae",
        }),
        ctx
      )
    ).rejects.toThrow(/create_price_chart/u);
    const pilot = await messageTool(true);
    const execution = toolContextFor({
      auth: { current: telegramUser, initiator: telegramUser },
      channel: { kind: "channel:telegram", metadata: {} },
    });
    const message = pilot.input.parse({ text: "Answer.", chartId });
    await expect(pilot.tool.execute(message, execution)).rejects.toThrow(
      /create_price_chart/u
    );
    recordCreatedPriceChart(chartId, execution);
    expect(pilot.tool.execute(message, execution)).toMatchObject({
      text: "Answer.",
      chartId,
    });
    expect(
      pilot.tool.execute(pilot.input.parse({ text: "Only text." }), execution)
    ).toEqual({ kind: "message", purpose: "final", text: "Only text." });
    await expect(
      pilot.tool.execute(message, {
        ...execution,
        session: {
          ...execution.session,
          turn: { ...execution.session.turn, id: "another-turn" },
        },
      })
    ).rejects.toThrow(/create_price_chart/u);
    expect(() => pilot.tool.execute(message, ctx)).toThrow(/private Telegram/u);
  });

  it("recovers a legacy Telegram chart delivered before message-anchor storage existed", async () => {
    const oldId = "5eecda7b-de8c-48ea-a1c7-5f67d52e2e23";
    const { tool, input } = await messageTool(
      true,
      priorChartView(oldId, telegramUser.principalId, true)
    );
    expect(JSON.stringify(z.toJSONSchema(input))).toContain(oldId);
    const ctx = toolContextFor({
      auth: { current: telegramUser, initiator: telegramUser },
      channel: { kind: "channel:telegram", metadata: {} },
    });
    await expect(
      tool.execute(input.parse({ text: "원본 차트예요.", chartId: oldId }), ctx)
    ).resolves.toMatchObject({ chartId: oldId, reattachedChart: true });
    expect(isCreatedPriceChart(oldId, ctx)).toBe(false);
  });

  it("reattaches the exact privately delivered Telegram chart without granting edit access", async () => {
    const priorId = "efdda632-9f70-4c15-b308-b33649f581b2";
    const { tool, input } = await messageTool(true);
    const ctx = toolContextFor({
      auth: { current: telegramUser, initiator: telegramUser },
      channel: { kind: "channel:telegram", metadata: {} },
    });
    vi.mocked(hasTelegramSessionChart).mockResolvedValueOnce(true);
    const message = input.parse({ text: "같은 차트예요.", chartId: priorId });
    await expect(tool.execute(message, ctx)).resolves.toMatchObject({
      chartId: priorId,
      reattachedChart: true,
    });
    expect(isCreatedPriceChart(priorId, ctx)).toBe(false);
    expect(hasTelegramSessionChart).toHaveBeenCalledWith(
      accessScopeForUser("telegram:123"),
      ctx.session.id,
      priorId
    );
  });
  it("replays the visible final attachment from an older turn without granting edit access", async () => {
    const id = "542e1f77-4dda-4b8b-8470-5f13100d4765";
    const view = priorChartView(id);
    const { tool, input } = await messageTool(false, view);
    const ctx = toolContextFor({ auth });
    const schema = JSON.stringify(z.toJSONSchema(input));
    expect(schema).toContain(id);
    expect(schema).toContain("삼성전자 일봉");
    expect(schema).not.toContain(hiddenId);
    await expect(
      tool.execute({ ...web, chartId: id, followUp: null }, ctx)
    ).resolves.toMatchObject({ chartId: id, text: web.text });
    expect(isCreatedPriceChart(id, ctx)).toBe(false);
    expect(readWorkspacePriceChart).toHaveBeenCalledWith(
      { userId: user.principalId, workspaceId: user.attributes.workspaceId },
      id
    );
    expect(hasCompletedChatTaskChart).not.toHaveBeenCalled();
    await Promise.all(
      [
        toolContextFor({ auth, sessionId: "other-chat" }),
        toolContextFor({
          auth: {
            ...auth,
            current: {
              ...user,
              attributes: { workspaceId: "other-workspace" },
            },
          },
        }),
        toolContextFor({
          auth: { ...auth, current: { ...user, principalId: "other-user" } },
        }),
      ].map((other) =>
        expect(tool.execute({ ...web, chartId: id }, other)).rejects.toThrow(
          /previously delivered/u
        )
      )
    );
    await expect(
      tool.execute({ ...web, chartId: hiddenId }, ctx)
    ).rejects.toThrow(/previously delivered/u);
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(null);
    await expect(tool.execute({ ...web, chartId: id }, ctx)).rejects.toThrow(
      /previously delivered/u
    );
    const hidden = await messageTool(false, priorChartView(id, "someone-else"));
    expect(JSON.stringify(z.toJSONSchema(hidden.input))).not.toContain(id);
    await expect(
      hidden.tool.execute({ ...web, chartId: id }, ctx)
    ).rejects.toThrow(/previously delivered/u);
  });

  it("can replay a completed worker chart delivered to the caller's current chat", async () => {
    const { tool } = await messageTool();
    const id = "071eaa9f-9968-4a21-ad02-fe49b640f36f";
    vi.mocked(hasCompletedChatTaskChart).mockResolvedValue(true);
    const ctx = toolContextFor({ auth });
    await expect(
      tool.execute({ ...web, chartId: id }, ctx)
    ).resolves.toMatchObject({ chartId: id });
    expect(hasCompletedChatTaskChart).toHaveBeenCalledWith(
      { userId: user.principalId, workspaceId: user.attributes.workspaceId },
      ctx.session.id,
      id
    );
    expect(isCreatedPriceChart(id, ctx)).toBe(false);
  });
  it("can replay an authorized proactive chart attachment without granting edit access", async () => {
    const { tool } = await messageTool();
    const id = "18bcc320-86cf-48da-913e-32a6b74c3181";
    const ctx = toolContextFor({ auth });
    vi.mocked(hasPublishedChartFinding).mockResolvedValueOnce(true);
    await expect(
      tool.execute({ ...web, chartId: id }, ctx)
    ).resolves.toMatchObject({ chartId: id });
    expect(hasPublishedChartFinding).toHaveBeenCalledWith(
      expect.any(String),
      { userId: user.principalId, workspaceId: user.attributes.workspaceId },
      ctx.session.id,
      id
    );
    expect(isCreatedPriceChart(id, ctx)).toBe(false);
  });
});
