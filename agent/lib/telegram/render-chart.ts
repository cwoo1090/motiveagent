import { chartBrowserLaunchOptions } from "@shared/chat/chart-browser";
import type { PriceChartSnapshot } from "@shared/telegram-chart/contract";
import { readTelegramPilotEnv } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";
import {
  chartViewerHeaders,
  readChartViewerAsset,
  readChartViewerPage,
} from "@shared/telegram-chart/viewer-resources";

const localOrigin = "https://chart-preview.invalid";
async function viewerAsset(
  path: string,
  name: string | undefined,
  signal: AbortSignal
) {
  try {
    return name
      ? await readChartViewerAsset(name)
      : { body: await readChartViewerPage(), type: "text/html" };
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
    const origin =
      readTelegramPilotEnv().TELEGRAM_MINI_APP_ORIGIN ?? applicationOrigin();
    const response = await fetch(new URL(path, origin), {
      signal,
      redirect: "error",
      credentials: "omit",
    });
    return response.ok
      ? {
          body: await response.text(),
          type: response.headers.get("content-type") ?? "text/plain",
        }
      : null;
  }
}

// The browser sees a private, in-memory copy of the regular viewer route. Only
// the public HTML/modules may need to be fetched from the app on hosted workers
// where the viewer's files live in separate Next.js functions.
export async function renderChartPreview(
  chartId: string,
  snapshot: PriceChartSnapshot,
  signal: AbortSignal
) {
  const path = "/telegram/chart/" + chartId;
  const { chromium } = await import("playwright-core");
  const options = await chartBrowserLaunchOptions();
  signal.throwIfAborted();
  const browser = await chromium.launch({
    ...options,
    headless: true,
    timeout: 8000,
  });
  const close = () => browser.close().catch(() => undefined);
  const abort = () => {
    void close();
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const page = await browser.newPage({
      viewport: { width: 480, height: 740 },
      deviceScaleFactor: 2,
      locale: "ko-KR",
      timezoneId: snapshot.timeZone,
      serviceWorkers: "block",
      reducedMotion: "reduce",
    });
    page.setDefaultTimeout(6_000);
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== localOrigin || route.request().method() !== "GET")
        return route.abort();
      if (url.pathname === path + "/data")
        return route.fulfill({ json: snapshot });
      const shell = url.pathname === path;
      const name = /^\/chart-assets\/([a-z0-9.-]+)$/u.exec(url.pathname)?.[1];
      if (!shell && !name) return route.abort();
      const asset = await viewerAsset(url.pathname, name, signal).catch(
        () => null
      );
      if (!asset) return route.abort();
      return route.fulfill({
        body: asset.body,
        contentType: asset.type,
        headers: chartViewerHeaders,
      });
    });
    await page.goto(localOrigin + path, { waitUntil: "domcontentloaded" });
    // The viewer hides this status after installing studies, annotations and viewport.
    await page
      .locator("#snapshot canvas")
      .first()
      .waitFor({ state: "visible" });
    await page.locator("#status").waitFor({ state: "hidden" });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      });
    });
    return await page.locator("main").screenshot({
      type: "png",
      animations: "disabled",
      style: "#chart-tools { visibility: hidden; }",
    });
  } finally {
    signal.removeEventListener("abort", abort);
    await close();
  }
}
