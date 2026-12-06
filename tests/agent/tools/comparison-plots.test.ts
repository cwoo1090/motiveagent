import { describe, expect, it } from "vitest";
import {
  comparisonImage,
  type ComparisonImage,
} from "@shared/chat/comparison-image/contract";
import { comparisonPlot } from "@shared/chat/comparison-image/plot";
import {
  comparisonChoices,
  selectedComparison,
} from "@agent/lib/comparison-image/selection";

const data = {
  columns: ["분기", "동부 (건)", "서부 (건)"],
  rows: [
    ["Q1", 12, 4],
    ["Q2", null, 8],
    ["Q3", 0, 0],
  ],
};
const compact = (kind: ComparisonImage["kind"]) => ({
  kind,
  data,
  title: "비교",
});
describe("comparison plot encodings", () => {
  it("accepts explicit category and value mappings for the existing bar format", () => {
    const bar = {
      kind: "bar",
      title: "대기 수",
      x: "요일",
      column: "대기 (건)",
      focus: "월",
      data: {
        columns: ["대기 (건)", "요일"],
        rows: [
          [12, "월"],
          [0, "화"],
        ],
      },
    };
    expect(comparisonImage.safeParse(bar).success).toBe(true);
    expect(comparisonImage.safeParse({ ...bar, x: "대기 (건)" }).success).toBe(
      false
    );
    expect(comparisonImage.safeParse({ ...bar, x: "누락" }).success).toBe(
      false
    );
  });
  it("uses a shared wide axis and keeps missing and zero distinct", () => {
    expect(comparisonPlot(compact("line"))).toMatchObject({
      labels: ["Q1", "Q2", "Q3"],
      series: [
        { name: "동부 (건)", values: [12, null, 0] },
        { name: "서부 (건)", values: [4, 8, 0] },
      ],
      yLabel: "건",
    });
    expect(comparisonPlot(compact("grouped_bar"))).toMatchObject({
      series: [{ values: [12, null, 0] }, { values: [4, 8, 0] }],
    });
  });
  it("normalizes disjoint parts within each complete nonzero whole", () => {
    expect(comparisonPlot(compact("stacked_percent"))).toMatchObject({
      unavailable: [1, 2],
      series: [
        { values: [expect.closeTo(75), null, null] },
        { values: [expect.closeTo(25), null, null] },
      ],
      yLabel: "%",
    });
    expect(comparisonPlot(compact("stacked_bar"))).toMatchObject({
      unavailable: [1],
      series: [{ values: [12, null, 0] }, { values: [4, null, 0] }],
    });
    const zeros = {
      ...data,
      rows: [
        ["A", 0, 0],
        ["B", 0, 0],
      ],
    };
    expect(
      comparisonImage.safeParse({ ...compact("stacked_percent"), data: zeros })
        .success
    ).toBe(false);
    const signed = {
      ...data,
      rows: [
        ["A", 1, -2],
        ["B", 4, 6],
      ],
    };
    expect(
      comparisonImage.safeParse({ ...compact("stacked_percent"), data: signed })
        .success
    ).toBe(false);
    expect(
      comparisonImage.safeParse({ ...compact("stacked_bar"), data: signed })
        .success
    ).toBe(true);
  });
  it("pivots long records, orders dates by actual time and preserves absent observations", () => {
    const spec: ComparisonImage = {
      kind: "line",
      title: "건수",
      x: "날짜",
      series: "지점",
      column: "건수",
      data: {
        columns: ["지점", "날짜", "건수"],
        rows: [
          ["A", "2026-03-01", 4],
          ["B", "2026-01-01", 9],
          ["A", "2026-01-01", 2],
          ["A", "2026-01-02", 3],
        ],
      },
    };
    expect(comparisonPlot(spec)).toMatchObject({
      labels: ["2026-01-01", "2026-01-02", "2026-03-01"],
      coordinates: [
        Date.UTC(2026, 0, 1),
        Date.UTC(2026, 0, 2),
        Date.UTC(2026, 2, 1),
      ],
      series: [
        { name: "A", values: [2, 3, 4] },
        { name: "B", values: [9, null, null] },
      ],
    });
    const duplicate = {
      ...spec,
      data: { ...spec.data, rows: [...spec.data.rows, spec.data.rows[0]] },
    };
    expect(comparisonImage.safeParse(duplicate).success).toBe(false);
    expect(
      comparisonImage.safeParse({ ...spec, column: "missing" }).success
    ).toBe(false);
  });
  it("keeps each scatter pair in the same source record and allows unlike axis units", () => {
    const spec: ComparisonImage = {
      kind: "scatter",
      title: "관측",
      focus: "A",
      data: {
        columns: ["관측", "속도 (m/s)", "비율 (%)"],
        rows: [
          ["A", 20, "−5%"],
          ["B", null, "4%"],
          ["C", 16, "3%"],
        ],
      },
    };
    expect(comparisonPlot(spec)).toEqual({
      kind: "scatter",
      xLabel: "속도 (m/s)",
      yLabel: "비율 (%)",
      points: [
        { label: "A", group: "", x: 20, y: -5 },
        { label: "C", group: "", x: 16, y: 3 },
      ],
      omitted: 1,
    });
    expect(
      comparisonImage.safeParse({
        ...spec,
        x: "속도 (m/s)",
        column: "속도 (m/s)",
      }).success
    ).toBe(false);
    expect(
      comparisonImage.safeParse({ ...spec, kind: "grouped_bar" }).success
    ).toBe(false);
    expect(comparisonImage.safeParse({ ...spec, focus: "B" }).success).toBe(
      false
    );
  });
  it("offers valid final-call choices and preserves the legacy focused bar encoding", () => {
    expect(comparisonChoices(data).options).toEqual(
      expect.arrayContaining([
        "line",
        "grouped_bar",
        "stacked_bar",
        "stacked_percent",
        "scatter",
        "table",
      ])
    );
    for (const kind of comparisonChoices(data).options) {
      expect(
        comparisonImage.safeParse({ ...selectedComparison(kind, data), data })
          .success
      ).toBe(true);
    }
    const single = {
      columns: ["구분", "값"],
      rows: [
        ["A", 1],
        ["B", 2],
      ],
    };
    expect(comparisonChoices(single).options).toContain("bar:A");
    expect(comparisonChoices(single).options).not.toContain("grouped_bar");
    expect(selectedComparison("bar:A", single)).toMatchObject({
      kind: "bar",
      focus: "A",
    });
  });
});
