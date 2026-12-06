import { z } from "zod";
import {
  annotationField,
  annotationLabel,
  type AnnotationAnchor,
  chartAnnotationGroup,
  maxAnnotationGroups,
  studyAnnotationReading,
  type StudyAnnotationAnchor,
  type ChartAnnotationGroup,
} from "@shared/telegram-chart/annotations";
import type {
  ChartSubmission,
  PriceChartSnapshot,
} from "@shared/telegram-chart/contract";

import { chartBarTime, chartBarLookup } from "./chart-time";

export const chartMarkRequest = z.strictObject({
  kind: z.enum(["point", "path", "level", "band"]),
  label: annotationLabel.describe(
    "Short public market observation in the user's language."
  ),
  study: z
    .int()
    .nonnegative()
    .optional()
    .describe(
      "Zero-based saved study slot, as returned in the chart evidence. Omit for a price mark."
    ),
  // Validate this nested bound at execution; expanding both array bounds in
  // the tool schema exceeds the constrained model's serving limits.
  anchors: z
    .array(
      z.strictObject({
        at: z
          .union([
            chartBarTime,
            z.enum(["window_high", "window_low", "peak_volume"]),
          ])
          .describe(
            "An exact bar time, or the first bar with the highest high, lowest low, or largest volume in the visible window through evaluatedAt (latest by default)."
          ),
        field: annotationField.optional(),
        series: z.string().min(1).max(32).optional(),
      })
    )
    .refine(
      (anchors) => anchors.length >= 1 && anchors.length <= 12,
      "Use 1 to 12 anchors."
    ),
  from: chartBarTime.optional(),
  through: chartBarTime.optional(),
});

type Request = z.output<typeof chartMarkRequest>;
type Prices = Pick<ChartSubmission, "candles" | "interval" | "timeZone">;
type Study = PriceChartSnapshot["studies"][number];
interface Reading {
  anchor: AnnotationAnchor | StudyAnnotationAnchor;
  value: number;
  knownAtBar: number;
}
function candleAt(candles: Prices["candles"], index: number) {
  const candle = candles[index];
  if (!candle) throw new Error("Missing resolved chart candle");
  return candle;
}

function resolveMark(
  { kind, label, from, through }: Request,
  readings: Reading[],
  lastBar: number,
  barAt: (at: string) => number | undefined
) {
  const anchors = readings.map((reading) => reading.anchor);
  const [first, second] = anchors;
  if (!first) return { reason: "missing_anchor" };
  if (kind === "point" || kind === "path") {
    if (from || through) return { reason: "unexpected_span" };
    if (kind === "point")
      return anchors.length === 1
        ? { kind, label, anchor: first }
        : { reason: "point_needs_one_anchor" };
    if (
      !second ||
      anchors.some(
        (anchor, i) => i > 0 && anchor.bar <= (anchors[i - 1]?.bar ?? -1)
      )
    )
      return { reason: "path_needs_chronological_anchors" };
    return { kind, label, anchors };
  }
  const knownAt = Math.max(...readings.map((reading) => reading.knownAtBar));
  const fromBar = from ? barAt(from) : knownAt;
  const toBar = through ? barAt(through) : lastBar;
  if (fromBar === undefined || toBar === undefined)
    return { reason: "span_outside_visible_bars" };
  if (fromBar < knownAt || fromBar > toBar)
    return { reason: "invalid_level_span" };
  if (kind === "level")
    return anchors.length === 1
      ? { kind, label, price: first, fromBar, toBar }
      : { reason: "level_needs_one_anchor" };
  if (anchors.length !== 2 || !second)
    return { reason: "band_needs_two_anchors" };
  if ((readings[0]?.value ?? Infinity) >= (readings[1]?.value ?? -Infinity))
    return { reason: "band_needs_lower_then_upper_price" };
  return { kind, label, lower: first, upper: second, fromBar, toBar };
}

function readAnchor(
  request: Request["anchors"][number],
  bar: number,
  candle: Prices["candles"][number],
  study?: Study
) {
  const { field, series } = request;
  if (!study) {
    if (!field || series !== undefined)
      return { reason: "use_ohlc_field_for_price_mark" } as const;
    return {
      anchor: { bar, field },
      value: Number(candle[field]),
      knownAtBar: bar,
    };
  }
  if (!series || field !== undefined)
    return { reason: "use_series_key_for_study_mark" } as const;
  const anchor = { bar, series };
  const observation = studyAnnotationReading(study, anchor);
  if (!observation) return { reason: "no_plotted_value_at_bar" } as const;
  return { anchor, ...observation };
}

