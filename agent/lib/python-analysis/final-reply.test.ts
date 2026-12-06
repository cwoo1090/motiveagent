import type { JsonValue } from "eve/events";
import { expect, it } from "vitest";
import { calculationValuesText } from "./final-reply";

function table(columns: string[], rows: JsonValue[][]) {
  return { values: { n: rows.length }, table: { columns, rows } };
}

it("renders two bounded category dimensions in their original row and column order", () => {
  const columns = ["地域", "Average", "Cohort"];
  expect(
    calculationValuesText(
      table(columns, [
        ["Côte d’Ivoire", "000.7500", "実験_B"],
        ["São Tomé & Príncipe", -2, "BRK.B"],
      ])
    )
  ).toBe(
    "- n **2**\n\n| 地域 | Average | Cohort |\n| --- | --- | --- |\n| Côte d’Ivoire | 000.7500 | 実験\\_B |\n| São Tomé \\& Príncipe | -2 | BRK.B |"
  );
});

it("preserves numeric strings, dates, scalar summaries and the existing flat answer format", () => {
  expect(calculationValuesText({ 관측일: "2026-12-01", x: "1.20e-3" })).toBe(
    "- 관측일 **2026-12-01**\n- x **1.20e-3**"
  );
  expect(
    calculationValuesText(table(["기간", "지역"], [["2026-12-01", "서울"]]))
  ).toContain("| 2026-12-01 | 서울 |");
  expect(calculationValuesText({ interpretation: "Highly likely" })).toBeNull();
  expect(
    calculationValuesText({ values: { interpretation: "Highly likely" } })
  ).toBeNull();
});

it.each([
  "",
  " ",
  "missing",
  "NaN",
  "1e999",
  "N/A",
  "undefined",
  "—",
  "Adelie¹",
  "Gentoo*",
  "A[1]",
  "A|B",
  "A\nB",
  "A\tB",
  "A\u202eB",
  "A\u2028B",
  "A\u200bB",
  "example.com",
  "https://example.org",
  "www.example.org",
  "[click](x)",
  "<b>Buy</b>",
  "You should buy this right now",
  "a".repeat(49),
])(
  "falls back instead of rendering unsafe or ambiguous categorical text %j",
  (cell) => {
    expect(
      calculationValuesText(table(["Group", "Value"], [[cell, 3]]))
    ).toBeNull();
  }
);

it("declines all-label, mixed-type, excessively dimensional and incomplete tables", () => {
  const incomplete = table(["category", "count"], [["alpha", 5]]);
  for (const value of [
    table(["group", "location"], [["A", "Asia"]]),
    table(
      ["group", "weight"],
      [
        ["A", 2],
        ["B", "not reported"],
      ]
    ),
    table(
      ["group", "weight"],
      [
        ["A", 2],
        ["B", null],
      ]
    ),
    table(
      ["group", "region", "instrument", "count"],
      [["A", "Oceania", "AAPL", 5]]
    ),
    { ...incomplete, table: { ...incomplete.table, total_rows: 2 } },
  ]) {
    expect(calculationValuesText(value)).toBeNull();
  }
});
