import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";

const directory = "web/telegram-chart-viewer";
const assetFiles = new Map([
  [
    "bootstrap.js",
    { path: join(directory, "bootstrap.js"), type: "text/javascript" },
  ],
  [
    "annotation-callouts.js",
    {
      path: join(directory, "annotation-callouts.js"),
      type: "text/javascript",
    },
  ],
  [
    "annotations.js",
    { path: join(directory, "annotations.js"), type: "text/javascript" },
  ],
  [
    "picker.js",
    { path: join(directory, "picker.js"), type: "text/javascript" },
  ],
  [
    "indicator-catalog.js",
    { path: join(directory, "indicator-catalog.js"), type: "text/javascript" },
  ],
  [
    "study-selection.js",
    { path: join(directory, "study-selection.js"), type: "text/javascript" },
  ],
  [
    "indicators.js",
    { path: join(directory, "indicators.js"), type: "text/javascript" },
  ],
  [
    "investor-flow.js",
    { path: join(directory, "investor-flow.js"), type: "text/javascript" },
  ],
  [
    "studies.js",
    { path: join(directory, "studies.js"), type: "text/javascript" },
  ],
  [
    "study-overlays.js",
    { path: join(directory, "study-overlays.js"), type: "text/javascript" },
  ],
  [
    "bar-hit.js",
    { path: join(directory, "bar-hit.js"), type: "text/javascript" },
  ],
  [
    "viewport.js",
    { path: join(directory, "viewport.js"), type: "text/javascript" },
  ],
  [
    "history.js",
    { path: join(directory, "history.js"), type: "text/javascript" },
  ],
  [
    "history-studies.js",
    {
      path: "shared/telegram-chart/study-calculation.ts",
      type: "text/javascript",
    },
  ],
  [
    "decimal.ts",
    { path: "shared/market-data/decimal.ts", type: "text/javascript" },
  ],
  [
    "technical-indicators.ts",
    {
      path: "shared/telegram-chart/technical-indicators.ts",
      type: "text/javascript",
    },
  ],
  [
    "viewer.js",
    { path: join(directory, "viewer.js"), type: "text/javascript" },
  ],
  ["viewer.css", { path: join(directory, "viewer.css"), type: "text/css" }],
  [
    "lightweight-charts.js",
    {
      path: "node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js",
      type: "text/javascript",
    },
  ],
]);

export const chartViewerTraceFiles = Array.from(
  assetFiles.values(),
  ({ path }) => `./${path}`
);

export function readChartViewerPage(projectRoot = process.cwd()) {
  return readFile(join(projectRoot, directory, "index.html"), "utf8");
}

export async function readChartViewerAsset(
  name: string,
  projectRoot = process.cwd()
) {
  const asset = assetFiles.get(name);
  if (!asset) return null;
  let source = await readFile(join(projectRoot, asset.path), "utf8");
  // The public module namespace is flat; the shared server modules live in two directories.
  if (name === "technical-indicators.ts")
    source = source.replaceAll("../market-data/decimal.ts", "./decimal.ts");
  return {
    body: asset.path.endsWith(".ts") ? stripTypeScriptTypes(source) : source,
    type: asset.type,
  };
}

export const chartViewerHeaders = {
  "cache-control": "private, no-store",
  "content-security-policy": [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; "),
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow, noarchive",
};
