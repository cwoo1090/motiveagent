import type { UTCTimestamp } from "lightweight-charts";
import { expect, it, vi } from "vitest";
import type { ChartHistoryPage } from "@shared/telegram-chart/history";
import { computeChartStudies } from "@shared/telegram-chart/studies";
import {
  createChartHistory,
  projectStudyHistory,
} from "../web/telegram-chart-viewer/history.js";

type Options = Parameters<typeof createChartHistory>[0];

function isChartTime(value: number): value is UTCTimestamp {
  return Number.isSafeInteger(value);
}

function makeBar(day: number) {
  const ms = Date.UTC(2026, 0, day);
  const time = ms / 1_000;
  if (!isChartTime(time)) throw new Error("Invalid sample time");
  return {
    at: new Date(ms).toISOString(),
    ms,
    time,
    open: 10,
    high: 12,
    low: 9,
    close: 11,
    volume: 100,
  };
}

function page(
  days: number[],
  next: boolean,
  flowStatus: ChartHistoryPage["flowStatus"] = null
): ChartHistoryPage {
  return {
    candles: days.map(makeBar),
    nextBefore: next && days[0] !== undefined ? makeBar(days[0]).at : null,
    investorFlowRows: [],
    flowStatus,
  };
}

function setup(
  days: number[],
  withFlow: boolean,
  load: Options["load"],
  warmup = 0
) {
  const archive = days.map(makeBar);
  const initial = archive.slice(-2);
  const display = initial.slice();
  const updateFlow = vi.fn<Options["updateFlow"]>();
  const message = vi.fn<Options["message"]>();
  const setHistoryEnd = vi.fn<Options["setHistoryEnd"]>();
  const redraw = vi.fn<Options["redraw"]>();
  const history = createChartHistory({
    initial,
    archive,
    display,
    pageSize: 2,
    withFlow,
    warmup,
    load,
    toBar: (candle) => makeBar(new Date(candle.at).getUTCDate()),
    prepend: (_count, update) => {
      update();
    },
    redraw,
    updateFlow,
    message,
    setHistoryEnd,
  });
  return {
    history,
    display,
    initial,
    updateFlow,
    message,
    setHistoryEnd,
    redraw,
  };
}

const tick = () =>
  new Promise<void>((resolve) => {
    queueMicrotask(resolve);
  });

it("reveals saved prices synchronously, keeps the original array and reuses earlier prices after Home", async () => {
  const load = vi.fn<Options["load"]>().mockResolvedValue(page([1, 2], false));
  const { history, display, initial, setHistoryEnd } = setup(
    [3, 4, 5, 6],
    false,
    load
  );
  const after = vi.fn<(count: number) => void>();
  expect(display).toEqual([makeBar(5), makeBar(6)]);
  history.begin();
  history.earlier(after);
  expect(display).toEqual([3, 4, 5, 6].map(makeBar));
  expect(load).not.toHaveBeenCalled();
  expect(setHistoryEnd).toHaveBeenLastCalledWith(false);
  history.earlier(after);
  history.earlier(after);
  await tick();
  expect(load).toHaveBeenCalledTimes(1);
  expect(after).toHaveBeenCalledWith(2);
  expect(setHistoryEnd).toHaveBeenLastCalledWith(true);
  expect(display).toEqual([1, 2, 3, 4, 5, 6].map(makeBar));
  history.reset();
  expect(display).toEqual(initial);
  expect(initial).toEqual([makeBar(5), makeBar(6)]);
  history.begin();
  history.earlier(after);
  expect(setHistoryEnd).toHaveBeenLastCalledWith(false);
  history.earlier(after);
  expect(setHistoryEnd).toHaveBeenLastCalledWith(true);
  history.earlier(after);
  expect(display).toEqual([1, 2, 3, 4, 5, 6].map(makeBar));
  expect(load).toHaveBeenCalledTimes(1);
});

it("discards an in-flight response after reset and can hydrate a cached price page again", async () => {
  const pending = Promise.withResolvers<ChartHistoryPage>();
  const load = vi
    .fn<Options["load"]>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(page([3, 4], true, "complete"));
  const { history, display, updateFlow } = setup([3, 4, 5, 6], true, load);
  history.begin();
  history.earlier(vi.fn());
  expect(display).toHaveLength(4);
  history.reset();
  expect(load.mock.calls[0]?.[1].aborted).toBe(true);
  pending.resolve(page([3, 4], true, "complete"));
  await tick();
  expect(display).toHaveLength(2);
  expect(updateFlow).not.toHaveBeenCalled();
  history.begin();
  history.earlier(vi.fn());
  await tick();
  expect(updateFlow).toHaveBeenCalledOnce();
  history.reset();
  history.begin();
  history.earlier(vi.fn());
  expect(display).toHaveLength(4);
  expect(load).toHaveBeenCalledTimes(2);
});

