import { z } from "zod";
import { isoDateInput } from "@shared/market-data/iso-date";
import {
  divideRoundHalfAwayFromZero,
  formatDecimal,
  parseDecimal,
} from "@shared/market-data/decimal";

const operation = z.enum(["count", "sum", "mean", "min", "max"]);
export const summarySpec = z.strictObject({
  value_column: z.string().min(1).max(256),
  date_column: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "ISO YYYY-MM-DD column. Include it for date ranges, annual groups, and extrema dates."
    ),
  from: isoDateInput.optional(),
  through: isoDateInput.optional(),
  group_by: z.literal("year").optional(),
  operations: z.array(operation).min(1).max(5),
});
type Spec = z.infer<typeof summarySpec>;
const scale = 18;
const tieDateLimit = 20;

interface Extreme {
  units: bigint | null;
  dates: string[];
  count: number;
}
interface Bucket {
  valid: number;
  missing: number;
  sum: bigint;
  firstValid: string | null;
  lastValid: string | null;
  min: Extreme;
  max: Extreme;
}
function bucket(): Bucket {
  return {
    valid: 0,
    missing: 0,
    sum: 0n,
    firstValid: null,
    lastValid: null,
    min: { units: null, dates: [], count: 0 },
    max: { units: null, dates: [], count: 0 },
  };
}

function addNumber(group: Bucket, units: bigint, date: string | null) {
  if (date) {
    if (!group.firstValid || date < group.firstValid) group.firstValid = date;
    if (!group.lastValid || date > group.lastValid) group.lastValid = date;
  }
  group.valid++;
  group.sum += units;
  for (const key of ["min", "max"] as const) {
    const entry = group[key];
    if (
      entry.units === null ||
      (key === "min" ? units < entry.units : units > entry.units)
    ) {
      entry.units = units;
      entry.count = 0;
      entry.dates = [];
    }
    if (entry.units === units) {
      entry.count++;
      if (date !== null && entry.dates.length < tieDateLimit)
        entry.dates.push(date);
    }
  }
}

function extremum(value: Bucket["max"], dated: boolean) {
  if (value.units === null) return null;
  return {
    value: formatDecimal(value.units, scale),
    tie_count: value.count,
    ...(dated && {
      dates: value.dates,
      dates_truncated: value.dates.length < value.count,
    }),
  };
}

function display(
  group: Bucket,
  ops: Set<z.infer<typeof operation>>,
  dated: boolean
) {
  return {
    rows: group.valid + group.missing,
    valid_count: group.valid,
    missing_count: group.missing,
    ...(dated && {
      first_valid_date: group.firstValid,
      last_valid_date: group.lastValid,
    }),
    ...(ops.has("count") && { count: group.valid }),
    ...(ops.has("sum") && {
      sum: group.valid ? formatDecimal(group.sum, scale) : null,
    }),
    ...(ops.has("mean") && {
      mean: group.valid
        ? formatDecimal(
            divideRoundHalfAwayFromZero(group.sum, BigInt(group.valid)),
            scale
          )
        : null,
    }),
    ...(ops.has("min") && { min: extremum(group.min, dated) }),
    ...(ops.has("max") && { max: extremum(group.max, dated) }),
  };
}

class UnsupportedTable extends Error {}
function columnIndex(names: string[], target: string) {
  const i = names.indexOf(target);
  if (i === -1 || names.includes(target, i + 1))
    throw new UnsupportedTable(
      `Column "${target}" is missing or appears more than once.`
    );
  return i;
}
const fileRows = z
  .array(z.union([z.array(z.string()), z.record(z.string(), z.unknown())]))
  .min(1);
const isoDate = z.iso.date();
const numericCell = z.union([
  z.string().trim(),
  z
    .number()
    .refine((n) => !Number.isInteger(n) || Number.isSafeInteger(n))
    .transform(String),
  z.null(),
]);

