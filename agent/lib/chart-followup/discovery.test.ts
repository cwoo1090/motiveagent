import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  claimChartWatchCandidate,
  settleChartWatchCandidate,
} from "@db/services/chart-watch-candidates";
import { queueChartCloseWatch } from "@db/services/chart-close-watches";
import { getGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import {
  buildChartSnapshot,
  candleSource,
} from "@shared/telegram-chart/contract";
import type * as Environment from "@shared/environment";
import { runChartWatchDiscovery } from "./discovery";

vi.mock("@db/services/chart-watch-candidates");
vi.mock("@db/services/chart-close-watches");
vi.mock("@db/services/settings", () => ({
  getGatewayModel: vi.fn<typeof getGatewayModel>(),
}));
vi.mock("@shared/environment", async (original) => {
  const { env } = await original<typeof Environment>();
  return {
    env: {
      ...env,
      MOTIVE_PROACTIVE_REVIEW: "1",
      MOTIVE_WEBCHAT_PILOT_USER_ID: "investor",
      OPENROUTER_API_KEY: "chart-discovery-test",
    },
  };
});

const at = new Date("2026-12-01T13:00:00Z");
const chart = buildChartSnapshot({
  symbol: "NET",
  name: "Cloudflare",
  unit: "USD",
  interval: "1d",
  timeZone: "America/New_York",
  observedAt: at.toISOString(),
  period: { kind: "latest", count: 3 },
  from: null,
  through: null,
  complete: true,
  visibleFrom: "2026-11-27T14:30:00Z",
  movingAverages: [3],
  source: candleSource,
  candles: ["2026-11-27", "2026-11-30", "2026-12-01"].map((day, i) => ({
    at: day + "T14:30:00Z",
    open: 100,
    high: 104,
    low: 98,
    close: 101 + i,
    volume: 10,
  })),
});
const job = {
  scope: { workspaceId: "workspace", userId: "investor" },
  namespace: "pilot",
  scopeKey: "key",
  sessionId: "thread",
  turnId: "clarification",
  chartId: "fb657bda-9502-4881-98f1-5d722318545f",
  candidateToken: "4261317b-5352-4739-b991-33dfebf152e6" as const,
  question: "그럼 오늘 종가까지 그 선 지킬지가 궁금해.",
  answers: ["오늘은 아직 장전이라 종가로 지켰는지는 열려 있어요."],
  previous: {
    question: "NET 3일선을 확인해줘.",
    answers: ["NET은 3일선 위에 있습니다."],
  },
  originMessageIds: ["message:original"],
  deliveredAt: at,
  chart,
};
const chosen = {
  action: "watch",
  period: 3,
  userExcerpt: "오늘 종가까지 그 선 지킬지",
  answerExcerpt: "장전이라 종가로 지켰는지는 열려 있어요.",
};
const api = vi.fn<typeof fetch>();
function reply(choice: Record<string, string | number | null | undefined>) {
  api.mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          message: { role: "assistant", content: JSON.stringify(choice) },
          finish_reason: "stop",
        },
      ],
    })
  );
}
beforeEach(() => {
  vi.mocked(getGatewayModel).mockResolvedValue(openRouterHydrogen.id);
  vi.mocked(claimChartWatchCandidate).mockResolvedValue(job);
  vi.stubGlobal("fetch", api);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("grounds an implicit next-close question in its own exchange and uses the preceding chart as context", async () => {
  reply(chosen);
  await runChartWatchDiscovery();
  expect(queueChartCloseWatch).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: job.sessionId,
      turnId: job.turnId,
      chartId: job.chartId,
      candidateToken: job.candidateToken,
      period: 3,
      userExcerpt: chosen.userExcerpt,
      answerExcerpt: chosen.answerExcerpt,
      dueAt: new Date("2026-12-02T05:00:00.000Z"),
    })
  );
  expect(settleChartWatchCandidate).toHaveBeenCalledWith(job);
  const input = api.mock.calls[0]?.[1]?.body;
  expect(input).toContain(job.previous.question);
  expect(input).not.toContain(job.candidateToken);
});

it.each([
  {
    ...chosen,
    action: "skip",
    period: null,
    userExcerpt: null,
    answerExcerpt: null,
  },
  { ...chosen, period: 50 },
  { ...chosen, userExcerpt: job.previous.question },
  { ...chosen, answerExcerpt: job.previous.answers[0] },
])(
  "closes unsupported classifications without creating a watch",
  async (choice) => {
    reply(choice);
    await runChartWatchDiscovery();
    expect(queueChartCloseWatch).not.toHaveBeenCalled();
    expect(settleChartWatchCandidate).toHaveBeenCalledWith(job);
  }
);

it("withholds unsafe context and missing studies before calling a model", async () => {
  vi.mocked(claimChartWatchCandidate)
    .mockResolvedValueOnce({
      ...job,
      previous: { question: "Don't save this.", answers: ["OK"] },
    })
    .mockResolvedValueOnce({ ...job, chart: { ...chart, movingAverages: [] } });
  await runChartWatchDiscovery();
  await runChartWatchDiscovery();
  expect(api).not.toHaveBeenCalled();
  expect(queueChartCloseWatch).not.toHaveBeenCalled();
});

it("releases a failed discovery for a later retry", async () => {
  api.mockRejectedValueOnce(new Error("provider unavailable"));
  await runChartWatchDiscovery();
  expect(settleChartWatchCandidate).toHaveBeenCalledWith(job, true);
  expect(queueChartCloseWatch).not.toHaveBeenCalled();
});
