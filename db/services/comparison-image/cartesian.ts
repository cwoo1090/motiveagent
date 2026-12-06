import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { Page } from "playwright-core";
import type { Chart, ChartConfiguration } from "chart.js";
import type { comparisonPlot } from "@shared/chat/comparison-image/plot";

type Plot = NonNullable<ReturnType<typeof comparisonPlot>>;
declare global {
  interface Window {
    Chart: typeof Chart;
  }
}

let library: Promise<{ source: string; hash: string }> | undefined;
export async function chartLibrary() {
  const require = createRequire(join(process.cwd(), "package.json"));
  library ??= readFile(
    join(dirname(require.resolve("chart.js")), "chart.umd.min.js"),
    "utf8"
  ).then((source) => ({
    source,
    hash: createHash("sha256").update(source).digest("base64"),
  }));
  try {
    return await library;
  } catch (error) {
    library = undefined;
    throw error;
  }
}

const accent = "#007aff";
const neutral = ["#373b40", "#767c83", "#a6abb0", "#545b61", "#c2c6ca"];
const dashes = [[], [7, 3], [2, 3], [9, 3, 2, 3], [4, 4]];
function seriesColor(
  index: number,
  focus: string | undefined,
  names: string[]
) {
  const selected = focus ? names.indexOf(focus) : 0;
  if (index === selected) return accent;
  const neutralIndex = selected >= 0 && index > selected ? index - 1 : index;
  return neutral[neutralIndex] ?? "#555";
}

const axis = (title: string) => ({
  title: { display: Boolean(title), text: title, color: "#444" },
  grid: { color: "#e7e7e7" },
  ticks: { color: "#555", maxTicksLimit: 6 },
  border: { display: false },
});

function chartConfig(plot: Plot, focus?: string) {
  const horizontal = plot.kind !== "line" && plot.kind !== "scatter";
  const stacked =
    plot.kind === "stacked_bar" || plot.kind === "stacked_percent";
  const names =
    plot.kind === "scatter"
      ? [...new Set(plot.points.map((p) => p.group))]
      : plot.series.map((s) => s.name);
  const valueAxis = {
    ...axis(plot.yLabel),
    type: "linear" as const,
    stacked,
    beginAtZero: horizontal,
    ...(plot.kind === "stacked_percent" && { min: 0, max: 100 }),
  };
  const categoryAxis = {
    ...axis(plot.xLabel),
    type:
      plot.kind === "scatter" || (plot.kind === "line" && plot.coordinates)
        ? ("linear" as const)
        : ("category" as const),
    stacked,
    grid: { display: plot.kind === "scatter" },
    ticks: {
      color: "#333",
      autoSkip: !horizontal,
      maxRotation: 0,
      maxTicksLimit: horizontal ? 20 : 6,
    },
  };
  const options = {
    responsive: false,
    animation: false as const,
    devicePixelRatio: 2,
    locale: "ko-KR",
    indexAxis: horizontal ? ("y" as const) : ("x" as const),
    layout: { padding: { top: 8, right: 12 } },
    plugins: { legend: { display: false }, tooltip: { enabled: false } },
    scales: {
      x: horizontal ? valueAxis : categoryAxis,
      y: horizontal ? categoryAxis : valueAxis,
    },
  };
  if (plot.kind === "scatter") {
    return {
      type: "scatter" as const,
      options,
      data: {
        datasets: names.map((name, i) => {
          const points = plot.points.filter((p) => p.group === name);
          return {
            label: name,
            data: points.map((p) => ({ x: p.x, y: p.y })),
            pointRadius: points.map((p) => (p.label === focus ? 6 : 4.5)),
            backgroundColor: points.map((p) =>
              p.label === focus ? accent : seriesColor(i, focus, names)
            ),
            pointStyle: (
              ["circle", "rect", "triangle", "rectRot", "crossRot"] as const
            )[i],
            borderWidth: 1,
          };
        }),
      },
    };
  }
  const labels = plot.labels.map((label, i) =>
    plot.unavailable.includes(i) ? label + " —" : label
  );
  return {
    type: plot.kind === "line" ? ("line" as const) : ("bar" as const),
    options,
    data: {
      labels,
      datasets: plot.series.map((s, i) => {
        const color = seriesColor(i, focus, names);
        const borders = plot.labels.map((label) =>
          label === focus ? accent : color
        );
        if (plot.kind === "line") {
          const coordinates = plot.coordinates;
          return {
            label: s.name,
            data: coordinates
              ? s.values.map((y, j) => ({ x: coordinates[j] ?? 0, y }))
              : s.values,
            borderColor: color,
            backgroundColor: color,
            borderWidth: 2.5,
            borderDash: dashes[i],
            tension: 0,
            spanGaps: false,
            pointBackgroundColor: borders,
            pointRadius: plot.labels.map((label) =>
              label === focus ? 5 : 2.5
            ),
            fill: false,
          };
        }
        return {
          label: s.name,
          data: s.values,
          backgroundColor: color,
          borderColor: borders,
          borderWidth: plot.labels.map((label) => (label === focus ? 2 : 0)),
          borderSkipped: false as const,
          maxBarThickness: 22,
          categoryPercentage: 0.76,
          barPercentage: 0.86,
        };
      }),
    },
  };
}

