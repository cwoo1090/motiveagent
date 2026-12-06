import { z } from "zod";
import type { AnnotationPrice, ChartAnnotationGroup } from "./annotations.ts";
import type { ChartSubmission } from "./contract.ts";

const lookbackBars = z.int().min(10).max(400).default(120);
const pivotBars = z.int().min(1).max(10).default(2);
const percent = z.number().min(0).max(25);
export const patternRequest = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("double_bottom"),
    lookbackBars,
    pivotBars,
    tolerancePercent: percent.default(3),
  }),
  z.strictObject({
    type: z.literal("pullback"),
    lookbackBars,
    pivotBars,
    minDeclinePercent: percent.default(2),
  }),
  z.strictObject({
    type: z.literal("breakout_retest"),
    lookbackBars,
    tolerancePercent: percent.default(1),
  }),
]);

type Request = z.output<typeof patternRequest>;
interface Bar {
  bar: number;
  at: string;
  high: number;
  low: number;
  close: number;
}
const label = {
  prior_high: "이전 고점",
  first_low: "첫 저점",
  neckline: "목선",
  second_low: "두 번째 저점",
  base_low: "이전 저점",
  trend_high: "상승 고점",
  pullback_low: "조정 저점",
  resistance: "이전 저항",
  breakout_close: "돌파 종가",
  retest_low: "재접촉 저가",
  confirmation_close: "확인 조건을 넘은 종가",
};
const names = {
  double_bottom: "쌍바닥",
  pullback: "상승 추세 눌림목",
  breakout_retest: "돌파 후 리테스트",
};
const confirmations = {
  double_bottom: "목선 종가 돌파",
  pullback: "조정 전 고점 재돌파",
  breakout_retest: "돌파 봉 종가 경신",
};
const resistanceBars = 20;
const minimumSwingPercent = 3;

function point(
  bar: Bar,
  field: "high" | "low" | "close",
  role: keyof typeof label
) {
  return { role, bar: bar.bar, at: bar.at, field, value: bar[field] };
}
type Point = ReturnType<typeof point>;
interface Setup {
  points: Point[];
  candidateOn: Bar;
  level: { source: "user"; value: number } | ({ source: "candle" } & Point);
  levelLabel: string;
  confirmAbove: number;
  invalidBelow: number;
}

function highest(bars: Bar[]) {
  let peak: Bar | undefined;
  for (const bar of bars) if (!peak || bar.high >= peak.high) peak = bar;
  return peak;
}

// A strict pivot only becomes observable after its right flank closes. Flat
// plateaus do not identify a unique pivot under this rule.
function pivots(bars: Bar[], field: "low" | "high", flank: number) {
  return bars.filter((bar, i) => {
    if (i < flank || i + flank >= bars.length) return false;
    return bars
      .slice(i - flank, i + flank + 1)
      .every(
        (other) =>
          other === bar ||
          (field === "low" ? other.low > bar.low : other.high < bar.high)
      );
  });
}

