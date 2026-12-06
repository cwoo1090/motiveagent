import { z } from "zod";
import type { ComparisonImage } from "./contract";
import { measuredValue } from "./data";

type Data = ComparisonImage["data"];
const isoDate = z.iso.date();

function measure(data: Data, index: number) {
  const name = data.columns[index];
  if (!name) return null;
  const cells = data.rows.map((row) => row[index]);
  const present = cells.filter((cell) => cell != null);
  if (!present.length || present.some((cell) => measuredValue(cell) === null))
    return null;
  const percent = present.filter((cell) => String(cell).endsWith("%")).length;
  if (percent && percent !== present.length) return null;
  const unit = /\(([^()]*)\)\s*$/u.exec(name)?.[1]?.trim();
  if (percent && unit && unit !== "%") return null;
  return {
    name,
    unit: unit ?? (percent ? "%" : undefined),
    values: cells.map(measuredValue),
  };
}

function scatterPlot(spec: ComparisonImage) {
  const { data } = spec;
  const group =
    spec.series === undefined ? -1 : data.columns.indexOf(spec.series);
  if (spec.series && group < 0) return null;
  const numeric = data.columns.map((_, i) =>
    i === group ? null : measure(data, i)
  );
  const defaults = numeric.flatMap((m, i) => (m ? [i] : []));
  // A third leading column is normally an observation label (including numeric IDs).
  if (defaults.length > 2 && defaults[0] === 0) defaults.shift();
  const xCandidates = defaults.filter((i) => data.columns[i] !== spec.column);
  const x = spec.x
    ? data.columns.indexOf(spec.x)
    : spec.column && xCandidates.length !== 1
      ? undefined
      : xCandidates[0];
  const yCandidates = defaults.filter((i) => i !== x);
  const y = spec.column
    ? data.columns.indexOf(spec.column)
    : yCandidates.length === 1
      ? yCandidates[0]
      : undefined;
  if (x === undefined || y === undefined || x === y) return null;
  const xMeasure = numeric[x],
    yMeasure = numeric[y];
  if (!xMeasure || !yMeasure) return null;
  const points = data.rows.flatMap((row, i) => {
    const xValue = xMeasure.values[i],
      yValue = yMeasure.values[i];
    if (xValue == null || yValue == null || (group >= 0 && row[group] == null))
      return [];
    const label =
      row[0] != null && x !== 0 && y !== 0 && group !== 0 ? String(row[0]) : "";
    return [
      {
        x: xValue,
        y: yValue,
        label,
        group: group >= 0 ? String(row[group]) : "",
      },
    ];
  });
  if (
    points.length < 2 ||
    new Set(points.map((p) => p.group)).size > 5 ||
    (spec.focus &&
      !points.some((p) => p.label === spec.focus || p.group === spec.focus))
  )
    return null;
  return {
    kind: "scatter" as const,
    xLabel: xMeasure.name,
    yLabel: yMeasure.name,
    points,
    omitted: data.rows.length - points.length,
  };
}

