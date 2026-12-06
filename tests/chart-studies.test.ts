import { expect, it } from "vitest";
import { z } from "zod";
import {
  indicatorCatalog,
  indicatorCategories,
  searchIndicatorCatalog,
} from "../web/telegram-chart-viewer/indicator-catalog.js";
import {
  buildChartSnapshot,
  candleSource,
  type ChartSubmission,
} from "../shared/telegram-chart/contract";
import {
  defaultIndicatorWarmupBars,
  indicatorRequest,
  indicatorType,
} from "../shared/telegram-chart/indicator-requests";
import {
  computeChartStudies,
  computeDefaultChartStudy,
} from "../shared/telegram-chart/studies";
import {
  computeHistoricalStudies,
  historyWarmupCount,
} from "../shared/telegram-chart/study-calculation";

function candle(index: number, close: number) {
  return {
    at: new Date(Date.UTC(2025, 10, 2, 5, index)).toISOString(),
    open: close,
    high: close + 1,
    low: close - 0.5,
    close,
    volume: 10 + index,
  };
}

function submission(
  candles: ChartSubmission["candles"],
  visibleFrom: string
): ChartSubmission {
  return {
    symbol: "NVDA",
    name: "엔비디아",
    unit: "USD",
    timeZone: "America/New_York",
    interval: "1m",
    period: { kind: "latest", count: 100 },
    from: null,
    through: null,
    complete: true,
    source: candleSource,
    candles,
    visibleFrom,
    movingAverages: [],
  };
}

it.each(indicatorType.options)(
  "projects %s into bounded visible candle coordinates",
  (type) => {
    const candles = Array.from({ length: 280 }, (_, i) =>
      candle(i, 120 + (i % 13) - (i % 7))
    );
    const start = candle(200, 120).at;
    const request = indicatorRequest.parse(
      ["ema", "sma", "bollinger"].includes(type)
        ? { type, period: 20 }
        : { type }
    );
    const { studies, evidence } = computeChartStudies(candles, start, [
      request,
    ]);
    expect(computeDefaultChartStudy(submission(candles, start), type)).toEqual(
      studies[0]
    );
    const { type: _type, ...parameters } = request;
    expect(studies[0]).toMatchObject({
      type,
      parameters,
      pane: indicatorCatalog.find((item) => item.type === type)?.pane,
    });
    expect(evidence[0]).toMatchObject({
      type,
      parameters,
      asOf: candles.at(-1)?.at,
    });
    expect(
      buildChartSnapshot({ ...submission(candles, start), studies }).studies
    ).toEqual(studies);
    const plotted = studies[0];
    expect(
      plotted?.series.every(({ points }) =>
        points.every(([bar]) => bar >= 0 && bar < 80)
      )
    ).toBe(true);
    expect(
      [
        plotted?.series.some(({ points }) => points.length),
        plotted?.markers?.length,
        plotted?.bins?.length,
      ].some(Boolean)
    ).toBe(true);
  }
);

it("reuses the frozen study only for the same parameters, and observes the saved bar time for new fractals", () => {
  const candles = [3, 4, 9, 4, 3].map((close, i) => candle(i, close));
  const first = candle(0, 3).at;
  const chart = submission(candles, first);
  const prior = computeChartStudies(candles, first, [
    { type: "sma", period: 2 },
    { type: "sma", period: 20 },
  ]).studies;
  const snapshot = { ...chart, studies: prior };
  expect(computeDefaultChartStudy(snapshot, "sma")).toBe(prior[1]);
  expect(computeDefaultChartStudy(chart, "rsi").series[0]?.points).toEqual([]);
  expect(computeDefaultChartStudy(chart, "williams_fractal").markers).toEqual(
    []
  );
  expect(
    computeDefaultChartStudy(
      { ...chart, observedAt: candle(5, 3).at },
      "williams_fractal"
    ).markers
  ).toEqual([{ bar: 2, confirmedBar: 4, kind: "high", value: 10 }]);
});

it("extends the configured SMA and RSI into the past using seed candles and preserves anchored ranges", () => {
  const candles = Array.from({ length: 600 }, (_, i) =>
    candle(i, 100 + (i % 13))
  );
  const requests = [
    { type: "sma", period: 224 },
    { type: "rsi", period: 14 },
    { type: "anchored_vwap" },
    { type: "volume_profile", binCount: 7 },
  ] as const;
  const issued = computeChartStudies(candles, candle(510, 1).at, [
    ...requests,
  ]).studies;
  const from = candle(450, 1).at;
  expect(historyWarmupCount([], [])).toBe(defaultIndicatorWarmupBars);
  expect(historyWarmupCount(issued, [5, 20])).toBe(223);
  expect(historyWarmupCount(issued, [400])).toBe(399);
  const prior = computeHistoricalStudies(candles, from, issued);
  expect(prior).toEqual(
    computeChartStudies(candles, from, [requests[0], requests[1]]).studies
  );
  expect(prior.map((study) => study.series[0]?.points[0]?.[0])).toEqual([0, 0]);
});