// Keep Chart.js tick arithmetic finite for large or tiny magnitudes. Axis titles
// carry the multiplier; categorical line ticks keep their original X labels.
function axisScale(values: (number | null)[]) {
  const largest = Math.max(...values.map((n) => Math.abs(n ?? 0)));
  const exponent = largest === 0 ? 0 : Math.floor(Math.log10(largest));
  return Math.abs(exponent) >= 100 ? Math.max(-323, exponent) : 0;
}

function scaleForCanvas(plot: Plot): Plot {
  const xExponent = axisScale(
    plot.kind === "scatter"
      ? plot.points.map((p) => p.x)
      : (plot.coordinates ?? [])
  );
  const yExponent = axisScale(
    plot.kind === "scatter"
      ? plot.points.map((p) => p.y)
      : plot.series.flatMap((s) => s.values)
  );
  if (!xExponent && !yExponent) return plot;
  const xFactor = 10 ** xExponent,
    yFactor = 10 ** yExponent;
  const yLabel = yExponent
    ? plot.yLabel + " ×10^" + String(yExponent)
    : plot.yLabel;
  if (plot.kind === "scatter")
    return {
      ...plot,
      yLabel,
      xLabel: xExponent
        ? plot.xLabel + " ×10^" + String(xExponent)
        : plot.xLabel,
      points: plot.points.map((p) =>
        Object.assign({}, p, { x: p.x / xFactor, y: p.y / yFactor })
      ),
    };
  return {
    ...plot,
    yLabel,
    coordinates: plot.coordinates?.map((n) => n / xFactor),
    series: plot.series.map((s) => ({
      name: s.name,
      values: s.values.map((n) => (n === null ? null : n / yFactor)),
    })),
  };
}

function chartDrawing(plot: Plot, focus?: string) {
  const scaled = scaleForCanvas(plot);
  const chart = chartConfig(scaled, focus);
  const names = chart.data.datasets.map((d) => d.label);
  const legend =
    names.length > 1
      ? names.map((name, i) => ({
          name,
          color: seriesColor(i, focus, names),
          dash: plot.kind === "line" ? dashes[i] : undefined,
        }))
      : [];
  const ticks =
    scaled.kind === "line" && scaled.coordinates
      ? scaled.coordinates.map((value, i) => ({
          value,
          label: scaled.labels[i] ?? "",
        }))
      : undefined;
  const points =
    plot.kind === "scatter"
      ? names.map((name) =>
          plot.points
            .filter((p) => p.group === name)
            .map((p) => ({ label: p.label, x: p.x, y: p.y }))
        )
      : undefined;
  const height =
    plot.kind === "line" || plot.kind === "scatter"
      ? 246
      : 65 +
        plot.labels.length *
          (plot.kind === "grouped_bar"
            ? Math.max(30, plot.series.length * 13)
            : 29);
  const zeros =
    plot.kind === "grouped_bar"
      ? plot.series.flatMap((s, i) =>
          s.values.flatMap((n, j) =>
            n === 0
              ? [{ series: i, row: j, color: seriesColor(i, focus, names) }]
              : []
          )
        )
      : [];
  const segments =
    plot.kind === "stacked_percent"
      ? plot.series.map((s) =>
          s.values.map((n) =>
            n == null
              ? null
              : {
                  value: n,
                  label:
                    n.toLocaleString("ko-KR", { maximumFractionDigits: 1 }) +
                    "%",
                }
          )
        )
      : undefined;
  return {
    settings: chart,
    legend,
    ticks,
    points,
    height,
    focus,
    zeros,
    segments,
  };
}