function pivotSetups(
  bars: Bar[],
  request: Exclude<Request, { type: "breakout_retest" }>,
  start: number
) {
  const lows = pivots(bars, "low", request.pivotBars);
  const highs = pivots(bars, "high", request.pivotBars);
  const setups: Setup[] = [];
  for (const [i, low] of lows.entries()) {
    const priorLow = lows[i - 1];
    const candidateOn = bars[low.bar - start + request.pivotBars];
    if (!priorLow || !candidateOn) continue;
    if (request.type === "double_bottom") {
      // Compare two successive pivot lows separated by a meaningful rally.
      const before = bars.slice(
        Math.max(0, priorLow.bar - start - resistanceBars),
        priorLow.bar - start
      );
      const prior = highest(before);
      const neck = highest(
        bars.slice(priorLow.bar - start + 1, low.bar - start)
      );
      const deeperLow = Math.min(priorLow.low, low.low);
      const higherLow = Math.max(priorLow.low, low.low);
      if (
        !prior ||
        !neck ||
        ((prior.high - priorLow.low) / prior.high) * 100 <
          minimumSwingPercent ||
        ((neck.high - higherLow) / higherLow) * 100 < minimumSwingPercent ||
        ((higherLow - deeperLow) / deeperLow) * 100 > request.tolerancePercent
      )
        continue;
      const level = point(neck, "high", "neckline");
      setups.push({
        points: [
          point(prior, "high", "prior_high"),
          point(priorLow, "low", "first_low"),
          level,
          point(low, "low", "second_low"),
        ],
        candidateOn,
        level: { source: "candle", ...level },
        levelLabel: "목선",
        confirmAbove: neck.high,
        invalidBelow: deeperLow,
      });
    } else {
      const priorHigh = highs.findLast((bar) => bar.bar < priorLow.bar);
      const peak = highs.findLast(
        (bar) => bar.bar > priorLow.bar && bar.bar < low.bar
      );
      if (
        !priorHigh ||
        !peak ||
        peak.high <= priorHigh.high ||
        low.low <= priorLow.low ||
        ((peak.high - low.low) / peak.high) * 100 < request.minDeclinePercent
      )
        continue;
      const level = point(peak, "high", "trend_high");
      setups.push({
        points: [
          point(priorHigh, "high", "prior_high"),
          point(priorLow, "low", "base_low"),
          level,
          point(low, "low", "pullback_low"),
        ],
        candidateOn,
        level: { source: "candle", ...level },
        levelLabel: "조정 전 고점",
        confirmAbove: peak.high,
        invalidBelow: low.low,
      });
    }
  }
  return setups;
}

function retestSetups(
  bars: Bar[],
  tolerancePercent: number,
  reference?: number
) {
  const setups: Setup[] = [];
  for (const [i, breakout] of bars.entries()) {
    const previous = bars[i - 1];
    if (!previous || (reference === undefined && i < resistanceBars)) continue;
    const peak =
      reference === undefined
        ? highest(bars.slice(i - resistanceBars, i))
        : undefined;
    const price = reference ?? peak?.high;
    if (
      price === undefined ||
      previous.close > price ||
      breakout.close <= price
    )
      continue;
    const lower = price * (1 - tolerancePercent / 100);
    const upper = price * (1 + tolerancePercent / 100);
    for (const test of bars.slice(i + 1)) {
      if (test.close < lower) break;
      if (test.low < lower || test.low > upper || test.close < price) continue;
      const source = peak ? point(peak, "high", "resistance") : undefined;
      setups.push({
        points: [
          ...(source ? [source] : []),
          point(breakout, "close", "breakout_close"),
          point(test, "low", "retest_low"),
        ],
        candidateOn: test,
        level: source
          ? { source: "candle", ...source }
          : { source: "user", value: price },
        levelLabel: "재시험 기준",
        confirmAbove: breakout.close,
        invalidBelow: lower,
      });
      break;
    }
  }
  return setups;
}

function rulesFor(request: Request, reference?: number) {
  if (request.type === "double_bottom")
    return {
      ...request,
      priorDeclineLookbackBars: resistanceBars,
      minPriorDeclinePercent: minimumSwingPercent,
      minReboundPercent: minimumSwingPercent,
      condition:
        "연속한 두 피벗 저점의 차이를 낮은 저점 대비로 비교한다. 중간 고가를 종가로 넘으면 확인, 두 저점 아래에서 마감하면 제외.",
    };
  if (request.type === "pullback")
    return {
      ...request,
      condition:
        "직전 피벗보다 높은 고점과 높은 조정 저점이 필요하다. 조정 전 고점을 종가로 넘으면 확인, 조정 저점 아래에서 마감하면 제외.",
    };
  return {
    ...request,
    ...(reference === undefined
      ? { resistanceLookbackBars: resistanceBars }
      : { referencePrice: reference }),
    condition:
      "기준선 위로 종가 돌파한 뒤 다른 봉의 저가가 허용 범위에 들고 종가가 기준선 이상이면 후보다. 이후 종가가 돌파 봉 종가를 넘으면 확인, 허용 범위 하단 아래에서 마감하면 제외.",
  };
}

function barKey(bar: Bar) {
  return { bar: bar.bar, at: bar.at };
}

