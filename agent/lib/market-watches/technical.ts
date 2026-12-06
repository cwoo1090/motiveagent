import { z } from "zod";
import {
  endOfMarketDay,
  readMarketCandleWindow,
} from "@agent/lib/market-quotes/candles";
import { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import type { finishMarketWatch } from "@db/services/market-watches";
import type { MarketWatchRule } from "@shared/market-data/watch";
import { marketDate } from "@shared/market-data/toss";
import { candleBar, candleSource } from "@shared/telegram-chart/contract";
import {
  computeChartStudies,
  lastBarClosed,
} from "@shared/telegram-chart/study-calculation";
import { getTechnicalIndicatorWarmupCount } from "@shared/telegram-chart/technical-indicators";
import { isRegularMarketTime, watchSecurityName } from "./evaluate";
import { alertTime } from "@agent/lib/notifications/style";

type Watch = Parameters<typeof finishMarketWatch>[0];
type Result = Omit<Parameters<typeof finishMarketWatch>[1], "nextAt">;
type CandleRule = Extract<MarketWatchRule, { kind: "technical" | "python" }>;
type TechnicalRule = Extract<CandleRule, { kind: "technical" }>;
type Comparison = TechnicalRule["anyOf"][number]["allOf"][number];
type Interval = CandleRule["evaluation"];
type Candle = z.output<typeof candleBar>;
type ClosedCandle = Candle & { readyAt: number };
type CandleInputs = Partial<Record<Interval, ClosedCandle[]>>;
const minute = 60_000;

export function candleWatchRequirements(rule: CandleRule) {
  if (rule.kind === "python") {
    return {
      "1m": rule.lookback["1m"] ? rule.lookback["1m"] + 2 : 0,
      "1d": rule.lookback["1d"] ? rule.lookback["1d"] + 2 : 0,
    };
  }
  // Extra observations cover the previous value, in-progress bar, and late poll.
  const requested = { "1m": 0, "1d": 0 };
  requested[rule.evaluation] = 12;
  for (const { allOf } of rule.anyOf) {
    for (const { left, right } of allOf) {
      for (const operand of [left, right]) {
        if (operand.kind === "number") continue;
        const warmup =
          operand.kind === "indicator"
            ? getTechnicalIndicatorWarmupCount(operand.request)
            : 0;
        requested[operand.interval] = Math.max(
          requested[operand.interval],
          warmup + 12
        );
      }
    }
  }
  return requested;
}

export async function loadWatchCandles(
  rule: Pick<CandleRule, "symbol" | "market">,
  interval: Interval,
  count: number,
  now: Date,
  signal: AbortSignal
) {
  const visible = Math.min(count, 1_000);
  const { result, preceding } = await readMarketCandleWindow(
    {
      query: rule.symbol,
      interval,
      period: { kind: "latest", count: visible },
    },
    signal,
    count - visible
  );
  if (
    result.status !== "available" ||
    !result.complete ||
    result.symbol !== rule.symbol ||
    result.unit !== (rule.market === "KR" ? "KRW" : "USD")
  )
    throw new Error("Candle data unavailable for the requested market.");
  const observedAt = now.getTime();
  return [...preceding, ...result.candles].flatMap((raw) => {
    const bar = candleBar.safeParse(raw).data;
    if (
      !bar ||
      lastBarClosed(bar.at, {
        interval,
        timeZone: result.timeZone,
        observedAt,
      }) !== true
    )
      return [];
    if (
      interval === "1m" &&
      !isRegularMarketTime(rule.market, new Date(bar.at))
    )
      return [];
    const readyAt =
      interval === "1m"
        ? Date.parse(bar.at) + minute
        : Date.parse(
            endOfMarketDay(
              marketDate(rule.market, new Date(bar.at)),
              result.timeZone
            )
          ) + 1;
    return readyAt <= observedAt ? [{ ...bar, readyAt }] : [];
  });
}

export async function readWatchInputs(
  rule: CandleRule,
  load: (interval: Interval, count: number) => Promise<ClosedCandle[]>
): Promise<CandleInputs> {
  const needs = candleWatchRequirements(rule);
  const [minutes, days] = await Promise.all([
    needs["1m"] ? load("1m", needs["1m"]) : [],
    needs["1d"] ? load("1d", needs["1d"]) : [],
  ]);
  return { "1m": minutes, "1d": days };
}

const evidenceReading = z.strictObject({
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\r\n\p{Cc}]+$/u),
  value: z.number(),
});
const calculation = z.strictObject({
  matched: z.boolean(),
  evidence: z.array(evidenceReading).max(6),
});
type Calculation = z.output<typeof calculation>;