// This function is serialized by Playwright; all of its inputs are plain data.
function drawCanvas({
  settings,
  legend,
  ticks,
  points,
  height,
  focus,
  zeros,
  segments,
}: ReturnType<typeof chartDrawing>) {
  const canvas = document.querySelector("canvas");
  const key = document.querySelector(".legend");
  if (!canvas || !key) throw new Error("Comparison canvas is missing");
  for (const item of legend) {
    const entry = document.createElement("span"),
      swatch = document.createElement("i");
    swatch.style.backgroundColor = item.color;
    if (item.dash?.length)
      swatch.style.backgroundImage =
        "repeating-linear-gradient(to right,transparent 0 5px,white 5px 7px)";
    entry.append(swatch, document.createTextNode(item.name));
    key.append(entry);
  }
  canvas.width =
    Math.floor(document.querySelector("main")?.clientWidth ?? 480) - 32;
  canvas.height = height;
  window.Chart.defaults.font.family =
    '"NanumGothic","Apple SD Gothic Neo",sans-serif';
  window.Chart.defaults.font.size = 12;
  const config: ChartConfiguration<"line" | "bar" | "scatter"> = settings;
  const x = config.options?.scales?.x;
  if (x && ticks && x.type === "linear") {
    x.min = ticks[0]?.value;
    x.max = ticks.at(-1)?.value;
    x.afterBuildTicks = (scale) => {
      const step = Math.max(1, Math.ceil((ticks.length - 1) / 4));
      scale.ticks = ticks
        .filter((_, i) => i % step === 0 || i === ticks.length - 1)
        .map((t) => ({ value: t.value }));
    };
    x.ticks = {
      ...x.ticks,
      callback: (value) => ticks.find((t) => t.value === value)?.label ?? "",
    };
  }
  const graph = new window.Chart(canvas, config);
  if (zeros.length) {
    const ctx = graph.ctx;
    for (const zero of zeros) {
      const mark = graph.getDatasetMeta(zero.series).data[zero.row];
      if (!mark) continue;
      ctx.beginPath();
      ctx.arc(mark.x, mark.y, 2.5, 0, Math.PI * 2);
      ctx.fillStyle = "white";
      ctx.strokeStyle = zero.color;
      ctx.fill();
      ctx.stroke();
    }
  }
  if (segments) {
    const ctx = graph.ctx,
      scale = graph.scales.x;
    if (scale) {
      ctx.save();
      ctx.font = '11px "NanumGothic","Apple SD Gothic Neo",sans-serif';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const [i, series] of segments.entries()) {
        ctx.fillStyle = ["#373b40", "#545b61"].includes(legend[i]?.color ?? "")
          ? "#fff"
          : "#111";
        for (const [j, segment] of series.entries()) {
          const mark = graph.getDatasetMeta(i).data[j];
          if (!segment || !mark) continue;
          const width =
            scale.getPixelForValue(segment.value) - scale.getPixelForValue(0);
          if (width >= ctx.measureText(segment.label).width + 10)
            ctx.fillText(segment.label, mark.x - width / 2, mark.y);
        }
      }
      ctx.restore();
    }
  }
  if (!points) return;
  const entries = points
    .flatMap((group, i) =>
      group.flatMap((p, j) => {
        const point = graph.getDatasetMeta(i).data[j];
        return point && p.label ? [{ ...p, px: point.x, py: point.y }] : [];
      })
    )
    .toSorted((a, b) => Number(b.label === focus) - Number(a.label === focus));
  const ctx = graph.ctx,
    area = graph.chartArea;
  ctx.font = '12px "NanumGothic","Apple SD Gothic Neo",sans-serif';
  ctx.textBaseline = "middle";
  const boxes = entries.map((p) => ({
    left: p.px - 5,
    right: p.px + 5,
    top: p.py - 5,
    bottom: p.py + 5,
  }));
  for (const p of entries) {
    const width = ctx.measureText(p.label).width;
    const candidates = [
      [p.px + 8, p.py - 9],
      [p.px - width - 8, p.py - 9],
      [p.px + 8, p.py + 10],
      [p.px - width - 8, p.py + 10],
    ];
    const pos = candidates.find(
      ([left = 0, cy = 0]) =>
        left >= area.left &&
        left + width <= area.right &&
        cy - 7 >= 0 &&
        cy + 7 <= area.bottom &&
        boxes.every(
          (b) =>
            left + width + 2 < b.left ||
            left > b.right + 2 ||
            cy + 7 < b.top ||
            cy - 7 > b.bottom
        )
    );
    if (pos) {
      const [left = 0, cy = 0] = pos;
      ctx.fillStyle = p.label === focus ? "#005fbf" : "#333";
      ctx.fillText(p.label, left, cy);
      boxes.push({
        left,
        right: left + width,
        top: cy - 7,
        bottom: cy + 7,
      });
    } else {
      const row = document.createElement("span");
      row.textContent = p.label + " (" + String(p.x) + ", " + String(p.y) + ")";
      document.querySelector(".point-key")?.append(row);
    }
  }
}

export async function paintComparisonPlot(
  page: Page,
  plot: Plot,
  focus?: string
) {
  await page.evaluate(drawCanvas, chartDrawing(plot, focus));
}