function seriesMatrix(spec: ComparisonImage) {
  const { data } = spec;
  const x = spec.x ? data.columns.indexOf(spec.x) : 0;
  if (x < 0 || data.rows.some((row) => row[x] == null)) return null;
  const keys = data.rows.map((row) => String(row[x]));
  const labels = [...new Set(keys)];
  const rest = data.columns.map((_, i) => i).filter((i) => i !== x);
  let group = spec.series ? data.columns.indexOf(spec.series) : -1;
  if (spec.series && (group < 0 || group === x)) return null;
  const [first, second] = rest;
  if (
    !spec.series &&
    labels.length < keys.length &&
    rest.length === 2 &&
    first !== undefined &&
    second !== undefined &&
    !measure(data, first) &&
    measure(data, second)
  )
    group = first;
  const candidates = rest.filter((i) => i !== group);
  const indices = spec.column
    ? [data.columns.indexOf(spec.column)]
    : candidates;
  if (!indices.every((i) => candidates.includes(i))) return null;
  const measures = indices.map((i) => measure(data, i));
  const valid = measures.filter((m) => m !== null);
  if (
    !valid.length ||
    valid.length !== measures.length ||
    new Set(valid.map((m) => m.unit)).size !== 1
  )
    return null;
  const metric = valid[0];
  if (!metric) return null;
  if (group < 0) {
    if (labels.length !== keys.length) return null;
    return {
      labels,
      series: valid,
      yLabel: valid.length === 1 ? metric.name : (metric.unit ?? ""),
      xLabel: data.columns[x] ?? "",
    };
  }
  if (valid.length !== 1 || data.rows.some((row) => row[group] == null))
    return null;
  const groups = [...new Set(data.rows.map((row) => String(row[group])))];
  if (groups.length > 5) return null;
  const grid = new Map<string, Map<string, number | null>>();
  for (const [i, row] of data.rows.entries()) {
    const key = String(row[x]),
      name = String(row[group]);
    const entries = grid.get(key) ?? new Map<string, number | null>();
    if (entries.has(name)) return null;
    entries.set(name, metric.values[i] ?? null);
    grid.set(key, entries);
  }
  return {
    labels,
    series: groups.map((name) => ({
      name,
      values: labels.map((key) => grid.get(key)?.get(name) ?? null),
    })),
    yLabel: metric.name,
    xLabel: data.columns[x] ?? "",
  };
}

export function comparisonPlot(spec: ComparisonImage) {
  const kind = spec.kind;
  if (kind === "scatter") return scatterPlot(spec);
  if (kind === "bar" || kind === "table") return null;
  const matrix = seriesMatrix(spec);
  if (
    !matrix ||
    (kind === "line" && matrix.labels.length < 2) ||
    (kind !== "line" && matrix.series.length < 2)
  )
    return null;
  if (
    spec.focus &&
    !matrix.labels.includes(spec.focus) &&
    !matrix.series.some((s) => s.name === spec.focus)
  )
    return null;
  const { labels, series } = matrix;
  let indices = labels.map((_, i) => i);
  let positions: number[] | undefined;
  if (kind === "line") {
    if (!series.some((s) => s.values.filter((v) => v !== null).length >= 2))
      return null;
    const numeric = labels.map(measuredValue);
    if (numeric.every((n) => n !== null)) positions = numeric;
    else if (labels.every((label) => isoDate.safeParse(label).success))
      positions = labels.map((label) => Date.parse(label));
    if (positions) {
      if (new Set(positions).size !== labels.length) return null;
      const coords = positions;
      indices = indices.toSorted((a, b) => (coords[a] ?? 0) - (coords[b] ?? 0));
    }
  }
  const values = series.map((s) => indices.map((i) => s.values[i] ?? null));
  const unavailable = new Set<number>();
  if (kind === "stacked_bar" || kind === "stacked_percent") {
    for (let i = 0; i < labels.length; i++) {
      const cells = values.map((row) => row[i] ?? null);
      if (kind === "stacked_percent" && cells.some((n) => n !== null && n < 0))
        return null;
      if (
        cells.some((n) => n === null) ||
        (kind === "stacked_percent" && cells.every((n) => n === 0))
      ) {
        unavailable.add(i);
        for (const row of values) row[i] = null;
        continue;
      }
      const parts = cells.filter((n) => n !== null);
      if (kind === "stacked_percent") {
        const max = Math.max(...parts);
        const denom = parts.reduce((sum, n) => sum + n / max, 0);
        for (const row of values) row[i] = ((row[i] ?? 0) / max / denom) * 100;
      } else {
        const positive = parts.reduce((sum, n) => sum + Math.max(0, n), 0);
        const negative = parts.reduce((sum, n) => sum + Math.min(0, n), 0);
        if (!Number.isFinite(positive) || !Number.isFinite(negative))
          return null;
      }
    }
    if (unavailable.size === labels.length) return null;
  }
  return {
    kind,
    xLabel: matrix.xLabel,
    yLabel: kind === "stacked_percent" ? "%" : matrix.yLabel,
    labels: indices.map((i) => labels[i] ?? ""),
    coordinates: positions && indices.map((i) => positions[i] ?? 0),
    series: series.map((s, i) => ({ name: s.name, values: values[i] ?? [] })),
    unavailable: [...unavailable],
  };
}
