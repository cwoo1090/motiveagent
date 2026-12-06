import { chartLibrary, paintComparisonPlot } from "./cartesian";
import { comparisonPlot } from "@shared/chat/comparison-image/plot";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  comparisonImage,
  barColumns,
  measuredValue,
  type ComparisonImage,
} from "@shared/chat/comparison-image/contract";
import {
  claimComparisonRender,
  finishComparisonRender,
} from "@db/services/comparison-images";
import { chartBrowserLaunchOptions } from "@shared/chat/chart-browser";

const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const display = (v: string | number | null | undefined) =>
  escape(v == null ? "—" : String(v));

function bars(spec: ComparisonImage) {
  const { data, focus } = spec;
  const { category, value: idx } = barColumns(spec);
  const values = data.rows.map((row) => measuredValue(row[idx]));
  // Normalize first so even opposite-signed finite values cannot overflow the domain.
  const extent = Math.max(...values.map((n) => Math.abs(n ?? 0))) || 1;
  const scaled = values.map((n) => (n === null ? null : n / extent));
  const low = Math.min(0, ...scaled.map((n) => n ?? 0)),
    high = Math.max(0, ...scaled.map((n) => n ?? 0));
  const position = (n: number) => (100 * (n - low)) / (high - low || 1);
  return (
    "<p>" +
    display(data.columns[idx]) +
    "</p>" +
    data.rows
      .map((row, i) => {
        const n = scaled[i];
        const zero = position(0);
        const line =
          n == null
            ? ""
            : n === 0
              ? `<i class="dot" style="left:${String(zero)}%"></i>`
              : `<i class="bar" style="left:${String(Math.min(zero, position(n)))}%;width:${String(Math.abs(position(n) - zero))}%"></i>`;
        return `<div class="row${String(row[category]) === focus ? " focus" : ""}"><b>${display(row[category])}</b><span class="track"><i class="axis" style="left:${String(zero)}%"></i>${line}</span><span class="value">${display(row[idx])}</span></div>`;
      })
      .join("")
  );
}

function grid({ data, focus }: ComparisonImage) {
  return `<table><thead><tr>${data.columns.map((c) => `<th>${display(c)}</th>`).join("")}</tr></thead><tbody>${data.rows
    .map(
      (row) =>
        `<tr class="${String(row[0]) === focus ? "focus" : ""}">${row.map((v) => `<td>${display(v)}</td>`).join("")}</tr>`
    )
    .join("")}</tbody></table>`;
}

async function renderPng(spec: ComparisonImage) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    ...(await chartBrowserLaunchOptions()),
    headless: true,
    timeout: 8000,
  });
  const deadline = AbortSignal.timeout(20_000);
  const stop = () => {
    void browser.close().catch(() => undefined);
  };
  deadline.addEventListener("abort", stop, { once: true });
  try {
    const plot = comparisonPlot(spec);
    const library = plot ? await chartLibrary() : undefined;
    const width =
      spec.kind === "table"
        ? Math.min(760, Math.max(360, spec.data.columns.length * 116))
        : plot
          ? 480
          : 400;
    const page = await browser.newPage({
      viewport: { width, height: 600 },
      deviceScaleFactor: 2,
      javaScriptEnabled: Boolean(plot),
      locale: "ko-KR",
    });
    page.setDefaultTimeout(6000);
    let content: string;
    if (plot) {
      const footnote =
        plot.kind === "scatter"
          ? plot.omitted
            ? "좌표 확인 " +
              String(plot.points.length) +
              " / " +
              String(spec.data.rows.length)
            : ""
          : plot.unavailable.length
            ? "— 합계 산출 불가"
            : "";
      content =
        '<div class="legend"></div><canvas></canvas><div class="point-key"></div>' +
        (footnote ? '<p class="foot">' + footnote + "</p>" : "");
    } else {
      content = spec.kind === "bar" ? bars(spec) : grid(spec);
    }
    await page.setContent(
      `<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'${library ? "; script-src 'sha256-" + library.hash + "'" : ""}"><style>
    *{box-sizing:border-box}body{margin:0;background:white;color:#222;font:15px/1.45 "NanumGothic","Apple SD Gothic Neo",sans-serif}main{padding:16px}
    h1{font-size:20px;line-height:1.35;margin:0 0 10px}p{color:#555;margin:0 0 10px}h1,p,b,th,td,.value{overflow-wrap:anywhere}
    .row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr) minmax(0,.9fr);gap:9px;align-items:center;min-height:33px}
    .track{position:relative;height:28px}.axis,.bar,.dot{position:absolute}.axis{height:100%;border-left:1px solid #aaa}.bar{top:9px;height:10px;background:#999;border-radius:2px}
    .focus .bar,.focus .dot{background:#007aff}.dot{width:5px;height:5px;top:12px;border-radius:50%;background:#666;transform:translateX(-50%)}
    .value{text-align:right;font-variant-numeric:tabular-nums}table{width:100%;table-layout:fixed;border-collapse:collapse}th,td{padding:7px 3px;text-align:right;border-bottom:1px solid #eee;font-variant-numeric:tabular-nums}th:first-child,td:first-child{text-align:left}.focus td:first-child{color:#0064d3}th{border-color:#aaa}
    canvas{display:block}.legend,.point-key{display:flex;flex-wrap:wrap;gap:4px 14px;color:#414141;font-size:12px}.legend span,.point-key span{max-width:100%;overflow-wrap:anywhere}.legend i{display:inline-block;width:14px;height:4px;margin-right:5px;vertical-align:middle}.foot{font-size:12px;color:#555;margin:4px 0 0}
    </style><main><h1>${escape(spec.title)}</h1>${content}</main>`,
      { timeout: 5000 }
    );
    if (plot && library) {
      await page.addScriptTag({ content: library.source });
      await paintComparisonPlot(page, plot, spec.focus);
    }
    return await page
      .locator("main")
      .screenshot({ type: "png", timeout: 8000 });
  } finally {
    deadline.removeEventListener("abort", stop);
    await browser.close();
  }
}

async function renderClaimedImage(scope: AccessScope, id: string) {
  const claim = await claimComparisonRender(scope, id);
  if (!claim?.lease) return;
  try {
    const png = await renderPng(comparisonImage.parse(claim.spec));
    await finishComparisonRender(scope, id, claim.lease, png);
  } catch (error) {
    await finishComparisonRender(scope, id, claim.lease, null);
    throw error;
  }
}

// Do not let a burst of image requests launch competing Chromium processes on
// the same app instance. The database lease coordinates separate instances.
let nextRender = Promise.resolve();
const pending = new Map<string, Promise<void>>();
export function renderComparisonImage(scope: AccessScope, id: string) {
  const key = JSON.stringify([scope.workspaceId, scope.userId, id]);
  const existing = pending.get(key);
  if (existing) return existing;
  const job = nextRender
    .then(() => renderClaimedImage(scope, id))
    .finally(() => {
      pending.delete(key);
    });
  pending.set(key, job);
  nextRender = job.catch(() => {
    /* A failed image releases the next render. */
  });
  return job;
}