function snapshot(inputs: CandleInputs, cutoff: number) {
  return {
    "1m": (inputs["1m"] ?? []).filter((bar) => bar.readyAt <= cutoff),
    "1d": (inputs["1d"] ?? []).filter((bar) => bar.readyAt <= cutoff),
  };
}

function comparisonValue(
  op: Comparison["op"],
  left: number,
  right: number,
  previous: [number, number] | null
) {
  switch (op) {
    case "gt":
      return left > right;
    case "gte":
      return left >= right;
    case "lt":
      return left < right;
    case "lte":
      return left <= right;
    case "eq":
      return left === right;
    case "crosses_above":
      return previous && previous[0] <= previous[1] && left > right;
    case "crosses_below":
      return previous && previous[0] >= previous[1] && left < right;
    default:
      throw new Error("Unsupported comparison.");
  }
}

function technicalResult(
  rule: TechnicalRule,
  inputs: CandleInputs,
  bar: ClosedCandle,
  previous: ClosedCandle | undefined,
  validate: boolean,
  language: Watch["language"] = "en"
) {
  const current = snapshot(inputs, bar.readyAt);
  const prior = previous && snapshot(inputs, previous.readyAt);
  const cache = new Map<string, ReturnType<typeof computeChartStudies>>();
  function read(operand: Comparison["left"], frames: typeof current) {
    if (operand.kind === "number") return { label: "", value: operand.value };
    const history = frames[operand.interval];
    const last = history.at(-1);
    if (!last) return null;
    const frame =
      language === "ko"
        ? operand.interval === "1m"
          ? "1분봉"
          : "일봉"
        : operand.interval;
    if (operand.kind === "candle")
      return {
        label: `${frame} ${language === "ko" ? { open: "시가", high: "고가", low: "저가", close: "종가", volume: "거래량" }[operand.field] : operand.field}`,
        value: last[operand.field],
      };
    const studyKey = JSON.stringify([
      operand.interval,
      last.at,
      operand.request,
    ]);
    const computed =
      cache.get(studyKey) ??
      computeChartStudies(history, last.at, [operand.request]);
    cache.set(studyKey, computed);
    const study = computed.studies[0];
    const series = operand.series
      ? study?.series.find(({ key }) => key === operand.series)
      : study?.series.length === 1
        ? study.series[0]
        : undefined;
    const value = series?.points.find(([index]) => index === 0)?.[1];
    return value === undefined
      ? null
      : {
          label: `${frame} ${study?.label ?? operand.request.type}${operand.series ? ` (${operand.series})` : ""}`,
          value,
        };
  }
  const groups = rule.anyOf.map(({ allOf }) =>
    allOf.map(({ left, op, right }) => {
      const a = read(left, current),
        b = read(right, current);
      if (!a || !b) return { matched: null, values: [] };
      const crossing = op === "crosses_above" || op === "crosses_below";
      const priorA = crossing && prior && read(left, prior),
        priorB = crossing && prior && read(right, prior);
      const matched = comparisonValue(
        op,
        a.value,
        b.value,
        priorA && priorB ? [priorA.value, priorB.value] : null
      );
      return { matched, values: [a, b].filter(({ label }) => label) };
    })
  );
  if (
    validate &&
    groups.some((group) => group.some(({ matched }) => matched === null))
  )
    return null;
  const passing = groups.find((group) =>
    group.every(({ matched }) => matched === true)
  );
  if (passing)
    return {
      matched: true,
      evidence: passing.flatMap(({ values }) => values).slice(0, 6),
    };
  if (groups.some((group) => group.every(({ matched }) => matched !== false)))
    return null;
  return { matched: false, evidence: [] };
}