export function chartMarks(
  prices: Prices,
  requests: Request[],
  lastBarClosed: boolean | null,
  studies: Study[] = [],
  existingGroups: ChartAnnotationGroup[] = [],
  evaluatedAt?: string
) {
  const annotations: ChartAnnotationGroup[] = [];
  const ids = new Set(existingGroups.map((group) => group.id));
  const barAt = chartBarLookup(
    prices.candles,
    prices.interval,
    prices.timeZone
  );
  const last = prices.candles.length - 1;
  const evaluationBar =
    evaluatedAt === undefined ? undefined : barAt(evaluatedAt);
  const evidence = requests.map((request) => {
    const { kind, label, study: slot } = request;
    const selected = slot === undefined ? undefined : studies[slot];
    const target = { kind, label, ...(slot !== undefined && { study: slot }) };
    if (evaluatedAt !== undefined && evaluationBar === undefined)
      return {
        ...target,
        status: "unavailable",
        reason: "evaluation_outside_visible_bars",
      } as const;
    if (slot !== undefined && !selected)
      return {
        ...target,
        status: "unavailable",
        reason: "study_not_in_chart",
      } as const;
    const readings: Reading[] = [];
    for (const input of request.anchors) {
      const field =
        input.at === "window_high"
          ? "high"
          : input.at === "window_low"
            ? "low"
            : input.at === "peak_volume"
              ? "volume"
              : undefined;
      const end = evaluationBar ?? last;
      let bar = barAt(input.at);
      if (field && end >= 0) {
        let best = 0;
        for (let i = 1; i <= end; i++) {
          const value = Number(candleAt(prices.candles, i)[field]);
          const prior = Number(candleAt(prices.candles, best)[field]);
          if (field === "low" ? value < prior : value > prior) best = i;
        }
        bar = best;
      }
      if (bar === undefined)
        return {
          ...target,
          status: "unavailable",
          reason: "anchor_outside_visible_bars",
          at: input.at,
        } as const;
      const reading = readAnchor(
        input,
        bar,
        candleAt(prices.candles, bar),
        selected
      );
      if ("reason" in reading)
        return {
          ...target,
          status: "unavailable",
          reason: reading.reason,
          at: input.at,
        } as const;
      if (reading.knownAtBar > last)
        return {
          ...target,
          status: "unavailable",
          reason: "source_bar_unavailable",
          at: input.at,
        } as const;
      readings.push(
        field
          ? { ...reading, knownAtBar: Math.max(end, reading.knownAtBar) }
          : reading
      );
    }
    const mark = resolveMark(request, readings, last, barAt);
    if ("reason" in mark)
      return { ...target, status: "unavailable", reason: mark.reason } as const;
    if (ids.size >= maxAnnotationGroups)
      return {
        ...target,
        status: "unavailable",
        reason: "chart_annotation_limit",
      } as const;
    let serial = 1;
    while (ids.has(`note-${String(serial)}`)) serial++;
    const id = `note-${String(serial)}`;
    const valuesKnownAt = Math.max(
      ...readings.map((reading) => reading.knownAtBar)
    );
    const knownAtBar = evaluationBar ?? valuesKnownAt;
    if (knownAtBar < valuesKnownAt)
      return {
        ...target,
        status: "unavailable",
        reason: "evidence_not_yet_observable",
      } as const;
    const group = chartAnnotationGroup.parse({
      id,
      label,
      status: "observation",
      knownAtBar,
      marks: [mark],
      ...(slot !== undefined && { study: slot }),
    });
    ids.add(id);
    annotations.push(group);
    return {
      ...target,
      status: "annotated",
      id,
      evaluatedAt: candleAt(prices.candles, knownAtBar).at,
      points: readings.map(({ anchor, value, knownAtBar: sourceBar }) => {
        const point = {
          at: candleAt(prices.candles, anchor.bar).at,
          value,
          knownAt: candleAt(prices.candles, sourceBar).at,
        };
        return Object.assign(
          point,
          "field" in anchor
            ? { field: anchor.field }
            : { series: anchor.series }
        );
      }),
      ...((mark.kind === "level" || mark.kind === "band") && {
        from: candleAt(prices.candles, mark.fromBar).at,
        through: candleAt(prices.candles, mark.toBar).at,
      }),
      lastAnchorMayChange: knownAtBar === last && !lastBarClosed,
    } as const;
  });
  return { annotations, evidence };
}