it("lists every supported study once and makes each entry discoverable by name", () => {
  expect(indicatorCatalog.map(({ type }) => type).toSorted()).toEqual(
    indicatorType.options.toSorted()
  );
  expect(indicatorCatalog).toHaveLength(36);
  for (const item of indicatorCatalog) {
    expect(searchIndicatorCatalog(item.name)[0]?.type).toBe(item.type);
  }
  expect(searchIndicatorCatalog("상단 지표")).toHaveLength(12);
  expect(searchIndicatorCatalog("하단 지표")).toHaveLength(24);
  for (const category of indicatorCategories) {
    expect(searchIndicatorCatalog("", category)).toEqual(
      indicatorCatalog.filter((item) => item.category === category)
    );
  }
});

it("finds Korean names, common aliases and acronyms through spacing and punctuation", () => {
  for (const [query, firstType] of [
    ["Ｒｓｉ", "rsi"],
    ["이동평균", "sma"],
    ["알에스아이", "rsi"],
    ["상대 강도 지수", "rsi"],
    ["relative strength index", "rsi"],
    ["스토카스틱 RSI", "stochastic_rsi"],
    ["볼밴", "bollinger"],
    ["AD 라인", "ad_line"],
    ["a/d", "ad_line"],
    ["매물대", "volume_profile"],
    ["%B", "bollinger_percent_b"],
    ["MACD 하단", "macd"],
  ] as const) {
    expect(searchIndicatorCatalog(query)[0]?.type).toBe(firstType);
  }
  expect(searchIndicatorCatalog("RSI", "변동성")).toEqual([]);
  expect(searchIndicatorCatalog("지원하지않는지표")).toEqual([]);
});

it("seeds custom EMA lengths with historical bars without widening the display or inventing unavailable values", () => {
  const candles = Array.from({ length: 225 }, (_, i) => candle(i, i + 1));
  const start = candle(223, 224).at;
  const { studies, evidence } = computeChartStudies(candles, start, [
    { type: "ema", period: 224 },
    { type: "ema", period: 15 },
    { type: "rsi", period: 14 },
  ]);
  expect(studies.map(({ label }) => label)).toEqual([
    "EMA 224",
    "EMA 15",
    "RSI 14",
  ]);
  expect(studies[0]?.series[0]?.points).toEqual([
    [0, 112.5],
    [1, 113.5],
  ]);
  expect(evidence[0]?.lines[0]).toMatchObject({
    previous: 112.5,
    latest: 113.5,
  });
  expect(evidence[2]?.lines[0]).toMatchObject({ previous: 100, latest: 100 });
  const short = computeChartStudies(candles.slice(-2), start, [
    { type: "ema", period: 224 },
  ]);
  expect(short.studies[0]?.series[0]?.points).toEqual([]);
  expect(short.evidence[0]?.lines[0]).toMatchObject({
    previous: null,
    latest: null,
  });
});

it("anchors only AVWAP and volume-at-price to the visible range", () => {
  const candles = [candle(0, 2000), candle(1, 9), candle(2, 11)];
  const start = candle(1, 9).at;
  const { studies, evidence } = computeChartStudies(candles, start, [
    { type: "vwap" },
    { type: "anchored_vwap" },
    { type: "volume_profile", binCount: 3 },
    { type: "obv" },
    { type: "ad_line" },
  ]);
  expect(evidence[0]?.calculationFrom).toBe(candles[0]?.at);
  expect(evidence[0]?.lines[0]?.previous).toBeGreaterThan(900);
  expect(evidence[1]).toMatchObject({
    anchor: start,
    calculationFrom: start,
    lines: [{ previous: 9.16666667 }],
  });
  expect(studies[2]?.bins?.[0]?.bottom).toBe(8.5);
  expect(studies[2]?.bins?.at(-1)?.top).toBe(12);
  expect(
    studies[2]?.bins?.reduce((total, bin) => total + bin.value, 0)
  ).toBeCloseTo(23);
  expect(evidence[2]?.highestVolumeBin?.value).toBeGreaterThan(0);
  expect(evidence[3]?.lines).toMatchObject([{ previous: -11, latest: 1 }]);
  expect(evidence[4]?.calculationFrom).toBe(candles[0]?.at);
  const zeros = candles.map((bar) => Object.assign({}, bar, { volume: 0 }));
  const empty = computeChartStudies(zeros, start, [
    { type: "anchored_vwap" },
    { type: "volume_profile", binCount: 3 },
  ]);
  expect(empty.evidence[0]?.lines[0]?.latest).toBeNull();
  expect(empty.evidence[1]?.highestVolumeBin).toBeNull();
});

