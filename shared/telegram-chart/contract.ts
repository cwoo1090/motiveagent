import { z } from "zod";
import { isoDateInput } from "../market-data/iso-date.ts";
import { annotationsMatchChart, chartAnnotations } from "./annotations.ts";
import { indicatorRequest, indicatorType } from "./indicator-requests.ts";
import { investorFlowLayer } from "./investor-flow.ts";

export const sectorPerformancePeriod = z.enum([
  "1d",
  "1w",
  "1mo",
  "3mo",
  "6mo",
  "1y",
]);

export function sectorPerformanceSourceUrl(
  sectorId: string,
  market: "KR" | "US"
) {
  return `https://openapi.tossinvest.com/api/v1/sectors/${sectorId}?marketCountry=${market}`;
}

export const candlePeriod = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("latest"),
    count: z.int().min(1).max(1000),
  }),
  z.strictObject({ kind: z.literal("today") }),
  z.strictObject({
    kind: z.literal("dates"),
    from: isoDateInput,
    through: isoDateInput,
  }),
]);

export function isCurrentChartWindow(
  period: z.output<typeof candlePeriod>,
  lastPriceDay: string,
  lookupDay: string
) {
  if (period.kind === "today") return lastPriceDay === lookupDay;
  if (period.kind === "dates" && period.through !== lookupDay) return false;
  // A range ending today can have its most recent close before a weekend or holiday.
  const ageInDays =
    (Date.parse(lookupDay) - Date.parse(lastPriceDay)) / 86_400_000;
  return ageInDays >= 0 && ageInDays <= 7;
}

export const candleSource = {
  title: "토스증권",
  url: "https://developers.tossinvest.com/docs/market-data",
} as const;

const instant = z.iso
  .datetime({ offset: true })
  .transform((at) => new Date(at).toISOString());
const decimal = z.union([
  z.number(),
  z
    .string()
    .max(48)
    .regex(/^\d+(?:\.\d+)?$/u)
    .transform(Number),
]);
const price = decimal.pipe(z.number().positive());
export const referencePrice = z.number().positive();
export const candleBar = z
  .object({
    at: instant,
    open: price,
    high: price,
    low: price,
    close: price,
    volume: decimal.pipe(z.number().nonnegative()),
  })
  .refine(
    ({ open, high, low, close }) =>
      low <= Math.min(open, close) && high >= Math.max(open, close)
  );

// Study points refer to visible candle indices. Both daily and minute plots
// consequently use the exact same exchange-date/time keys as the price series.
const barIndex = z.int().min(0).max(2399);
const shortLabel = z.string().min(1).max(100);
const study = z
  .object({
    type: indicatorType,
    label: shortLabel,
    parameters: z.record(z.string().min(1).max(32), z.number()),
    pane: z.enum(["price", "lower"]),
    series: z
      .array(
        z.object({
          key: z.string().min(1).max(32),
          label: shortLabel,
          kind: z.enum(["line", "histogram", "dots"]),
          points: z.array(z.tuple([barIndex, z.number()])).max(2400),
        })
      )
      .max(5),
    markers: z
      .array(
        z.object({
          bar: barIndex,
          confirmedBar: barIndex,
          kind: z.enum(["high", "low"]),
          value: z.number(),
        })
      )
      .max(2400)
      .optional(),
    bins: z
      .array(
        z
          .object({
            bottom: z.number(),
            top: z.number(),
            value: z.number().nonnegative(),
          })
          .refine(({ bottom, top }) => top >= bottom)
      )
      .max(50)
      .optional(),
    anchor: instant.optional(),
  })
  .refine(({ type, parameters }) => {
    const parsed = indicatorRequest.safeParse({ ...parameters, type });
    return (
      parsed.success &&
      Object.keys(parsed.data).length === Object.keys(parameters).length + 1
    );
  });

export type ChartStudy = z.output<typeof study>;

