import { describe, expect, it } from "vitest";
import { summarizeTable, summarySpec } from "./summary";

const input = summarySpec.parse({
  value_column: "rate",
  date_column: "DATE",
  operations: ["mean", "count", "sum", "min", "max"],
});
const table = JSON.stringify([
  ["DATE", "rate"],
  ["2022-12-31", "9.00"],
  ["2023-01-01", "."],
  ["2023-01-02", "0.1"],
  ["2023-01-03", "0.2"],
  ["2023-01-04", "0.20"],
  ["2023-01-05", "NA"],
  ["2024-01-01", ""],
  ["2024-01-02", "1"],
]);

describe("tabular summaries", () => {
  it("reports FRED-style annual groups, exact sums, rounded means, and tied dates", () => {
    expect(
      summarizeTable(table, {
        ...input,
        from: "2023-01-01",
        through: "2024-01-01",
        group_by: "year",
      })
    ).toMatchObject({
      status: "ok",
      result: {
        value_column: "rate",
        unit: null,
        source_rows: 8,
        matched_rows: 6,
        groups: [
          {
            year: "2023",
            rows: 5,
            valid_count: 3,
            missing_count: 2,
            count: 3,
            sum: "0.5",
            mean: "0.166666666666666667",
            first_valid_date: "2023-01-02",
            last_valid_date: "2023-01-04",
            min: { value: "0.1", dates: ["2023-01-02"], tie_count: 1 },
            max: {
              value: "0.2",
              dates: ["2023-01-03", "2023-01-04"],
              tie_count: 2,
            },
          },
          {
            year: "2024",
            rows: 1,
            valid_count: 0,
            missing_count: 1,
            count: 0,
            mean: null,
            min: null,
            max: null,
            sum: null,
            first_valid_date: null,
            last_valid_date: null,
          },
        ],
      },
    });
  });
  it("keeps large decimal sums exact in the original unit", () => {
    expect(
      summarizeTable(
        JSON.stringify([["n"], ["9007199254740993.01%"], ["-.02%"]]),
        { value_column: "n", operations: ["sum", "mean"] }
      )
    ).toMatchObject({
      status: "ok",
      result: {
        unit: "%",
        groups: [{ sum: "9007199254740992.99", mean: "4503599627370496.495" }],
      },
    });
  });
  it("supports object-row files and bounds ties while reporting the exact count", () => {
    const rows = Array.from({ length: 24 }, (_, i) => ({
      date: `2024-02-${String(i + 1).padStart(2, "0")}`,
      rate: 0,
    }));
    expect(
      summarizeTable(JSON.stringify(rows), { ...input, date_column: "date" })
    ).toMatchObject({
      status: "ok",
      result: {
        groups: [
          {
            min: {
              value: "0",
              dates_truncated: true,
              tie_count: 24,
              dates: rows.slice(0, 20).map((r) => r.date),
            },
          },
        ],
      },
    });
  });
  it.each([
    [
      [
        ["v", "v"],
        ["1", "2"],
      ],
      "more than once",
    ],
    [[["v"], ["1,234"]], "numeric format"],
    [[["v"], ["2%"], ["1"]], "mix percentage"],
    [
      [
        ["v", "label"],
        ["1", "Total"],
      ],
      "subtotal",
    ],
    [[["v", "label"], ["1"]], "number of columns"],
  ] as const)("rejects ambiguous input %j", (rows, why) => {
    expect(
      summarizeTable(JSON.stringify(rows), {
        value_column: "v",
        operations: ["sum"],
      })
    ).toHaveProperty("message", expect.stringContaining(why));
  });
  it("refuses invalid trading dates and refuses date grouping without a date column", () => {
    expect(
      summarizeTable(
        JSON.stringify([
          ["DATE", "rate"],
          ["2023-02-30", "1"],
        ]),
        input
      )
    ).toMatchObject({ status: "error" });
    expect(
      summarizeTable(table, {
        value_column: "rate",
        operations: ["count"],
        group_by: "year",
      })
    ).toMatchObject({ status: "error" });
  });
  it("caps the size of an annual summary with many ties", () => {
    const many = [["DATE", "rate"]];
    for (let year = 1800; year < 2000; year++)
      for (let day = 1; day <= 21; day++)
        many.push([
          `${String(year)}-02-${String(day).padStart(2, "0")}`,
          "0.10",
        ]);
    expect(
      summarizeTable(JSON.stringify(many), { ...input, group_by: "year" })
    ).toHaveProperty("message", expect.stringContaining("32 KiB"));
  });
});
