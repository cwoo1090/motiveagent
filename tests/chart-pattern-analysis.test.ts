import { describe, expect, it } from "vitest";
import {
  analyzeChartPattern,
  patternRequest,
} from "../shared/telegram-chart/pattern-analysis";

function candles(closes: number[]) {
  return closes.map((close, i) => ({
    at: new Date(Date.UTC(2025, 0, i + 1)).toISOString(),
    open: close,
    high: close + 0.4,
    low: close - 0.4,
    close,
    volume: 1000,
  }));
}
const w = candles([
  112, 110, 107, 100, 104, 108, 110, 106, 104, 101, 105, 108, 112, 114,
]);
const pullback = candles([
  102, 105, 110, 106, 100, 103, 108, 115, 112, 109, 107, 109, 113, 116, 117,
]);
const retest = candles([98, 99, 104, 101, 103, 106, 105]);

describe("historical pattern replay", () => {
  it("separates the second low, the day it is knowable and the later neckline close", () => {
    const request = { type: "double_bottom" } as const;
    expect(
      analyzeChartPattern(w.slice(0, 11), request, true).evidence.status
    ).toBe("no_match");
    const candidate = analyzeChartPattern(w.slice(0, 12), request, true);
    expect(candidate.evidence).toMatchObject({
      status: "candidate",
      candidateKnownOnBar: { bar: 11 },
      level: { bar: 6, value: 110.4 },
    });
    expect(candidate.annotation?.knownAtBar).toBe(11);
    const latest = analyzeChartPattern(w, request, true);
    expect(latest.evidence).toMatchObject({
      status: "confirmed",
      candidateKnownOnBar: { bar: 11 },
      confirmedOnBar: { bar: 12 },
      points: [
        { bar: 0, role: "prior_high" },
        { bar: 3, role: "first_low" },
        { bar: 6, role: "neckline" },
        { bar: 9, role: "second_low" },
        { bar: 12, role: "confirmation_close" },
      ],
    });
    expect(
      analyzeChartPattern(w, { ...request, tolerancePercent: 0 }, true)
        .annotation
    ).toBeUndefined();
    expect(
      analyzeChartPattern(w.slice(0, 13), request, false).evidence
    ).toMatchObject({
      status: "candidate",
      excludedLastBar: true,
      asOf: w[11]?.at,
    });
  });

  it("does not backdate a breakout that happened inside the pivot's right flank", () => {
    const bars = candles([
      112, 110, 107, 100, 104, 108, 110, 106, 104, 101, 112, 113,
    ]);
    const result = analyzeChartPattern(bars, { type: "double_bottom" }, true);
    expect(result.evidence).toMatchObject({
      status: "confirmed",
      candidateKnownOnBar: { bar: 11 },
      confirmedOnBar: { bar: 11 },
    });
    expect(result.annotation?.knownAtBar).toBe(11);
    expect(result.annotation?.marks).toContainEqual({
      kind: "point",
      label: "목선 종가 돌파",
      anchor: { bar: 10, field: "close" },
    });
    expect(
      analyzeChartPattern(bars.slice(0, -1), { type: "double_bottom" }, true)
        .evidence.status
    ).toBe("no_match");
  });

  it("requires rising swing highs and lows before identifying a pullback", () => {
    const request = { type: "pullback" } as const;
    expect(
      analyzeChartPattern(pullback.slice(0, 13), request, true).evidence
    ).toMatchObject({ status: "candidate", level: { bar: 7 } });
    expect(analyzeChartPattern(pullback, request, true).evidence).toMatchObject(
      {
        status: "confirmed",
        candidateKnownOnBar: { bar: 12 },
        confirmedOnBar: { bar: 13 },
        points: [{ bar: 2 }, { bar: 4 }, { bar: 7 }, { bar: 10 }, { bar: 13 }],
      }
    );
    const lowerHigh = candles([
      102, 105, 120, 106, 100, 103, 108, 115, 112, 109, 107, 109, 113, 116, 117,
    ]);
    expect(analyzeChartPattern(lowerHigh, request, true).evidence.status).toBe(
      "no_match"
    );
    expect(
      analyzeChartPattern(pullback, { ...request, minDeclinePercent: 16 }, true)
        .evidence.status
    ).toBe("no_match");
  });

  it("retests a user level on a distinct bar and confirms only on a subsequent close", () => {
    const request = { type: "breakout_retest" } as const;
    expect(
      analyzeChartPattern(retest.slice(0, 3), request, true, 100).evidence
        .status
    ).toBe("no_match");
    expect(
      analyzeChartPattern(retest.slice(0, 4), request, true, 100).evidence
    ).toMatchObject({ status: "candidate", candidateKnownOnBar: { bar: 3 } });
    expect(
      analyzeChartPattern(retest.slice(0, 6), request, null, 100).evidence
        .status
    ).toBe("candidate");
    const result = analyzeChartPattern(retest, request, true, 100);
    expect(result.evidence).toMatchObject({
      status: "confirmed",
      level: { source: "user", value: 100 },
      confirmedOnBar: { bar: 5 },
      confirmationAbove: 104,
      points: [{ bar: 2 }, { bar: 3 }, { bar: 5 }],
    });
    expect(result.annotation?.marks).toContainEqual({
      kind: "level",
      label: "재시험 기준",
      price: { field: "referencePrice" },
      fromBar: 2,
      toBar: 6,
    });
    const broken = candles([98, 99, 104, 101, 98, 106]);
    expect(
      analyzeChartPattern(broken, request, true, 100).evidence.status
    ).toBe("no_match");
    expect(
      analyzeChartPattern(
        retest,
        { ...request, tolerancePercent: 0 },
        true,
        100
      ).evidence.status
    ).toBe("no_match");
  });

  it("derives a resistance only from a complete window before the breakout", () => {
    const bars = candles([...Array<number>(19).fill(99), 100, 104, 101, 106]);
    const request = { type: "breakout_retest" } as const;
    expect(analyzeChartPattern(bars, request, true).evidence).toMatchObject({
      status: "confirmed",
      level: { source: "candle", bar: 19, field: "high", value: 100.4 },
      candidateKnownOnBar: { bar: 21 },
      confirmedOnBar: { bar: 22 },
    });
    expect(analyzeChartPattern(retest, request, true).evidence).toMatchObject({
      status: "no_match",
      reason: "insufficient_closed_bars",
    });
  });

  it("keeps original visible indices and quoted OHLC in a trailing lookback window", () => {
    const prefix = candles(Array<number>(160).fill(120));
    const prices = [...prefix, ...w].map((b, i) => ({
      low: b.low,
      high: b.high,
      at: new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
      close: String(b.close),
    }));
    const result = analyzeChartPattern(
      prices,
      { type: "double_bottom", lookbackBars: 14 },
      true
    );
    expect(result.evidence).toMatchObject({
      examinedBars: 14,
      from: prices[160]?.at,
      candidateKnownOnBar: { bar: 171 },
      confirmedOnBar: { bar: 172 },
    });
    expect(result.annotation?.marks[0]).toMatchObject({
      kind: "path",
      anchors: [
        { bar: 160 },
        { bar: 163 },
        { bar: 166 },
        { bar: 169 },
        { bar: 172 },
      ],
    });
  });

  it("excludes a historical setup invalidated by later closing evidence", () => {
    const bars = candles([...w.map((b) => b.close), 96]);
    expect(
      analyzeChartPattern(bars, { type: "double_bottom" }, true).annotation
    ).toBeUndefined();
    expect(
      analyzeChartPattern(bars, { type: "double_bottom" }, false).evidence
        .status
    ).toBe("confirmed");
  });

  it("validates the requested criteria and returns no marks for an unclosed-only range", () => {
    expect(
      patternRequest.safeParse({ type: "double_bottom", tolerancePercent: -1 })
        .success
    ).toBe(false);
    expect(
      patternRequest.safeParse({ type: "pullback", tolerancePercent: 3 })
        .success
    ).toBe(false);
    const empty = analyzeChartPattern(
      w.slice(0, 1),
      { type: "pullback" },
      null
    );
    expect(empty).toMatchObject({
      evidence: {
        status: "no_match",
        examinedBars: 0,
        asOf: null,
        reason: "insufficient_closed_bars",
      },
    });
    expect(empty.annotation).toBeUndefined();
  });
});
