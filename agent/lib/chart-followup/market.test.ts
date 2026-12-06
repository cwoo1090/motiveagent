import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  buildChartSnapshot,
  candleSource,
} from "@shared/telegram-chart/contract";
import { chartCloseTarget, observeChartClose } from "./market";

vi.mock("@shared/environment", () => ({
  env: {
    MARKET_QUOTE_GATEWAY_URL: "https://prices.example.test",
    MARKET_QUOTE_GATEWAY_TOKEN: "test",
    MARKET_QUOTE_CLIENT_ID: "test",
    MARKET_QUOTE_CLIENT_SECRET: "test",
  },
}));

const upstream = vi.fn<typeof fetch>();
const when = (day: string) => day + "T15:00:00.000Z";
function candle(day: string, close: number) {
  return {
    at: when(day),
    open: close,
    high: close + 1,
    low: close - 1,
    close,
    volume: 30,
  };
}
const previous = [
  candle("2026-11-24", 93),
  candle("2026-11-25", 94),
  candle("2026-11-27", 98),
  candle("2026-11-30", 100),
] as const;
const originAt = new Date("2026-12-01T16:00:00Z");
const targetBar = candle("2026-12-01", 105);
const nextBar = candle("2026-12-02", 99);
function origin() {
  return buildChartSnapshot({
    symbol: "NET",
    name: "Cloudflare",
    unit: "USD",
    timeZone: "America/New_York",
    interval: "1d",
    period: { kind: "latest", count: 2 },
    from: null,
    through: null,
    complete: true,
    observedAt: originAt.toISOString(),
    visibleFrom: when("2026-11-30"),
    // The original provisional price is deliberately different.
    candles: [...previous, candle("2026-12-01", 120)],
    source: candleSource,
    movingAverages: [3],
  });
}
function serve(
  candles: readonly ReturnType<typeof candle>[],
  currency = "USD"
) {
  upstream.mockImplementation((request) => {
    const url = new URL(request instanceof Request ? request.url : request);
    const before = url.searchParams.get("before");
    const all = candles
      .filter((c) => !before || Date.parse(c.at) <= Date.parse(before))
      .toReversed();
    const page = all.slice(0, Number(url.searchParams.get("count")));
    return Promise.resolve(
      Response.json({
        result: {
          candles: page.map(({ at, open, high, low, close, volume }) => ({
            timestamp: at,
            openPrice: String(open),
            highPrice: String(high),
            lowPrice: String(low),
            closePrice: String(close),
            volume: String(volume),
            currency,
          })),
          nextBefore: null,
        },
      })
    );
  });
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", upstream);
  upstream.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("waits through the entire local day, then re-fetches and marks the finalized originating session", async () => {
  const chart = origin();
  const target = chartCloseTarget(chart, originAt);
  expect(target).toEqual({
    sessionDate: "2026-12-01",
    exact: true,
    dueAt: new Date("2026-12-02T05:00:00Z"),
  });
  const forming = new Date("2026-12-02T04:50:00Z");
  vi.setSystemTime(forming);
  await expect(
    observeChartClose({ chart, period: 3, originAt, now: forming })
  ).resolves.toEqual({ status: "pending", retryAt: target?.dueAt });
  expect(upstream).not.toHaveBeenCalled();

  const now = new Date("2026-12-02T16:00:00Z");
  vi.setSystemTime(now);
  serve([...previous, targetBar, nextBar]);
  const result = await observeChartClose({ chart, period: 3, originAt, now });
  expect(result.status).toBe("ready");
  if (result.status !== "ready") throw new Error("Missing result");
  expect(result.evidence).toMatchObject({
    symbol: "NET",
    sessionDate: "2026-12-01",
    close: 105,
    sma: 101,
    period: 3,
    relation: "above",
    observedAt: now.toISOString(),
  });
  expect(result.chart.candles.at(-1)).toEqual(targetBar);
  expect(result.chart.studies[0]?.series[0]?.points.at(-1)).toEqual([1, 101]);
  expect(result.chart.annotations?.[0]?.marks[0]).toMatchObject({
    kind: "point",
    anchor: { bar: 1, field: "close" },
  });
  expect(chart.candles.at(-1)?.close).toBe(120);
});

it.each([
  { close: 100, sma: 104, relation: "below" },
  { close: 106, sma: 106, relation: "at" },
])(
  "uses freshly adjusted historical closes for a $relation outcome",
  async ({ close, sma, relation }) => {
    const now = new Date("2026-12-02T06:00:00Z");
    vi.setSystemTime(now);
    // Saved history has closes 98 and 100. The provider now supplies 104 and 108.
    serve([
      ...previous.slice(0, 2),
      candle("2026-11-27", 104),
      candle("2026-11-30", 108),
      candle("2026-12-01", close),
    ]);
    const result = await observeChartClose({
      chart: origin(),
      period: 3,
      originAt,
      now,
    });
    expect(result).toMatchObject({
      status: "ready",
      evidence: { close, sma, relation },
    });
  }
);

it("finds the first real session after the weekend and leaves an unfinished Monday unresolved", async () => {
  const original = new Date("2026-11-29T18:00:00Z");
  const chart = {
    ...origin(),
    observedAt: original.toISOString(),
    candles: previous.slice(0, 3),
    visibleFrom: previous[1].at,
  };
  expect(chartCloseTarget(chart, original)).toMatchObject({
    exact: false,
    sessionDate: "2026-11-29",
  });
  const monday = new Date("2026-11-30T22:00:00Z");
  vi.setSystemTime(monday);
  serve(previous);
  expect(
    await observeChartClose({
      chart,
      period: 3,
      originAt: original,
      now: monday,
    })
  ).toEqual({ status: "pending", retryAt: new Date("2026-12-01T05:00:00Z") });
  const tuesday = new Date("2026-12-01T14:30:00Z");
  vi.setSystemTime(tuesday);
  serve([...previous, targetBar]);
  const result = await observeChartClose({
    chart,
    period: 3,
    originAt: original,
    now: tuesday,
  });
  expect(result).toMatchObject({
    status: "ready",
    evidence: { sessionDate: "2026-11-30", close: 100, relation: "above" },
  });
});

it("does not substitute a later candle for a missing exact target or publish an older close after the next one is confirmed", async () => {
  const chart = origin();
  const now = new Date("2026-12-03T16:00:00Z");
  vi.setSystemTime(now);
  serve([...previous, nextBar]);
  await expect(
    observeChartClose({ chart, period: 3, originAt, now })
  ).resolves.toEqual({ status: "unavailable" });
  serve([...previous, targetBar, nextBar]);
  await expect(
    observeChartClose({ chart, period: 3, originAt, now })
  ).resolves.toEqual({ status: "unavailable" });
});

it("rejects a stale origin, a historical-only range, or a different moving average without fetching", async () => {
  const now = new Date("2026-12-02T16:00:00Z");
  vi.setSystemTime(now);
  const chart = origin();
  expect(chartCloseTarget(chart, now)).toBeNull();
  expect(
    chartCloseTarget(
      {
        ...chart,
        period: { kind: "dates", from: "2026-11-20", through: "2026-11-30" },
      },
      originAt
    )
  ).toBeNull();
  expect(
    chartCloseTarget({ ...chart, observedAt: undefined }, originAt)
  ).toBeNull();
  await expect(
    observeChartClose({ chart, period: 50, originAt, now })
  ).resolves.toEqual({ status: "unavailable" });
  expect(upstream).not.toHaveBeenCalled();
});

it("withholds missing calculation inputs and retries provider transport failures separately", async () => {
  const now = new Date("2026-12-02T06:00:00Z");
  vi.setSystemTime(now);
  const chart = origin();
  serve([previous[3], targetBar]);
  await expect(
    observeChartClose({ chart, period: 3, originAt, now })
  ).resolves.toEqual({ status: "unavailable" });
  upstream.mockRejectedValueOnce(new Error("Offline"));
  await expect(
    observeChartClose({ chart, period: 3, originAt, now })
  ).rejects.toThrow("Incomplete daily price coverage");
});

it("waits until the correct Seoul and daylight-saving New York local midnight", () => {
  const chart = origin();
  const kr = {
    ...chart,
    market: "KR" as const,
    unit: "KRW" as const,
    timeZone: "Asia/Seoul" as const,
    observedAt: "2026-12-01T08:00:00Z",
    candles: [{ ...targetBar, at: "2026-12-01T00:00:00Z" }],
  };
  expect(chartCloseTarget(kr, new Date(kr.observedAt))?.dueAt).toEqual(
    new Date("2026-12-01T15:00:00Z")
  );
  const dst = {
    ...chart,
    observedAt: "2026-03-08T15:00:00Z",
    candles: [candle("2026-03-06", 100)],
  };
  expect(chartCloseTarget(dst, new Date(dst.observedAt))?.dueAt).toEqual(
    new Date("2026-03-09T04:00:00Z")
  );
});
