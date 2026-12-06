import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { readIssuedChart } from "@agent/lib/market-quotes/chart-access";
import {
  chartBarTime,
  chartBarLookup,
} from "@agent/lib/market-quotes/chart-time";
import { hasIssuedChart } from "@agent/lib/market-quotes/chart-delivery";
import { optionalChartIdSchema } from "@shared/chat/message-delivery";
import { studyAnnotationReading } from "@shared/telegram-chart/annotations";
import type { PriceChartSnapshot } from "@shared/telegram-chart/contract";
import { lastBarClosed } from "@shared/telegram-chart/studies";

const selector = z.strictObject({
  study: z
    .int()
    .min(0)
    .max(7)
    .describe("Zero-based slot of a study in this chart."),
  series: z
    .string()
    .min(1)
    .max(32)
    .describe("Exact component key, e.g. rsi, macd, signal or histogram."),
});
const inputSchema = z
  .strictObject({
    chartId: optionalChartIdSchema.unwrap(),
    columns: z
      .array(selector)
      .max(4)
      .optional()
      .describe(
        "Defaults to the first four stored components. Use [] for OHLCV alone."
      ),
    at: z.array(chartBarTime).min(1).max(24).optional(),
    through: chartBarTime
      .optional()
      .describe("Last visible candle to use as the observation cutoff."),
    pivot: z.enum(["low", "high"]).optional(),
    pivotField: z.enum(["open", "high", "low", "close", "volume"]).optional(),
    pivotSeries: selector.optional(),
    pivotBars: z.int().min(1).max(10).optional(),
    limit: z
      .int()
      .min(1)
      .max(24)
      .default(12)
      .describe(
        "Return up to this many latest matching rows. Exact at requests return all requested matches."
      ),
  })
  .refine((input) => {
    if (input.pivot)
      return !input.at && !(input.pivotField && input.pivotSeries);
    return (
      !input.pivotField && !input.pivotSeries && input.pivotBars === undefined
    );
  }, "Choose recent rows, exact dates, or pivots on one price/volume field or one indicator component.");

type Request = z.output<typeof inputSchema>;
type Column = z.output<typeof selector>;
type Reading = ReturnType<typeof studyAnnotationReading>;

/** A strict turn requires both flanks, uninterrupted data and all their source candles to have closed by the requested cutoff. */
function pivotConfirmation(
  values: Reading[],
  bar: number,
  flank: number,
  direction: "low" | "high",
  lastClosed: number
) {
  const center = values[bar];
  const first = bar - flank;
  const last = bar + flank;
  if (!center || first < 0 || last > lastClosed) return undefined;
  let confirmation = last;
  for (let i = first; i <= last; i++) {
    const neighbor = values[i];
    if (!neighbor || neighbor.knownAtBar > lastClosed) return undefined;
    if (
      i !== bar &&
      (direction === "low"
        ? neighbor.value <= center.value
        : neighbor.value >= center.value)
    )
      return undefined;
    confirmation = Math.max(confirmation, neighbor.knownAtBar);
  }
  return confirmation;
}

