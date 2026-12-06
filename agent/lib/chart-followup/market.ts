import {
  endOfMarketDay,
  readMarketCandles,
} from "@agent/lib/market-quotes/candles";
import type { ChartCloseObservation } from "@shared/personal-memory/chart-followup";
import { marketDate } from "@shared/market-data/toss";
import {
  buildChartSnapshot,
  isCurrentChartWindow,
  type PriceChartSnapshot,
} from "@shared/telegram-chart/contract";
import {
  computeChartStudies,
  lastBarClosed,
} from "@shared/telegram-chart/studies";

function afterSessionDate(day: string, timeZone: string) {
  return new Date(Date.parse(endOfMarketDay(day, timeZone)) + 1);
}

// Daily candles carry no exchange finalization flag. Only a fresh read on a
// later exchange-local date can resolve a forming daily candle.
export function chartCloseTarget(chart: PriceChartSnapshot, originAt: Date) {
  const last = chart.candles.at(-1);
  if (chart.interval !== "1d" || !chart.observedAt || !last) return null;
  const observed = new Date(chart.observedAt);
  const day = marketDate(chart.market, observed);
  const lastDay = marketDate(chart.market, new Date(last.at));
  if (
    observed > originAt ||
    marketDate(chart.market, originAt) !== day ||
    !isCurrentChartWindow(chart.period, lastDay, day)
  )
    return null;
  return {
    sessionDate: day,
    exact: lastDay === day,
    dueAt: afterSessionDate(day, chart.timeZone),
  };
}

type Outcome =
  | {
      status: "ready";
      evidence: ChartCloseObservation;
      chart: PriceChartSnapshot;
    }
  | { status: "pending"; retryAt: Date }
  | { status: "unavailable" };

export async function observeChartClose(
  {
    chart,
    period,
    originAt,
    now,
  }: {
    chart: PriceChartSnapshot;
    period: number;
    originAt: Date;
    now: Date;
  },
  signal = AbortSignal.timeout(30_000)
): Promise<Outcome> {
  const target = chartCloseTarget(chart, originAt);
  if (
    !target ||
    !Number.isInteger(period) ||
    period < 2 ||
    period > 1000 ||
    (!chart.movingAverages.includes(period) &&
      !chart.studies.some(
        (s) => s.type === "sma" && s.parameters.period === period
      ))
  )
    return { status: "unavailable" };
  if (now < target.dueAt) return { status: "pending", retryAt: target.dueAt };

  const dayOf = (at: string) => marketDate(chart.market, new Date(at));
  const today = marketDate(chart.market, now);
  const baseline = chart.candles.at(-1);
  if (!baseline) return { status: "unavailable" };
  const dayOfBaseline = dayOf(baseline.at);
  // Read adjusted history together with the newly closed session. Reusing
  // prices from the old snapshot could mix two bases across a stock split.
  const range = await readMarketCandles(
    {
      query: chart.symbol,
      interval: "1d",
      period: { kind: "dates", from: dayOf(chart.visibleFrom), through: today },
    },
    signal
  );
  signal.throwIfAborted();
  if (
    range.status === "unavailable" ||
    (range.status === "available" && !range.complete)
  )
    throw new Error("Incomplete daily price coverage.");
  if (
    range.status !== "available" ||
    !range.observedAt ||
    range.symbol !== chart.symbol ||
    range.unit !== chart.unit ||
    range.timeZone !== chart.timeZone
  )
    return { status: "unavailable" };
  const dates = range.candles.map((b) => dayOf(b.at));
  const candidate = dates.findIndex((day) => day >= target.sessionDate);
  if (candidate < 0)
    return {
      status: "pending",
      retryAt: afterSessionDate(today, chart.timeZone),
    };
  if (
    !dates.includes(dayOfBaseline) ||
    (target.exact && dates[candidate] !== target.sessionDate)
  )
    return { status: "unavailable" };
  const bar = range.candles[candidate];
  if (!bar) return { status: "unavailable" };
  const observation = {
    interval: "1d" as const,
    timeZone: chart.timeZone,
    observedAt: Math.min(now.getTime(), Date.parse(range.observedAt)),
  };
  if (!lastBarClosed(bar.at, observation))
    return {
      status: "pending",
      retryAt: afterSessionDate(dayOf(bar.at), chart.timeZone),
    };
  const next = range.candles[candidate + 1];
  if (next && lastBarClosed(next.at, observation))
    return { status: "unavailable" };

  const visible = range.candles.slice(0, candidate + 1);
  const visibleFrom = range.firstAt;
  const warmup = await readMarketCandles(
    {
      query: chart.symbol,
      interval: "1d",
      period: { kind: "latest", count: period },
    },
    signal,
    visibleFrom
  );
  signal.throwIfAborted();
  if (
    warmup.status === "unavailable" ||
    (warmup.status === "available" && !warmup.complete)
  )
    throw new Error("Incomplete moving-average history.");
  if (
    warmup.status !== "no_data" &&
    (warmup.status !== "available" ||
      warmup.symbol !== chart.symbol ||
      warmup.unit !== chart.unit ||
      warmup.timeZone !== chart.timeZone)
  )
    return { status: "unavailable" };
  const candles = [
    ...(warmup.status === "available"
      ? warmup.candles
          .filter((b) => dayOf(b.at) < dayOf(visibleFrom))
          .slice(1 - period)
      : []),
    ...visible,
  ];
  // A bounded provider query may be complete yet omit a session already
  // represented in the original chart. Don't silently skip that observation.
  const days = new Set(candles.map((b) => dayOf(b.at)));
  const first = candles[0];
  if (!first || days.size !== candles.length) return { status: "unavailable" };
  const firstDay = dayOf(first.at);
  if (
    chart.candles.some(({ at }) => {
      const day = dayOf(at);
      return day >= firstDay && !days.has(day);
    })
  )
    return { status: "unavailable" };
  const { studies } = computeChartStudies(
    candles,
    visibleFrom,
    [{ type: "sma", period }],
    observation
  );
  const reading = studies[0]?.series[0]?.points.at(-1);
  if (!reading || reading[0] !== candidate) return { status: "unavailable" };
  const sma = reading[1];
  const close = Number(bar.close);
  const relation = close > sma ? "above" : close < sma ? "below" : "at";
  const sessionDate = dayOf(bar.at);
  const evidence: ChartCloseObservation = {
    symbol: chart.symbol,
    name: chart.name,
    unit: chart.unit,
    sessionDate,
    observedAt: range.observedAt,
    close,
    sma,
    period,
    relation,
  };
  const side = { above: "위", at: "일치", below: "아래" }[relation];
  const caption = `${sessionDate} 종가 · ${String(period)}일선 ${side}`;
  const snapshot = buildChartSnapshot({
    symbol: chart.symbol,
    name: chart.name,
    unit: chart.unit,
    interval: "1d",
    timeZone: chart.timeZone,
    period: { kind: "dates", from: dayOf(visibleFrom), through: sessionDate },
    from: dayOf(visibleFrom),
    through: sessionDate,
    visibleFrom,
    complete: true,
    observedAt: range.observedAt,
    candles,
    source: range.source,
    movingAverages: [],
    studies,
    showVolume: false,
    annotations: [
      {
        id: "closed-session",
        label: caption,
        status: "observation",
        knownAtBar: candidate,
        marks: [
          {
            kind: "point",
            label: caption,
            anchor: { bar: candidate, field: "close" },
          },
        ],
      },
    ],
  });
  return { status: "ready", evidence, chart: snapshot };
}
