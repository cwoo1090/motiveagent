import type {
  IRange,
  Time,
  ITimeScaleApi,
  TimeScaleOptions,
} from "lightweight-charts";
import { afterEach, expect, it, vi } from "vitest";
import type { ChartAnnotationGroup } from "@shared/telegram-chart/annotations";
import { wireChartViewport } from "../web/telegram-chart-viewer/viewport.js";

afterEach(() => vi.unstubAllGlobals());

// Simulate the time-scale calls used by the viewer, including intermediate
// range events emitted by setData while a history page is being installed.
function viewport(
  count: number,
  width: number,
  annotations?: ChartAnnotationGroup[]
) {
  let range: IRange<number> | null = null;
  let resize: (() => void) | undefined;
  let changed: ((value: IRange<number> | null) => void) | undefined;
  let frame: FrameRequestCallback | undefined;
  let options: Partial<TimeScaleOptions> = {};
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  const scale = {
    width: () => width,
    applyOptions(value: Partial<TimeScaleOptions>) {
      options = { ...options, ...value };
    },
    options: () => ({
      ...options,
      barSpacing: range ? width / (range.to - range.from + 1) : 6,
    }),
    getVisibleLogicalRange: () => range,
    setVisibleLogicalRange(value: IRange<number>) {
      range = value;
      changed?.(value);
    },
    subscribeVisibleLogicalRangeChange(
      handler: (value: IRange<number> | null) => void
    ) {
      changed = handler;
    },
    subscribeSizeChange(handler: () => void) {
      resize = handler;
    },
  };
  const states: boolean[] = [];
  let resets = 0;
  const controls = wireChartViewport(
    // SAFETY: this test double implements the time/range operations of the external scale
    // used by wireChartViewport. Unexpected library calls fail the test directly.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrow lightweight-charts test double.
    scale as ITimeScaleApi<Time>,
    count,
    count,
    (atOrigin) => states.push(atOrigin),
    () => {
      resets++;
    },
    annotations
  );
  frame?.(0);
  return {
    controls,
    scale,
    states,
    resetCount: () => resets,
    options: () => options,
    resize: (value: number) => {
      width = value;
      resize?.();
      frame?.(0);
    },
  };
}

it("restores the analysis after a prepend without shifting the browsed candle dates", () => {
  const { controls, scale, states, resetCount, options } = viewport(30, 300);
  expect(options().fixLeftEdge).toBe(false);
  expect(scale.getVisibleLogicalRange()).toEqual({ from: 0, to: 29 });
  scale.setVisibleLogicalRange({ from: -5, to: 24 });
  controls.prepend(50, () => {
    scale.setVisibleLogicalRange({ from: 50, to: 79 });
  });
  expect(scale.getVisibleLogicalRange()).toEqual({ from: 45, to: 74 });
  expect(states).toEqual([false]);
  controls.resetView();
  expect(scale.getVisibleLogicalRange()).toEqual({ from: 0, to: 29 });
  expect(states).toEqual([false, true]);
  expect(resetCount()).toBe(1);
});

it("uses the same centered sparse selection and density for initial view and reset", () => {
  const { controls, scale, resize, options } = viewport(3, 342);
  expect(scale.getVisibleLogicalRange()).toEqual({ from: -8, to: 10 });
  resize(612);
  expect(scale.getVisibleLogicalRange()).toEqual({ from: -15.5, to: 17.5 });
  controls.prepend(60, () => {
    scale.setVisibleLogicalRange({ from: 0, to: 62 });
  });
  expect(options().fixRightEdge).toBe(false);
  controls.zoom(3);
  expect(scale.options().barSpacing).toBeCloseTo(26);
  controls.resetView();
  expect(scale.getVisibleLogicalRange()).toEqual({ from: -15.5, to: 17.5 });
  expect(scale.options().barSpacing).toBeCloseTo(18);
});

it("locks the earliest displayed bar only after the provider boundary and can page again after reset", () => {
  const { controls, options, scale } = viewport(22, 330);
  expect(options().fixLeftEdge).toBe(false);
  controls.prepend(60, () => {
    scale.setVisibleLogicalRange({ from: 60, to: 81 });
  });
  expect(options().fixLeftEdge).toBe(false);
  controls.setHistoryEnd(true);
  expect(options().fixLeftEdge).toBe(true);
  controls.resetView();
  expect(options().fixLeftEdge).toBe(false);
  expect(scale.getVisibleLogicalRange()).toEqual({ from: 0, to: 21 });
});

it("preserves sparse analysis padding when the original candles are the complete listing", () => {
  const { controls, options, scale } = viewport(3, 342);
  controls.setHistoryEnd(true);
  expect(options().fixLeftEdge).toBe(false);
  expect(scale.getVisibleLogicalRange()).toEqual({ from: -8, to: 10 });
});

function markedBar(bar: number): ChartAnnotationGroup {
  return {
    id: "observation",
    label: "돌파",
    knownAtBar: bar,
    status: "observation",
    marks: [
      { kind: "point", label: "저항 돌파", anchor: { bar, field: "close" } },
    ],
  };
}

it("makes room for terminal callouts on wide plots and restores it after browsing history", () => {
  const { controls, scale, options, resize } = viewport(60, 900, [
    markedBar(58),
  ]);
  const range = scale.getVisibleLogicalRange();
  if (!range) throw new Error("Expected a visible analysis range");
  expect(range.from).toBeCloseTo(0);
  expect((range.to - 59) * scale.options().barSpacing).toBeCloseTo(196);
  expect(options().fixRightEdge).toBe(false);
  scale.setVisibleLogicalRange({ from: 10, to: 40 });
  controls.prepend(60, () => {
    scale.setVisibleLogicalRange({ from: 0, to: 119 });
  });
  expect(scale.getVisibleLogicalRange()).toEqual({ from: 70, to: 100 });
  controls.resetView();
  expect(scale.getVisibleLogicalRange()).toEqual(range);
  resize(360);
  expect(scale.getVisibleLogicalRange()).toEqual({ from: 0, to: 59 });
  expect(options().fixRightEdge).toBe(true);
});

it("keeps the existing spacing for early annotations and already spacious short ranges", () => {
  expect(
    viewport(60, 900, [markedBar(3)]).scale.getVisibleLogicalRange()
  ).toEqual({ from: 0, to: 59 });
  expect(
    viewport(3, 900, [markedBar(2)]).scale.getVisibleLogicalRange()
  ).toEqual(viewport(3, 900).scale.getVisibleLogicalRange());
});