// The same projection is used on both sides of the file boundary. Extra tool
// and provider fields never become part of the public response.
export const chartSnapshot = z
  .object({
    version: z.literal(1),
    symbol: z.string().regex(/^[A-Z0-9.-]{1,40}$/iu),
    name: z.string().min(1).max(256),
    market: z.enum(["KR", "US"]),
    unit: z.enum(["KRW", "USD", "POINTS"]),
    interval: z.enum(["1m", "1d"]),
    timeZone: z.enum(["Asia/Seoul", "America/New_York"]),
    period: candlePeriod,
    from: z.iso.date().nullable(),
    through: z.iso.date().nullable(),
    complete: z.boolean(),
    visibleFrom: instant,
    // When the saved candles were observed, including a possibly forming last bar.
    observedAt: instant.optional(),
    referencePrice: referencePrice.optional(),
    // V1 snapshots saved before this option always displayed volume.
    showVolume: z.boolean().default(true),
    movingAverages: z
      .array(z.int().min(1).max(1000))
      .max(6)
      .transform((periods) => [...new Set(periods)].toSorted((a, b) => a - b)),
    studies: z.array(study).max(8).default([]),
    annotations: chartAnnotations.optional(),
    investorFlow: investorFlowLayer.optional(),
    sectorPerformance: z
      .object({
        sectorId: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/u),
        name: shortLabel,
        period: sectorPerformancePeriod,
        changePercent: z.number(),
        fetchedAt: instant,
        source: z.object({ title: z.literal("토스증권"), url: z.url() }),
      })
      .optional(),
    source: z.object({
      title: z.literal(candleSource.title),
      url: z.literal(candleSource.url),
    }),
    candles: z.array(candleBar).min(1).max(2400),
  })
  .refine(({ market, timeZone, unit }) =>
    market === "US"
      ? timeZone === "America/New_York" && unit === "USD"
      : timeZone === "Asia/Seoul" && unit !== "USD"
  )
  .refine(({ candles, visibleFrom }) =>
    candles.some((candle) => candle.at === visibleFrom)
  )
  .refine(
    ({ annotations, candles, visibleFrom, referencePrice: level, studies }) =>
      !annotations ||
      annotationsMatchChart(
        annotations,
        candles,
        candles.findIndex(({ at }) => at === visibleFrom),
        level,
        studies
      )
  )
  .refine(({ market, unit, sectorPerformance, period, candles, timeZone }) => {
    if (!sectorPerformance) return true;
    const last = candles.at(-1);
    if (!last || unit === "POINTS") return false;
    const day = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      dateStyle: "short",
    });
    return (
      sectorPerformance.source.url ===
        sectorPerformanceSourceUrl(sectorPerformance.sectorId, market) &&
      isCurrentChartWindow(
        period,
        day.format(new Date(last.at)),
        day.format(new Date(sectorPerformance.fetchedAt))
      )
    );
  })
  .refine(({ candles, visibleFrom, studies }) => {
    const visibleCount =
      candles.length - candles.findIndex(({ at }) => at === visibleFrom);
    return studies.every(
      ({ type, parameters, series, markers, bins, anchor }) =>
        new Set(series.map((line) => line.key)).size === series.length &&
        series.every(({ points }) =>
          points.every(
            ([bar], index) =>
              bar < visibleCount && bar > (points[index - 1]?.[0] ?? -1)
          )
        ) &&
        (!markers ||
          (type === "williams_fractal" &&
            markers.every(
              ({ bar, confirmedBar }) =>
                confirmedBar < visibleCount &&
                confirmedBar === bar + (parameters.period ?? 0)
            ))) &&
        (!bins || type === "volume_profile") &&
        (!anchor || (type === "anchored_vwap" && anchor === visibleFrom))
    );
  })
  .refine(
    ({
      candles,
      visibleFrom,
      market,
      unit,
      investorFlow,
      interval,
      timeZone,
    }) => {
      if (!investorFlow) return true;
      if (market !== "KR" || unit !== "KRW" || interval !== "1d") return false;
      const day = new Intl.DateTimeFormat("sv-SE", {
        timeZone,
        dateStyle: "short",
      });
      const visibleDates = new Set(
        candles
          .filter(({ at }) => at >= visibleFrom)
          .map(({ at }) => day.format(new Date(at)))
      );
      const { investors, rows } = investorFlow;
      return (
        rows.every(
          (row, index) =>
            visibleDates.has(row.date) &&
            row.date > (rows[index - 1]?.date ?? "")
        ) &&
        rows.some((row) =>
          investors.some((investor) => row[investor] !== null)
        ) &&
        (!investorFlow.complete ||
          (rows.length === visibleDates.size &&
            rows.every((row) =>
              investors.every((investor) => row[investor] !== null)
            )))
      );
    }
  )
  .refine(({ candles, interval, timeZone }) => {
    const day = new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      dateStyle: "short",
    });
    let previous = "";
    for (const { at } of candles) {
      // Lightweight Charts keys daily bars by local day and intraday bars by second.
      const key =
        interval === "1d" ? day.format(new Date(at)) : at.slice(0, 19);
      if (key <= previous) return false;
      previous = key;
    }
    return true;
  });

export type ChartSubmission = Omit<
  z.input<typeof chartSnapshot>,
  "version" | "market" | "timeZone"
> & { timeZone: string };

export type PriceChartSnapshot = z.output<typeof chartSnapshot>;

export function buildChartSnapshot({
  showVolume = false,
  ...input
}: ChartSubmission): PriceChartSnapshot {
  return chartSnapshot.parse({
    ...input,
    showVolume,
    market: input.unit === "USD" ? "US" : "KR",
    version: 1,
  });
}