it("keeps a prior page retryable on transient price or flow failure", async () => {
  const load = vi
    .fn<Options["load"]>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(page([1, 2], true, "unavailable"))
    .mockResolvedValueOnce(page([1, 2], true, "complete"));
  const { history, display, message } = setup([3, 4], true, load);
  history.begin();
  history.earlier(vi.fn());
  await tick();
  history.earlier(vi.fn());
  await tick();
  expect(load).toHaveBeenCalledTimes(1);
  expect(message).toHaveBeenLastCalledWith(expect.stringContaining("재시도"));
  history.begin();
  history.earlier(vi.fn());
  await tick();
  expect(display).toEqual([1, 2, 3, 4].map(makeBar));
  history.begin();
  history.retryVisiblePages(makeBar(1).time, makeBar(2).time);
  await tick();
  expect(load).toHaveBeenCalledTimes(3);
  expect(message).toHaveBeenLastCalledWith("");
});

it("hydrates technical warmup for cached price pages, retries a failed seed, and never displays the seed itself", async () => {
  const partial: ChartHistoryPage = {
    ...page([3, 4], true),
    warmupUnavailable: true,
  };
  const complete = {
    ...page([3, 4], true),
    warmupCandles: [1, 2].map(makeBar),
  };
  const load = vi
    .fn<Options["load"]>()
    .mockResolvedValueOnce(partial)
    .mockResolvedValueOnce(complete);
  const { history, display, redraw, message } = setup(
    [3, 4, 5, 6],
    false,
    load,
    2
  );
  history.begin();
  history.earlier(vi.fn());
  await tick();
  expect(message).toHaveBeenLastCalledWith(expect.stringContaining("재시도"));
  history.begin();
  history.retryVisiblePages(makeBar(3).time, makeBar(4).time);
  await tick();
  expect(redraw).toHaveBeenLastCalledWith([1, 2, 3, 4, 5, 6].map(makeBar));
  expect(display).toEqual([3, 4, 5, 6].map(makeBar));
  history.reset();
  history.begin();
  history.earlier(vi.fn());
  expect(display).toEqual([3, 4, 5, 6].map(makeBar));
  expect(load).toHaveBeenCalledTimes(2);
});

function studyHistoryBars() {
  const known = Array.from({ length: 12 }, (_, i) => {
    const price = i + 1;
    return {
      ...makeBar(price),
      open: price,
      high: price,
      low: price,
      close: price,
    };
  });
  const archive = known.slice(4);
  const display = known.slice(2);
  const initial = known.slice(8);
  return { known, archive, display, initial, start: makeBar(9).at };
}

it("extends each custom SMA and a newly selected RSI from warmup while preserving missing and issued values", () => {
  const { known, archive, display, initial, start } = studyHistoryBars();
  for (const period of [3, 4]) {
    const [issued] = computeChartStudies(archive, start, [
      { type: "sma", period },
    ]).studies;
    const line = issued?.series[0];
    if (!issued || !line) throw new Error("Missing SMA");
    line.points = [
      [1, 999],
      [2, 998],
    ];
    const projection = projectStudyHistory(
      issued,
      known,
      display,
      archive,
      initial,
      undefined
    );
    const firstIndex = Math.max(0, period - 3);
    expect(projection.study.series[0]?.points[0]).toEqual([
      firstIndex,
      3 + firstIndex - (period - 1) / 2,
    ]);
    expect(projection.study.series[0]?.points.filter(([i]) => i >= 6)).toEqual([
      [7, 999],
      [8, 998],
    ]);
    expect(projection.bars).toBe(display);
    expect(
      projectStudyHistory(issued, known, initial, archive, initial, undefined)
        .study
    ).toBe(issued);
  }
  const [rsi] = computeChartStudies(archive, start, [
    { type: "rsi", period: 3 },
  ]).studies;
  if (!rsi) throw new Error("Missing RSI");
  const points = projectStudyHistory(
    rsi,
    known,
    display,
    archive,
    initial,
    undefined
  ).study.series[0]?.points;
  expect(points?.[0]).toEqual([1, 100]);
  expect(points?.at(-1)).toEqual([display.length - 1, 100]);
});

it("aligns cumulative OBV to the issued baseline and separates VWAP at its actual calculation origin", () => {
  const { known, archive, display, initial, start } = studyHistoryBars();
  const [obv, vwap, profile] = computeChartStudies(archive, start, [
    { type: "obv" },
    { type: "vwap" },
    { type: "volume_profile", binCount: 10 },
  ]).studies;
  if (!obv || !vwap || !profile) throw new Error("Missing cumulative studies");
  const cumulative = projectStudyHistory(
    obv,
    known,
    display,
    archive,
    initial,
    undefined
  );
  expect(cumulative.study.series[0]?.points.slice(5, 7)).toEqual([
    [5, 300],
    [6, 400],
  ]);
  const weighted = projectStudyHistory(
    vwap,
    known,
    display,
    archive,
    initial,
    undefined
  );
  expect(weighted.breakBefore).toBe(2);
  expect(weighted.study.series[0]?.points.slice(1, 3)).toEqual([
    [1, 2.5],
    [2, 5],
  ]);
  expect(
    projectStudyHistory(profile, known, display, archive, initial, undefined)
  ).toEqual({ study: profile, bars: initial });
});
