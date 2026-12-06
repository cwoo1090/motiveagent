import { z } from "zod";
import { priceReplyOptions } from "./price-reply";
import { candlePeriod, candleSource } from "@shared/telegram-chart/contract";
import { lastBarClosed } from "@shared/telegram-chart/studies";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import {
  marketDate,
  marketTimeZones,
  readTossCandlePage,
  tossCandleClose,
} from "@shared/market-data/toss";

const maxPages = 6;
const pageSize = 200;

export const marketCandlesInput = z.strictObject({
  query: z.string().trim().min(1).max(100),
  interval: z.enum(["1m", "1d"]),
  period: candlePeriod,
});

import {
  tossCandle as candle,
  tossCandlePage as candlePage,
} from "@shared/market-data/candles";

// Completed get_market_candles calls retain their full output in the turn view,
// even when the model saw only a sample. Validate the stored result on reuse.
export const marketCandleLookupInput = marketCandlesInput.extend({
  ...priceReplyOptions.shape,
  includeRsi14: z
    .boolean()
    .optional()
    .describe(
      "Include chart-calculated Wilder RSI(14) for each bar when using run_python to study RSI."
    ),
});

const storedBar = z.object({
  at: tossCandleClose.shape.timestamp,
  open: candle.shape.openPrice,
  high: candle.shape.highPrice,
  low: candle.shape.lowPrice,
  close: candle.shape.closePrice,
  volume: candle.shape.volume,
  rsi_14: z.number().min(0).max(100).nullable().optional(),
});
export const availableMarketCandles = z.object({
  status: z.literal("available"),
  symbol: z.string(),
  name: z.string(),
  unit: z.enum(["KRW", "USD", "POINTS"]),
  interval: marketCandlesInput.shape.interval,
  timeZone: z.string(),
  from: z.iso.date().nullable(),
  through: z.iso.date().nullable(),
  complete: z.boolean(),
  count: z.int().positive(),
  firstAt: storedBar.shape.at,
  lastAt: storedBar.shape.at,
  observedAt: z.iso.datetime({ offset: true }).optional(),
  summary: z.object({
    firstOpen: storedBar.shape.open,
    high: storedBar.shape.high,
    low: storedBar.shape.low,
    lastClose: storedBar.shape.close,
    volume: z.number(),
    changePercent: z.string(),
  }),
  candles: z.array(storedBar).min(1),
  source: z.object({
    title: z.literal(candleSource.title),
    url: z.literal(candleSource.url),
  }),
});

export function candleEvidence(
  { candles, ...range }: z.output<typeof availableMarketCandles>,
  observedAt = range.observedAt ? Date.parse(range.observedAt) : undefined
) {
  const sampleLimited = candles.length > 20;
  const closed = lastBarClosed(
    range.lastAt,
    observedAt === undefined
      ? undefined
      : {
          interval: range.interval,
          timeZone: range.timeZone,
          observedAt,
        }
  );
  return {
    ...range,
    summary: {
      ...range.summary,
      changePercentBasis: "first candle open to last observed candle price",
    },
    latestCandleStatus: closed === true ? "closed" : "close_unverified",
    sampleLimited,
    candles: sampleLimited
      ? [...candles.slice(0, 2), ...candles.slice(-8)]
      : candles,
  };
}

export function endOfMarketDay(date: string, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "longOffset",
  }).formatToParts(new Date(`${date}T12:00:00Z`));
  const offset = parts
    .find((part) => part.type === "timeZoneName")
    ?.value.match(/[+-]\d{2}:\d{2}$/u)?.[0];
  return `${date}T23:59:59.999${offset ?? "Z"}`;
}

export async function readMarketCandles(
  input: z.infer<typeof marketCandlesInput>,
  abortSignal: AbortSignal,
  beforeTimestamp?: string
) {
  const window = await readMarketCandleWindow(
    input,
    abortSignal,
    0,
    beforeTimestamp
  );
  return window.result;
}

