import { afterEach, expect, it, vi } from "vitest";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { ChartCloseObservation } from "@shared/personal-memory/chart-followup";
import { decideChartCloseContact } from "./contact";

vi.mock("@agent/lib/distill-personal-memory", () => ({
  memoryModel: () =>
    createOpenRouter({ apiKey: "contact-test" }).chat("fixture"),
}));

const turn = {
  sessionId: "private-thread",
  turnId: "private-origin",
  originMessageIds: ["message:original"],
  deliveredAt: "2026-12-01T13:00:00Z",
  question: "NET이 종가까지 50일선을 지킬까?",
  answers: ["장전 가격은 선 위이고, 이번 거래일 종가는 아직 확인할 수 없어요."],
};
const observation: ChartCloseObservation = {
  name: "Cloudflare",
  symbol: "NET",
  unit: "USD",
  sessionDate: "2026-12-01",
  observedAt: "2026-12-02T05:04:00Z",
  period: 50,
  close: 323.47,
  sma: 321.25,
  relation: "above",
};
const base = {
  scope: { userId: "private-reader", workspaceId: "private-workspace" },
  turn,
  context: { turns: [turn], findings: [] },
  userExcerpt: "종가까지 50일선을 지킬까?",
  answerExcerpt: "종가는 아직 확인할 수 없어요.",
  observation,
  now: new Date("2026-12-02T05:05:00Z"),
};
const draft = {
  action: "send_now",
  reason: "미정이던 마감 위치가 확인됐다.",
  message:
    "NET이 종가까지 50일선을 지킬지 궁금해하셨죠. {date} 종가는 {close}로 50일선 {sma} 위에서 마감했어요.",
};
const verified = {
  supportsClaims: true,
  supportsTiming: true,
  addsToLastAnswer: true,
};

const fetchModel = vi.fn<typeof fetch>();
function replies(...responses: (typeof draft | typeof verified)[]) {
  vi.stubGlobal("fetch", fetchModel);
  for (const response of responses)
    fetchModel.mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: { role: "assistant", content: JSON.stringify(response) },
            finish_reason: "stop",
          },
        ],
      })
    );
}
afterEach(() => {
  vi.unstubAllGlobals();
  fetchModel.mockReset();
});

it("binds the draft to the actual origin and fills the date and prices from the closed candle", async () => {
  replies(draft, verified);
  const decision = await decideChartCloseContact(base);
  expect(decision).toEqual({
    action: "send_now",
    reason: draft.reason,
    text: "NET이 종가까지 50일선을 지킬지 궁금해하셨죠. 2026-12-01 종가는 $323.47로 50일선 $321.25 위에서 마감했어요.",
  });
  const secondRequest = await new Response(
    fetchModel.mock.calls[1]?.[1]?.body
  ).text();
  expect(secondRequest).toContain("$323.47");
  expect(secondRequest).toContain(turn.question);
  expect(secondRequest).not.toContain(turn.sessionId);
  expect(secondRequest).not.toContain(base.scope.userId);
});

it.each([
  { userExcerpt: "매수했다고 했죠" },
  { answerExcerpt: "아직 팔지 않았어요" },
  { context: { turns: [], findings: [] } },
  { observation: { ...observation, relation: "below" as const } },
])(
  "keeps mismatched evidence private before consulting the model",
  async (change) => {
    replies();
    expect(await decideChartCloseContact({ ...base, ...change })).toMatchObject(
      { action: "use_on_return" }
    );
    expect(fetchModel).not.toHaveBeenCalled();
  }
);

it.each([
  ["close", "NET은 이제 안 봐도 돼."],
  ["use_on_return", "지금은 급한 보험 서류만 확인해 줘."],
])("compares later turns before deciding %s", async (action, question) => {
  const latest = {
    ...turn,
    sessionId: "other-thread",
    turnId: "other-turn",
    question,
    answers: ["알겠어요."],
    deliveredAt: "2026-12-02T05:04:15Z",
  };
  replies({ ...draft, action });
  expect(
    await decideChartCloseContact({
      ...base,
      context: { turns: [latest, turn], findings: [] },
    })
  ).toEqual({ action, reason: draft.reason });
  const request = await new Response(
    fetchModel.mock.calls[0]?.[1]?.body
  ).text();
  expect(request).toContain(question);
  expect(fetchModel).toHaveBeenCalledOnce();
});

it.each([
  ["supportsTiming", "use_on_return"],
  ["supportsClaims", "use_on_return"],
  ["addsToLastAnswer", "close"],
])(
  "withholds the draft if the independent %s check fails",
  async (check, action) => {
    replies(draft, { ...verified, [check]: false });
    const decision = await decideChartCloseContact(base);
    expect(decision.action).toBe(action);
    expect(decision).not.toHaveProperty("text");
  }
);

it("rejects an ungrounded drafted price before it can be published", async () => {
  replies({ ...draft, message: draft.message.replace("{close}", "$999") });
  expect((await decideChartCloseContact(base)).action).toBe("use_on_return");
  expect(fetchModel).toHaveBeenCalledOnce();
});