it("dates confirmed fractals and excludes displaced future closes from evidence", () => {
  const candles = [4, 6, 9, 7, 5, 10, 14].map((high, i) =>
    Object.assign(candle(i, 3), { high })
  );
  const start = candle(1, 3).at;
  const { studies, evidence } = computeChartStudies(candles, start, [
    { type: "williams_fractal", period: 2 },
    {
      type: "ichimoku",
      conversionPeriod: 2,
      basePeriod: 2,
      spanBPeriod: 3,
      displacement: 1,
    },
  ]);
  expect(studies[0]?.markers).toEqual([
    { bar: 1, confirmedBar: 3, kind: "high", value: 9 },
  ]);
  expect(evidence[0]?.lastConfirmed).toEqual([
    { at: candles[2]?.at, confirmedAt: candles[4]?.at, kind: "high", value: 9 },
  ]);
  const lagging = studies[1]?.series.find(({ key }) => key === "lagging");
  expect(lagging?.points.at(-1)).toEqual([4, 3]);
  expect(evidence[1]?.lines.map(({ key }) => key)).toEqual([
    "conversion",
    "base",
    "span_a",
    "span_b",
  ]);
});

it("rejects unordered, unconfirmed and off-chart data at the snapshot boundary", () => {
  const candles = [candle(0, 10), candle(1, 11)];
  const start = candle(0, 10).at;
  const base = submission(candles, start);
  const { studies } = computeChartStudies(candles, start, [{ type: "obv" }]);
  const sample = studies[0];
  if (!sample) throw new Error("Missing study fixture");
  const line = sample.series[0];
  if (!line) throw new Error("Missing line fixture");
  const invalid: [number, number][][] = [
    [
      [1, 2],
      [0, 1],
    ],
    [[2, 3]],
    [
      [0, 1],
      [0, 2],
    ],
    [[0, NaN]],
  ];
  for (const points of invalid) {
    expect(() =>
      buildChartSnapshot({
        ...base,
        studies: [{ ...sample, series: [{ ...line, points }] }],
      })
    ).toThrow(z.ZodError);
  }
  expect(() =>
    buildChartSnapshot({
      ...base,
      studies: [
        {
          ...sample,
          type: "williams_fractal",
          parameters: { period: 1 },
          series: [],
          markers: [{ bar: 1, confirmedBar: 2, kind: "low", value: 2 }],
        },
      ],
    })
  ).toThrow(z.ZodError);
  expect(() =>
    buildChartSnapshot({
      ...base,
      studies: Array.from({ length: 9 }, () => sample),
    })
  ).toThrow(z.ZodError);
});

it("withholds a right-edge fractal until the confirming minute actually elapses", () => {
  const candles = [4, 9, 6].map((high, i) =>
    Object.assign(candle(i, 3), { high })
  );
  const requests = [
    indicatorRequest.parse({ type: "williams_fractal", period: 1 }),
    indicatorRequest.parse({ type: "sma", period: 2 }),
  ];
  const start = candle(0, 3).at;
  const market = { interval: "1m", timeZone: "America/New_York" } as const;
  const lastAt = Date.parse(candle(2, 3).at);
  const provisional = computeChartStudies(candles, start, requests, {
    ...market,
    observedAt: lastAt + 59_999,
  });
  expect(provisional.studies[0]?.markers).toEqual([]);
  expect(provisional.evidence[0]).toMatchObject({
    asOfBarClosed: false,
    lastConfirmed: [],
  });
  expect(provisional.evidence[1]?.lines[0]?.latest).toBe(3);
  const confirmed = computeChartStudies(candles, start, requests, {
    ...market,
    observedAt: lastAt + 60_000,
  });
  expect(confirmed.evidence[0]).toMatchObject({
    asOfBarClosed: true,
    lastConfirmed: [{ kind: "high", value: 9, confirmedAt: candle(2, 3).at }],
  });
});

it("resolves daily finality against the exchange date across a DST change", () => {
  const dates = [
    "2025-10-30T04:00:00Z",
    "2025-10-31T04:00:00Z",
    "2025-11-03T05:00:00Z",
  ];
  const candles = dates.map((at, i) =>
    Object.assign(candle(i, 3), { at, high: i === 1 ? 9 : 5 })
  );
  const start = "2025-10-30T00:00:00-04:00";
  const market = { interval: "1d", timeZone: "America/New_York" } as const;
  const request = [
    indicatorRequest.parse({ type: "williams_fractal", period: 1 }),
  ];
  const intraday = computeChartStudies(candles, start, request, {
    ...market,
    observedAt: Date.parse("2025-11-04T04:59:59Z"),
  });
  expect(intraday.evidence[0]).toMatchObject({
    asOfBarClosed: null,
    lastConfirmed: [],
  });
  const past = computeChartStudies(candles, start, request, {
    ...market,
    observedAt: Date.parse("2025-11-04T05:00:00Z"),
  });
  expect(past.evidence[0]).toMatchObject({
    asOfBarClosed: true,
    lastConfirmed: [{ kind: "high", value: 9 }],
  });
});
