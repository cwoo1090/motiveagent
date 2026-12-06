import { wrapLanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { Fact } from "eve/events";
import { expect, it, vi } from "vitest";
import { dynamicContextFor } from "@tests/helpers/dynamic";
import { viewOf } from "@tests/helpers/session-view";
import { interviewToolChoice, managementInterviewRoute } from "./routing";
import { completedInterviewReply, interviewToolName } from "./reply";

const parked: Fact = {
  type: "task.started",
  data: {
    taskId: "interview-1",
    startedBy: { callId: "open" },
    kind: "tool",
    name: interviewToolName,
  },
};
function chat(attributes: Record<string, string>, events: Fact[] = []) {
  return dynamicContextFor({
    channel: { kind: "channel:telegram", metadata: {} },
    auth: {
      current: {
        authenticator: "telegram-pilot",
        principalType: "user",
        principalId: "telegram:123",
        attributes,
      },
      initiator: null,
    },
    view: viewOf([[parked], events]),
  });
}

it("keeps the interview out of the tool menu after a backtest answer replaces the command auth", async () => {
  const opening = chat({ telegramBacktest: "true" });
  const memo = vi.spyOn(opening, "memo");
  expect(await managementInterviewRoute(opening)).toBe("other-research");
  const key = memo.mock.calls[0]?.[0];
  const saved: unknown = await memo.mock.results[0]?.value;
  expect(saved).toBe(true);
  const answer = chat({});
  const resumed = vi.spyOn(answer, "memo").mockResolvedValue(saved);
  const provider = new MockLanguageModelV4({
    doStream: { stream: new ReadableStream() },
  });
  const model = wrapLanguageModel({
    model: provider,
    middleware: await interviewToolChoice(answer),
  });
  await model.doStream({
    prompt: [],
    tools: ["ask_question", "run_backtest", interviewToolName].map((name) => ({
      type: "function",
      name,
      inputSchema: { type: "object" },
    })),
  });
  expect(resumed.mock.calls[0]?.[0]).toEqual(key);
  expect(provider.doStreamCalls[0]?.tools?.map(({ name }) => name)).toEqual([
    "ask_question",
    "run_backtest",
  ]);
  expect(await managementInterviewRoute(chat({}))).toMatchObject({
    taskId: "interview-1",
  });
});

it("keeps a backtest follow-up out of an older interview and can explicitly reopen an interview", async () => {
  const scope = { runId: "run-0", turnId: "turn-0" };
  const previous: Fact[] = [
    {
      type: "model.requested",
      data: { runId: scope.runId, owner: { turnId: scope.turnId } },
    },
    {
      type: "call.requested",
      scope,
      data: {
        callId: "stray",
        owner: { runId: scope.runId },
        capability: { kind: "tool", name: interviewToolName },
        input: { action: "question" },
      },
    },
    {
      type: "call.settled",
      scope,
      data: {
        callId: "stray",
        outcome: "completed",
        output: {
          kind: "management-interview",
          text: "먼저 회사를 선택해 주세요.",
        },
      },
    },
    {
      type: "call.requested",
      scope,
      data: {
        callId: "simulate",
        owner: { runId: scope.runId },
        capability: { kind: "tool", name: "run_backtest" },
        input: {},
      },
    },
  ];
  const followUp = chat({}, previous);
  expect(completedInterviewReply(followUp.view, scope.turnId)).toBeUndefined();
  expect(await managementInterviewRoute(followUp)).toBe("other-research");
  expect(
    await managementInterviewRoute(
      chat({ interviewCompany: "삼성전자" }, previous)
    )
  ).toMatchObject({ company: "삼성전자" });
});