function inspect(snapshot: PriceChartSnapshot, input: Request) {
  const first = snapshot.candles.findIndex(
    ({ at }) => at === snapshot.visibleFrom
  );
  const candles = snapshot.candles.slice(first);
  const day = new Intl.DateTimeFormat("sv-SE", {
    dateStyle: "short",
    timeZone: snapshot.timeZone,
  });
  const locate = chartBarLookup(candles, snapshot.interval, snapshot.timeZone);
  const catalog = snapshot.studies.map((study, index) => ({
    study: index,
    type: study.type,
    parameters: study.parameters,
    pane: study.pane,
    series: study.series.map(({ key, label }) => ({ key, label })),
  }));
  const context = {
    chartId: input.chartId,
    symbol: snapshot.symbol,
    interval: snapshot.interval,
    timeZone: snapshot.timeZone,
    observedAt: snapshot.observedAt ?? null,
    catalog,
  };
  const end = input.through ? locate(input.through) : candles.length - 1;
  if (end === undefined)
    return {
      ...context,
      status: "cutoff_not_found",
      through: input.through,
    } as const;
  const last = candles[end];
  if (!last) throw new Error("Missing visible chart candle");
  const closed =
    end < candles.length - 1 ||
    lastBarClosed(
      last.at,
      snapshot.observedAt
        ? {
            interval: snapshot.interval,
            timeZone: snapshot.timeZone,
            observedAt: Date.parse(snapshot.observedAt),
          }
        : undefined
    ) === true;
  const closedEnd = end - Number(!closed);
  const columns = input.columns
    ? [...input.columns]
    : catalog
        .flatMap(({ study, series }) =>
          series.map(({ key }) => ({ study, series: key }))
        )
        .slice(0, 4);
  if (
    input.pivotSeries &&
    !columns.some(
      (col) =>
        col.study === input.pivotSeries?.study &&
        col.series === input.pivotSeries.series
    )
  )
    columns.push(input.pivotSeries);
  for (const column of columns) {
    if (
      !snapshot.studies[column.study]?.series.some(
        ({ key }) => key === column.series
      )
    )
      return { ...context, status: "unknown_series", column } as const;
  }
  const reading = (column: Column, bar: number) => {
    const study = snapshot.studies[column.study];
    const value =
      study && studyAnnotationReading(study, { bar, series: column.series });
    return value && value.knownAtBar <= end ? value : undefined;
  };
  const through = {
    bar: end,
    at: last.at,
    closeStatus: closed ? "closed" : "unverified",
  };
  const missingAt: string[] = [];
  const observations: { bar: number; confirmedOnBar?: number }[] = [];
  if (input.at) {
    const selected = new Set<number>();
    for (const at of input.at) {
      const bar = locate(at);
      if (bar === undefined || bar > end) missingAt.push(at);
      else selected.add(bar);
    }
    for (const bar of [...selected].toSorted((a, b) => a - b))
      observations.push({ bar });
  } else if (input.pivot) {
    const { pivotSeries } = input;
    const field = input.pivotField ?? input.pivot;
    const values = candles
      .slice(0, closedEnd + 1)
      .map((candle, bar) =>
        pivotSeries
          ? reading(pivotSeries, bar)
          : { value: candle[field], knownAtBar: bar }
      );
    const flank = input.pivotBars ?? 2;
    for (let bar = flank; bar <= closedEnd - flank; bar++) {
      const confirmedOnBar = pivotConfirmation(
        values,
        bar,
        flank,
        input.pivot,
        closedEnd
      );
      if (confirmedOnBar !== undefined)
        observations.push({ bar, confirmedOnBar });
    }
  } else {
    for (let bar = 0; bar <= end; bar++) observations.push({ bar });
  }
  const rows = (input.at ? observations : observations.slice(-input.limit)).map(
    ({ bar, confirmedOnBar }) => {
      const candle = candles[bar];
      if (!candle) throw new Error("Missing selected chart candle");
      return {
        bar,
        at: candle.at,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume,
        tradingDate: day.format(Date.parse(candle.at)),
        closeStatus: bar <= closedEnd ? "closed" : "unverified",
        pivotConfirmedOn:
          confirmedOnBar === undefined
            ? null
            : {
                bar: confirmedOnBar,
                at: candles[confirmedOnBar]?.at,
              },
        readings: columns.map((column) => {
          const found = reading(column, bar);
          if (!found)
            return { study: column.study, series: column.series, value: null };
          return {
            study: column.study,
            series: column.series,
            value: found.value,
            knownOnBar: found.knownAtBar,
            knownOnAt: candles[found.knownAtBar]?.at,
            closeStatus:
              found.knownAtBar <= closedEnd ? "closed" : "unverified",
          };
        }),
      };
    }
  );
  return {
    ...context,
    status: "available",
    through,
    columns,
    ...(input.pivot && {
      pivot: {
        kind: input.pivot,
        source: input.pivotSeries ?? input.pivotField ?? input.pivot,
        flankBars: input.pivotBars ?? 2,
      },
    }),
    matched: observations.length,
    truncated: rows.length < observations.length,
    missingAt,
    rows,
  } as const;
}

const inspectChartSeries = defineTool({
  description:
    "Read exact visible OHLCV and stored indicator component values from an immutable chart created in this request. Returns a catalog of study slots and component keys. Use columns to read multiple studies at the same candles. For at and through, use exchange-local YYYY-MM-DD for daily bars or exact ISO timestamp with offset. Use pivot low/high on a price field (default low/high) or pivotSeries to discover strict local turns with closed flanks (default two). Use through to inspect only what was observable by that bar. Missing values are null. knownOnAt and pivotConfirmedOn.at identify the source/confirmation candle, not a wall-clock confirmation timestamp. Use the returned chartId and anchor dates for further annotations.",
  inputSchema,
  async execute(input, context) {
    const snapshot = await readIssuedChart(input.chartId, context);
    return snapshot
      ? inspect(snapshot, input)
      : ({ status: "chart_unavailable", chartId: input.chartId } as const);
  },
});

export default defineDynamic((context) =>
  hasIssuedChart(context) ? { inspect_chart_series: inspectChartSeries } : null
);
