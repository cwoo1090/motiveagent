import { expect, it } from "vitest";
import {
  calloutMetrics,
  layoutAnnotationCallouts,
  parseCalloutPosition,
  relativeCalloutPosition,
} from "../web/telegram-chart-viewer/annotation-callouts.js";

// Distinguish full-width Korean glyphs from narrow digits and spaces, as the
// viewer's canvas measurement does with the actual browser font.
const measure = (text: string) =>
  Array.from(text).reduce((px, c) => px + (c.charCodeAt(0) > 127 ? 12 : 6), 0);

it("uses a straight right-hand leader in clear space and moves off a cluster of candles", () => {
  const label = { x: 140, y: 88, text: "확인 가격" };
  const [clear] = layoutAnnotationCallouts([label], 400, 185, measure, [
    { x: 50, top: 80, bottom: 90 },
  ]);
  if (!clear) throw new Error("Missing callout");
  expect(clear.x).toBeGreaterThan(label.x);
  expect(clear.y + clear.height / 2).toBe(label.y);
  const bars = Array.from({ length: 28 }, (_, i) => ({
    x: 148 + 3 * i,
    top: 52,
    bottom: 126,
  }));
  const [relocated] = layoutAnnotationCallouts(
    [label],
    400,
    185,
    measure,
    bars
  );
  if (!relocated) throw new Error("Expected the empty pocket to remain usable");
  expect(relocated.x + relocated.width).toBeLessThan(148);
  // Unavoidable data overlap should not erase the commentary from a crowded pane.
  expect(
    layoutAnnotationCallouts(
      [label],
      400,
      185,
      measure,
      Array.from({ length: 100 }, (_, i) => ({ x: i * 4, top: 0, bottom: 185 }))
    )[0]?.lines
  ).toEqual(["확인 가격"]);
});

it("keeps nearby price and overlay observations readable on a narrow pane", () => {
  const labels = [
    { x: 297, y: 71, text: "11/30 종가, 50일선 상향 돌파" },
    { x: 301, y: 76, text: "12/1 장전 되돌림 (잠정)" },
    { x: 300, y: 78, text: "잠정 50일선 · 지지 미확인" },
  ];
  const boxes = layoutAnnotationCallouts(labels, 305, 132, measure);
  expect(boxes).toEqual(layoutAnnotationCallouts(labels, 305, 132, measure));
  for (const [i, box] of boxes.entries()) {
    const label = labels[i];
    if (!box || !label) throw new Error("Missing callout");
    expect(box.lines.join(" ")).toBe(label.text);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(305);
    expect(box.y + box.height).toBeLessThanOrEqual(132);
    expect(
      label.x < box.x ||
        label.x > box.x + box.width ||
        label.y < box.y ||
        label.y > box.y + box.height
    ).toBe(true);
    for (const other of boxes.slice(i + 1)) {
      if (!other) throw new Error("Missing adjacent callout");
      expect(
        other.x >= box.x + box.width ||
          box.x >= other.x + other.width ||
          other.y >= box.y + box.height ||
          box.y >= other.y + other.height
      ).toBe(true);
    }
  }
});

it("wraps by glyph width, keeping ordinary text whole and ellipsizing only an oversized label", () => {
  const [normal] = layoutAnnotationCallouts(
    [{ x: 0, y: 0, text: "2026년 11월 30일 RSI 기준선 미도달" }],
    600,
    160,
    measure
  );
  expect(normal?.lines.join(" ")).toBe("2026년 11월 30일 RSI 기준선 미도달");
  const [wrapped] = layoutAnnotationCallouts(
    [{ x: 0, y: 0, text: "거래량급증일과거래량최고일의가격차이".repeat(4) }],
    180,
    85,
    measure
  );
  if (!wrapped) throw new Error("Missing wrapped callout");
  expect(wrapped.lines).toHaveLength(3);
  expect(wrapped.lines.at(-1)).toMatch(/…$/u);
  for (const line of wrapped.lines) {
    expect(measure(line) + 2 * calloutMetrics.paddingX).toBeLessThanOrEqual(
      wrapped.width
    );
  }
});

it("skips off-screen anchors, absent labels and panes too small for a single line", () => {
  const label = { x: 20, y: 4, text: "조정 저점" };
  expect(layoutAnnotationCallouts([label], 200, 12, measure)).toEqual([
    undefined,
  ]);
  expect(
    layoutAnnotationCallouts(
      [
        { ...label, x: -1 },
        { ...label, y: 100 },
        { ...label, text: " " },
      ],
      200,
      100,
      measure
    )
  ).toEqual([undefined, undefined, undefined]);
});

it("reserves a dragged box before auto-placing other labels and releases its space when its anchor leaves", () => {
  const pane = { width: 400, height: 200 };
  const auto = { x: 120, y: 80, text: "지지 관찰" };
  const [original] = layoutAnnotationCallouts(
    [auto],
    pane.width,
    pane.height,
    measure
  );
  if (!original) throw new Error("Missing automatic label");
  const pinned = {
    x: 350,
    y: 160,
    text: auto.text,
    position: relativeCalloutPosition(original, original, pane),
  };
  const [shifted, manual] = layoutAnnotationCallouts(
    [auto, pinned],
    pane.width,
    pane.height,
    measure
  );
  if (!manual || !shifted) throw new Error("Missing one of the two callouts");
  expect(manual).toEqual(original);
  expect(
    shifted.x + shifted.width <= manual.x ||
      manual.x + manual.width <= shifted.x ||
      shifted.y + shifted.height <= manual.y ||
      manual.y + manual.height <= shifted.y
  ).toBe(true);
  expect(
    layoutAnnotationCallouts(
      [auto, { ...pinned, x: -5 }],
      pane.width,
      pane.height,
      measure
    )
  ).toEqual([original, undefined]);
});

it("clamps a drop outside the pane and keeps a parked box at that corner when it wraps on resize", () => {
  const label = { x: 90, y: 20, text: "잠정 50일선 · 지지 여부 확인" };
  const [original] = layoutAnnotationCallouts([label], 500, 200, measure);
  if (!original) throw new Error("Missing automatic label");
  const position = relativeCalloutPosition({ x: 850, y: -85 }, original, {
    width: 500,
    height: 200,
  });
  expect(position).toEqual({ x: 1, y: 0 });
  const [resized] = layoutAnnotationCallouts(
    [{ ...label, position }],
    195,
    90,
    measure
  );
  if (!resized) throw new Error("Missing resized label");
  expect(resized.lines.length).toBeGreaterThan(original.lines.length);
  expect(resized.x + resized.width).toBe(191);
  expect(resized.y).toBe(4);
});

it("restores a saved position and stacking order, ignoring absent or invalid browser entries", () => {
  expect(parseCalloutPosition("0,1,3")).toEqual({ x: 0, y: 1, order: 3 });
  expect(parseCalloutPosition("0.25,0.499,1")).toEqual({
    x: 0.25,
    y: 0.499,
    order: 1,
  });
  for (const invalid of [
    null,
    "",
    ",0,1",
    "0,1",
    "1,2,3",
    "-0.5,0,2",
    "0,0,NaN",
    "0.5,0.5,1.5",
    "0,0,1,2",
  ])
    expect(parseCalloutPosition(invalid)).toBeUndefined();
});