/**
 * Evaluate one explicit bullish rule on visible, chronologically sorted
 * candles. All bar identifiers are the same zero-based indices used by the
 * viewer. A bar timestamp identifies the candle; decisions use its close.
 */
export function analyzeChartPattern(
  candles: Pick<
    ChartSubmission["candles"][number],
    "at" | "high" | "low" | "close"
  >[],
  input: z.input<typeof patternRequest>,
  lastBarClosed: boolean | null,
  referencePrice?: number
) {
  const request = patternRequest.parse(input);
  const excludedLastBar = candles.length > 0 && lastBarClosed !== true;
  const end = candles.length - Number(excludedLastBar);
  const start = Math.max(0, end - request.lookbackBars);
  const bars = candles.slice(start, end).map((bar, i) => ({
    bar: start + i,
    at: bar.at,
    high: Number(bar.high),
    low: Number(bar.low),
    close: Number(bar.close),
  }));
  const last = bars.at(-1);
  const base = {
    type: request.type,
    asOf: last?.at ?? null,
    excludedLastBar,
    examinedBars: bars.length,
    from: bars[0]?.at ?? null,
    rules: rulesFor(request, referencePrice),
  };
  const setups =
    request.type === "breakout_retest"
      ? retestSetups(bars, request.tolerancePercent, referencePrice)
      : pivotSetups(bars, request, start);

  // Prefer the most recently observable formation, irrespective of whether
  // another older one already confirmed. Ties prefer the newer breakout.
  for (const setup of setups
    .toReversed()
    .toSorted((a, b) => b.candidateOn.bar - a.candidateOn.bar)) {
    const anchor = setup.points.at(-1);
    if (!anchor || !last) continue;
    const subsequent = bars.slice(anchor.bar - start + 1);
    if (subsequent.some((bar) => bar.close < setup.invalidBelow)) continue;
    const trigger = subsequent.find((bar) => bar.close > setup.confirmAbove);
    // A neckline close can occur while a pivot's right flank is still forming.
    const known =
      trigger && trigger.bar > setup.candidateOn.bar
        ? trigger
        : setup.candidateOn;
    const status = trigger ? "confirmed" : "candidate";
    const points = trigger
      ? [...setup.points, point(trigger, "close", "confirmation_close")]
      : setup.points;
    const lastPoint = points.at(-1) ?? anchor;
    const price: AnnotationPrice =
      setup.level.source === "user"
        ? { field: "referencePrice" }
        : { bar: setup.level.bar, field: setup.level.field };
    const annotation: ChartAnnotationGroup = {
      id: request.type,
      label: names[request.type],
      status,
      knownAtBar: known.bar,
      marks: [
        {
          kind: "path",
          label: names[request.type],
          anchors: points.map(({ bar, field }) => ({ bar, field })),
        },
        {
          kind: "level",
          label: setup.levelLabel,
          price,
          fromBar:
            setup.level.source === "candle"
              ? setup.level.bar
              : (setup.points[0]?.bar ?? anchor.bar),
          toBar: last.bar,
        },
        {
          kind: "point",
          label: trigger ? confirmations[request.type] : label[lastPoint.role],
          anchor: { bar: lastPoint.bar, field: lastPoint.field },
        },
      ],
    };
    const evidence = {
      ...base,
      status,
      candidateKnownOnBar: barKey(setup.candidateOn),
      points,
      level: setup.level,
      confirmationAbove: setup.confirmAbove,
      invalidBelow: setup.invalidBelow,
    } as const;
    return {
      evidence: trigger
        ? { ...evidence, confirmedOnBar: barKey(known) }
        : evidence,
      annotation,
    };
  }
  const minimum =
    request.type === "breakout_retest"
      ? referencePrice === undefined
        ? resistanceBars + 2
        : 3
      : request.pivotBars * 3 + (request.type === "double_bottom" ? 2 : 3);
  return {
    evidence: {
      ...base,
      status: "no_match",
      reason:
        bars.length < minimum
          ? "insufficient_closed_bars"
          : "no_qualifying_setup",
    } as const,
  };
}