// Ask for useful lookback in the same provider pages as the visible window.
// Keep it separate from the period's summary, coverage and model evidence.
export async function readMarketCandleWindow(
  { query, interval, period }: z.infer<typeof marketCandlesInput>,
  abortSignal: AbortSignal,
  warmupCount: number,
  beforeTimestamp?: string
) {
  const instrument = resolveMarketInstrument(query);
  if (instrument.status !== "resolved")
    return { result: instrument, preceding: [] };
  const { market, symbol, name, unit } = instrument;
  const timeZone = marketTimeZones[market];
  const observedAt = new Date();
  const today = marketDate(market, observedAt);
  const count = period.kind === "latest" ? period.count : null;
  const from =
    period.kind === "dates"
      ? period.from
      : period.kind === "today"
        ? today
        : null;
  const through =
    period.kind === "dates"
      ? period.through
      : period.kind === "today"
        ? today
        : null;
  if (from && through && from > through)
    return { result: { status: "invalid_range" } as const, preceding: [] };

  const collected = new Map<number, z.infer<typeof candle>>();
  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(10_000)]);
  let before =
    beforeTimestamp ??
    (through && through < today
      ? endOfMarketDay(through, timeZone)
      : undefined);
  let complete = false;

  for (let page = 0; page < maxPages; page += 1) {
    const remaining = count === null ? pageSize : count - collected.size;
    try {
      // Each older page depends on the cursor from its predecessor.
      // oxlint-disable-next-line eslint/no-await-in-loop
      const { result }: z.output<typeof candlePage> = await readTossCandlePage(
        instrument,
        {
          interval,
          count: Math.min(
            pageSize,
            remaining + warmupCount + (page > 0 ? 1 : 0)
          ),
          before,
        },
        candlePage,
        signal
      );
      let passedStart = false;
      for (const bar of result.candles) {
        const date = new Date(bar.timestamp);
        if (from && through) {
          const day = marketDate(market, date);
          if (day < from) {
            passedStart = true;
            if (!warmupCount) continue;
          }
          if (day > through) continue;
        }
        if (unit !== "POINTS" && bar.currency !== unit) continue;
        if (!collected.has(date.getTime())) collected.set(date.getTime(), bar);
      }
      if (
        passedStart ||
        (count !== null && collected.size >= count) ||
        !result.nextBefore
      ) {
        complete = true;
        break;
      }
      if (before && Date.parse(result.nextBefore) >= Date.parse(before)) break;
      before = result.nextBefore;
    } catch {
      break;
    }
  }

  const bars = [...collected.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([, bar]) => ({
      at: bar.timestamp,
      open: bar.openPrice,
      high: bar.highPrice,
      low: bar.lowPrice,
      close: bar.closePrice,
      volume: bar.volume,
    }));
  let split = 0;
  if (count !== null) split = Math.max(0, bars.length - count);
  else if (from && warmupCount) {
    const firstVisible = bars.findIndex(
      ({ at }) => marketDate(market, new Date(at)) >= from
    );
    split = firstVisible === -1 ? bars.length : firstVisible;
  }
  const candles = bars.slice(split);
  const preceding = bars.slice(Math.max(0, split - warmupCount), split);
  const first = candles[0];
  const last = candles.at(-1);
  if (!first || !last) {
    return {
      result: {
        status: complete ? "no_data" : "unavailable",
        symbol,
        from,
        through,
        timeZone,
      } as const,
      preceding: [],
    };
  }

  const summary = candles.reduce(
    (range, bar) => ({
      high: Number(bar.high) > Number(range.high) ? bar.high : range.high,
      low: Number(bar.low) < Number(range.low) ? bar.low : range.low,
      volume: range.volume + Number(bar.volume),
    }),
    { high: first.high, low: first.low, volume: 0 }
  );
  const result = {
    status: "available",
    symbol,
    name,
    unit,
    interval,
    timeZone,
    from,
    through,
    complete,
    count: candles.length,
    firstAt: first.at,
    lastAt: last.at,
    observedAt: observedAt.toISOString(),
    summary: {
      ...summary,
      firstOpen: first.open,
      lastClose: last.close,
      changePercent: (
        (Number(last.close) / Number(first.open) - 1) *
        100
      ).toFixed(4),
    },
    candles,
    source: candleSource,
  } satisfies z.output<typeof availableMarketCandles>;
  return { result, preceding };
}

// Both charts and Python indicator datasets seed their calculations from the same
// preceding bars. The provider cursor can include the first visible candle.
export async function candlesWithWarmup(
  result: z.output<typeof availableMarketCandles>,
  period: z.output<typeof candlePeriod>,
  warmupCount: number,
  abortSignal: AbortSignal,
  preceding: z.output<typeof storedBar>[] = []
) {
  const missing = warmupCount - preceding.length;
  const known = [...preceding, ...result.candles];
  if (missing <= 0) return known;
  if (
    period.kind === "latest" &&
    result.complete &&
    result.count < period.count
  )
    return known;
  const before = preceding[0]?.at ?? result.firstAt;
  const earlier = await readMarketCandles(
    {
      query: result.symbol,
      interval: result.interval,
      period: { kind: "latest", count: missing + 1 },
    },
    abortSignal,
    before
  );
  if (earlier.status !== "available") return known;
  const start = Date.parse(before);
  const warmup = earlier.candles
    .filter(({ at }) => Date.parse(at) < start)
    .slice(-missing);
  return [...warmup, ...known];
}
