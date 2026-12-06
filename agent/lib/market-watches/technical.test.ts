import { describe, expect, it, vi } from "vitest";
import type { finishMarketWatch } from "@db/services/market-watches";
import type { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import type * as CandleProvider from "@agent/lib/market-quotes/candles";
import {
  availableMarketCandles,
  readMarketCandleWindow,
} from "@agent/lib/market-quotes/candles";
import { marketWatchRule } from "@shared/market-data/watch";
import {
  checkCandleWatch,
  loadWatchCandles,
  validateCandleWatch,
} from "./technical";

const { python } = vi.hoisted(() => ({
  python: vi.fn<typeof runPythonAnalysis>(),
}));
vi.mock("@agent/lib/python-analysis/execution", () => ({
  runPythonAnalysis: python,
}));
vi.mock("@agent/lib/market-quotes/candles", async (importOriginal) => ({
  ...(await importOriginal<typeof CandleProvider>()),
  readMarketCandleWindow: vi.fn<typeof readMarketCandleWindow>(),
}));

type Watch = Parameters<typeof finishMarketWatch>[0];
const armedAt = new Date("2026-12-03T01:01:00Z");
const base = {
  id: "watch",
  namespace: "test",
  workspaceId: "owner",
  userId: "user",
  sessionId: "chat",
  channel: "web",
  topicId: 0,
  anchorId: "",
  requestKey: "call",
  language: "ko",
  mode: "each_change",
  status: "active",
  validationAttempts: 0,
  validationError: null,
  armedAt,
  state: {},
  alertContext: null,
  timeZone: "Asia/Seoul",
  nextCheckAt: armedAt,
  lastCheckAt: null,
  lastCheck: null,
  lease: null,
  leaseUntil: null,
  revision: 0,
} satisfies Omit<Watch, "rule">;

function bar(at: string, close: number, readyAt = Date.parse(at) + 60_000) {
  return {
    at,
    readyAt,
    close,
    open: close,
    low: close,
    high: close,
    volume: 10,
  };
}

function quoteBars(interval: "1m" | "1d", candles: ReturnType<typeof bar>[]) {
  const provider = availableMarketCandles.parse({
    status: "available",
    symbol: "005930",
    name: "삼성전자",
    unit: "KRW",
    interval,
    timeZone: "Asia/Seoul",
    from: null,
    through: null,
    complete: true,
    count: candles.length,
    firstAt: candles[0]?.at,
    lastAt: candles.at(-1)?.at,
    summary: {
      firstOpen: "100",
      high: "120",
      low: "90",
      lastClose: "101",
      volume: 10,
      changePercent: "0.0000",
    },
    candles: candles.map(({ readyAt: _readyAt, ...item }) => ({
      ...item,
      open: String(item.open),
      high: String(item.high),
      low: String(item.low),
      close: String(item.close),
      volume: String(item.volume),
    })),
    source: {
      title: "토스증권",
      url: "https://developers.tossinvest.com/docs/market-data",
    },
  });
  vi.mocked(readMarketCandleWindow).mockResolvedValue({
    result: { ...provider, observedAt: "2026-12-03T15:00:00Z" },
    preceding: [],
  });
}

describe("indicator and Python watches", () => {
  it("combines real SMA and RSI across intervals without using a daily bar that closes later", async () => {
    const rule = marketWatchRule.parse({
      kind: "technical",
      symbol: "005930",
      market: "KR",
      label: "SMA 돌파와 RSI 회복",
      evaluation: "1m",
      anyOf: [
        {
          allOf: [
            {
              left: { kind: "candle", interval: "1m", field: "close" },
              op: "crosses_above",
              right: {
                kind: "indicator",
                interval: "1d",
                request: { type: "sma", period: 2 },
              },
            },
            {
              left: {
                kind: "indicator",
                interval: "1m",
                request: { type: "rsi", period: 2 },
              },
              op: "gte",
              right: { kind: "number", value: 60 },
            },
          ],
        },
      ],
    });
    if (rule.kind !== "technical")
      throw new Error("Expected a technical rule.");
    const minutes = [95, 94, 93, 96, 103, 104].map((close, index) =>
      bar(`2026-12-03T01:0${String(index)}:00Z`, close)
    );
    const inputs = {
      "1m": minutes,
      "1d": [
        bar("2026-12-01T00:00:00Z", 100, Date.parse("2026-12-01T15:00:00Z")),
        bar("2026-12-02T00:00:00Z", 100, Date.parse("2026-12-02T15:00:00Z")),
        bar("2026-12-03T00:00:00Z", 1_000, Date.parse("2026-12-03T15:00:00Z")),
      ],
    };
    const watch: Watch = {
      ...base,
      rule,
      state: { candle: { at: "2026-12-03T01:02:00Z", matched: false } },
    };
    const result = await checkCandleWatch(
      watch,
      rule,
      inputs,
      new Date("2026-12-03T01:06:00Z")
    );
    expect(result.alert?.key).toBe("candle:1m:2026-12-03T01:04:00Z");
    expect(result.alert?.text).toContain("103");
    expect(result.alert?.text).toContain("100");
    expect(python).not.toHaveBeenCalled();
  });

  it("keeps the same-date daily bar out until exchange date rollover", async () => {
    quoteBars("1d", [
      bar("2026-12-02T00:00:00Z", 100),
      bar("2026-12-03T00:00:00Z", 110),
    ]);
    const rule = { symbol: "005930", market: "KR" } as const;
    const closed = (now: string) =>
      loadWatchCandles(
        rule,
        "1d",
        2,
        new Date(now),
        AbortSignal.timeout(1_000)
      );
    await expect(closed("2026-12-03T14:59:00Z")).resolves.toHaveLength(1);
    await expect(closed("2026-12-03T15:00:00Z")).resolves.toHaveLength(2);
  });

  it("validates saved Python against closed candles, uses only price data and reuses the result for the same candle", async () => {
    python.mockClear();
    const rule = marketWatchRule.parse({
      kind: "python",
      symbol: "005930",
      market: "KR",
      label: "조건 확인",
      evaluation: "1m",
      lookback: { "1m": 2 },
      script: "emit({'matched': False, 'evidence': []})",
    });
    if (rule.kind !== "python") throw new Error("Expected a Python rule.");
    const minutes = [
      bar("2026-12-03T01:00:00Z", 100),
      bar("2026-12-03T01:01:00Z", 101),
      bar("2026-12-03T01:02:00Z", 102),
    ];
    quoteBars("1m", minutes);
    const now = new Date("2026-12-03T01:02:30Z");
    python.mockResolvedValueOnce({
      status: "ok",
      result: { matched: false, evidence: [] },
    });
    const state = await validateCandleWatch(
      rule,
      now,
      AbortSignal.timeout(1_000)
    );
    expect(state).toEqual({
      candle: { at: "2026-12-03T01:01:00.000Z", matched: false },
    });
    const call = python.mock.calls[0]?.[0];
    expect(call?.code).toBe(rule.script);
    expect(call?.files[0]?.content).toContain("2026-12-03T01:01:00.000Z");
    expect(call?.files[0]?.content).not.toContain("2026-12-03T01:02:00");
    python.mockResolvedValueOnce({
      status: "ok",
      result: { matched: "yes", evidence: [] },
    });
    await expect(
      validateCandleWatch(rule, now, AbortSignal.timeout(1_000))
    ).rejects.toThrow(/expected boolean/u);
    const watch: Watch = { ...base, rule, state };
    const closedMinutes = minutes.slice(0, 2);
    expect(
      await checkCandleWatch(watch, rule, { "1m": closedMinutes }, now)
    ).toEqual({ status: "observed" });
    expect(python).toHaveBeenCalledTimes(2);
    python.mockResolvedValueOnce({
      status: "ok",
      result: { matched: true, evidence: [{ label: "관측값", value: 102 }] },
    });
    await expect(
      checkCandleWatch(
        watch,
        rule,
        { "1m": minutes },
        new Date("2026-12-03T01:03:30Z")
      )
    ).resolves.toMatchObject({
      alert: { key: "candle:1m:2026-12-03T01:02:00Z" },
    });
  });
});