function readMeasurement(
  cell: ReturnType<typeof numericCell.safeParse>,
  rowNumber: number
) {
  if (!cell.success)
    throw new UnsupportedTable(
      `Row ${String(rowNumber)} is not a supported decimal value.`
    );
  const text = cell.data;
  if (text === null || /^(?:\.|N\/?A|null|nan)?$/iu.test(text)) return null;
  if (!/^[+-]?(?:\d{1,60}(?:\.\d{1,18})?|\.\d{1,18})%?$/u.test(text))
    throw new UnsupportedTable(
      `Row ${String(rowNumber)} requires a numeric format or unit conversion. Use Python with the source's format.`
    );
  const decimal = parseDecimal(
    text
      .replace(/^\+/u, "")
      .replace(/%$/u, "")
      .replace(/^\./u, "0.")
      .replace(/^-\./u, "-0.")
  );
  return {
    units: decimal.units * 10n ** BigInt(scale - decimal.scale),
    percent: text.endsWith("%"),
  };
}
// A downloaded table retains its original header row. Market dataset files
// already use named fields. Keep cells in the published unit; never guess at a
// thousands separator, a decimal comma, or a missing-data convention.
export function summarizeTable(content: string, spec: Spec) {
  try {
    if ((spec.group_by || spec.from || spec.through) && !spec.date_column)
      throw new UnsupportedTable(
        "Provide date_column to filter by date or group by year."
      );
    if (spec.from && spec.through && spec.from > spec.through)
      throw new UnsupportedTable(
        "The start date must be on or before the end date."
      );
    if (spec.value_column === spec.date_column)
      throw new UnsupportedTable("Choose distinct date and numeric columns.");
    if (Buffer.byteLength(content) > 8 * 1024 * 1024)
      throw new UnsupportedTable(
        "The dataset exceeds the 8 MiB analysis limit."
      );
    const rows = fileRows.parse(JSON.parse(content));
    const first = rows[0];
    if (!first)
      throw new UnsupportedTable(
        "The file has no tabular header or named rows."
      );
    const header = Array.isArray(first)
      ? first.map((name) => name.trim())
      : null;
    const names = header ?? Object.keys(first);
    const valueIndex = columnIndex(names, spec.value_column);
    const dateIndex = spec.date_column
      ? columnIndex(names, spec.date_column)
      : -1;
    const groups = new Map<string, Bucket>();
    if (!spec.group_by) groups.set("all", bucket());
    const ops = new Set(spec.operations);
    let percent: boolean | undefined;
    const start = header ? 1 : 0;
    for (let i = start; i < rows.length; i++) {
      const row = rows[i];
      let value: unknown;
      let day: unknown;
      if (Array.isArray(row)) {
        if (!header || row.length !== names.length)
          throw new UnsupportedTable(
            `Row ${String(i + 1)} has a different number of columns than the header.`
          );
        if (
          row.some((cell) =>
            /^(?:grand\s+total|sub\s*total|total|소계|합계|총계)$/iu.test(
              cell.trim()
            )
          )
        )
          throw new UnsupportedTable(
            "This table contains a total/subtotal row. Use Python to distinguish detail rows and totals."
          );
        value = row[valueIndex];
        day = dateIndex === -1 ? null : row[dateIndex];
      } else {
        if (!row || header || !Object.hasOwn(row, spec.value_column))
          throw new UnsupportedTable(
            `Missing numeric column on row ${String(i + 1)}.`
          );
        value = row[spec.value_column];
        day = spec.date_column ? row[spec.date_column] : null;
      }
      let date: string | null = null;
      if (spec.date_column) {
        const parsed = isoDate.safeParse(day);
        if (!parsed.success)
          throw new UnsupportedTable(
            `Row ${String(i + 1)} has a missing or non-ISO date. Use Python for irregular dates.`
          );
        date = parsed.data;
        if (
          (spec.from && date < spec.from) ||
          (spec.through && date > spec.through)
        )
          continue;
      }
      const key = spec.group_by && date ? date.slice(0, 4) : "all";
      let group = groups.get(key);
      if (!group) {
        group = bucket();
        groups.set(key, group);
      }
      const measurement = readMeasurement(numericCell.safeParse(value), i + 1);
      if (!measurement) {
        group.missing++;
        continue;
      }
      if (percent !== undefined && percent !== measurement.percent)
        throw new UnsupportedTable(
          "The selected observations mix percentage-labeled and plain numeric cells."
        );
      percent = measurement.percent;
      addNumber(group, measurement.units, date);
    }
    if (groups.size > 200)
      throw new UnsupportedTable(
        "Select a shorter date range or use Python for more than 200 groups."
      );
    const summaries = [];
    for (const [group, value] of [...groups].toSorted(([left], [right]) =>
      left.localeCompare(right)
    )) {
      summaries.push({
        ...(spec.group_by && { year: group }),
        ...display(value, ops, Boolean(spec.date_column)),
      });
    }
    const result = {
      backend: "summarize_table",
      value_column: spec.value_column,
      date_column: spec.date_column ?? null,
      unit: percent ? "%" : null,
      source_rows: rows.length - start,
      matched_rows: summaries.reduce((count, g) => count + g.rows, 0),
      from: spec.from ?? null,
      through: spec.through ?? null,
      group_by: spec.group_by ?? null,
      ...(ops.has("mean") && { mean_decimal_places: scale }),
      groups: summaries,
    };
    if (Buffer.byteLength(JSON.stringify(result)) > 32 * 1024)
      throw new UnsupportedTable(
        "The summary exceeds 32 KiB. Select a shorter range or use Python for a compact result."
      );
    return { status: "ok" as const, result };
  } catch (error) {
    return {
      status: "error" as const,
      message:
        error instanceof UnsupportedTable
          ? error.message
          : "The stored data does not have a supported table layout. Inspect the source or use Python.",
    };
  }
}