async function pythonResult(
  rule: Extract<CandleRule, { kind: "python" }>,
  inputs: CandleInputs,
  bar: ClosedCandle,
  signal?: AbortSignal
) {
  const frames = snapshot(inputs, bar.readyAt);
  const bars = Object.fromEntries(
    Object.entries(rule.lookback).map(([interval, count]) => {
      const frame = interval === "1m" ? frames["1m"] : frames["1d"];
      if (frame.length < count)
        throw new Error(
          `Need ${String(count)} closed ${interval} bars for the Python watch.`
        );
      return [
        interval,
        frame.slice(-count).map(({ readyAt: _readyAt, ...item }) => item),
      ];
    })
  );
  const limit = AbortSignal.timeout(30_000);
  const result = await runPythonAnalysis({
    code: rule.script,
    signal: signal ? AbortSignal.any([signal, limit]) : limit,
    files: [
      {
        path: "candles.json",
        content: JSON.stringify({
          symbol: rule.symbol,
          market: rule.market,
          evaluation: rule.evaluation,
          asOf: bar.at,
          bars,
        }),
      },
    ],
  });
  if (result.status !== "ok") throw new Error(result.message);
  return calculation.parse(result.result);
}

export async function validateCandleWatch(
  rule: CandleRule,
  now: Date,
  signal: AbortSignal
) {
  const inputs = await readWatchInputs(rule, (interval, count) =>
    loadWatchCandles(rule, interval, count, now, signal)
  );
  const primary = inputs[rule.evaluation];
  const bar = primary?.at(-1);
  if (!bar) throw new Error("No closed candles are available for this watch.");
  const probe =
    rule.kind === "technical"
      ? technicalResult(rule, inputs, bar, primary?.at(-2), true)
      : await pythonResult(rule, inputs, bar, signal);
  if (!probe)
    throw new Error(
      "Check the indicator series and its history requirements. All operands need to evaluate on closed candles."
    );
  return { candle: { at: bar.at, matched: probe.matched } };
}

function observedCandle(
  watch: Watch,
  rule: CandleRule,
  bar: ClosedCandle,
  outcome: Calculation,
  wasMatched: boolean
): Result {
  const state = { candle: { at: bar.at, matched: outcome.matched } };
  if (!outcome.matched || wasMatched || bar.readyAt <= watch.armedAt.getTime())
    return { status: "observed", state };
  const numbers = new Intl.NumberFormat(watch.language, {
    maximumFractionDigits: 8,
  });
  const title = `${watchSecurityName(rule.symbol)} · ${rule.label}`;
  const values = outcome.evidence
    .map(({ label, value }) => `${label} ${numbers.format(value)}`)
    .join(" · ");
  const key = `candle:${rule.evaluation}:${bar.at}`;
  return {
    status: "observed",
    state,
    alert: {
      key,
      text: `${title}\n\n${alertTime(bar.at, watch.timeZone, watch.language)}${values ? `\n${values}` : ""}`,
      evidence: {
        id: key,
        title,
        at: bar.at,
        source: candleSource.title,
        url: candleSource.url,
        excerpt: values,
      },
    },
  };
}

export async function checkCandleWatch(
  watch: Watch,
  rule: CandleRule,
  inputs: CandleInputs,
  now: Date
): Promise<Result> {
  const primary = inputs[rule.evaluation] ?? [];
  const latest = primary.at(-1);
  if (
    !latest ||
    (rule.evaluation === "1m" && now.getTime() - latest.readyAt > 10 * minute)
  )
    return { status: "unavailable" };
  const last = watch.state.candle;
  if (last && Date.parse(latest.at) <= Date.parse(last.at))
    return { status: "observed" };
  if (rule.kind === "python") {
    const outcome = await pythonResult(rule, inputs, latest);
    return observedCandle(watch, rule, latest, outcome, last?.matched ?? false);
  }
  const start = last
    ? primary.findIndex((bar) => Date.parse(bar.at) > Date.parse(last.at))
    : primary.length - 1;
  let result: Result = { status: "observed" };
  let wasMatched = last?.matched ?? false;
  for (const [index, bar] of primary
    .slice(Math.max(start, primary.length - 12))
    .entries()) {
    const prior = primary[Math.max(start, primary.length - 12) + index - 1];
    const outcome = technicalResult(
      rule,
      inputs,
      bar,
      prior,
      false,
      watch.language
    );
    if (!outcome) return { ...result, status: "unavailable" };
    result = observedCandle(watch, rule, bar, outcome, wasMatched);
    if (result.alert) return result;
    wasMatched = outcome.matched;
  }
  return result;
}
