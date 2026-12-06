import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import type * as Os from "node:os";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { preProcessFile } from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { candleSource, chartSnapshot } from "@shared/telegram-chart/contract";
import {
  readTelegramChartSnapshot,
  saveTelegramChart,
} from "@shared/telegram-chart/snapshots";
import { createTelegramChartViewer } from "../scripts/telegram-chart-viewer";
import { investorHistogram } from "../web/telegram-chart-viewer/investor-flow.js";
import {
  formatStudyReading,
  lineData,
} from "../web/telegram-chart-viewer/studies.js";
import { centeredBarRange } from "../web/telegram-chart-viewer/viewport.js";

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof Os>()),
  homedir: vi.fn<typeof homedir>(),
}));

const at = "2025-11-25T09:30:00-05:00";
const candle = {
  at,
  open: "5",
  high: "6.25",
  low: "4",
  close: "6",
  volume: "0",
};
const chart = {
  symbol: "NVDA",
  name: "엔비디아",
  unit: "USD" as const,
  interval: "1m" as const,
  timeZone: "America/New_York",
  period: { kind: "dates" as const, from: "2025-11-25", through: "2025-11-25" },
  from: "2025-11-25",
  through: "2025-11-25",
  visibleFrom: at,
  complete: false,
  source: candleSource,
  movingAverages: [20, 5, 5],
  candles: [candle],
};
let sandbox = "";
beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "telegram-chart-viewer-"));
  vi.mocked(homedir).mockReturnValue(sandbox);
});
afterEach(() => rm(sandbox, { recursive: true, force: true }));

describe("Telegram chart snapshots", () => {
  it("publishes only market data and keeps earlier charts immutable", async () => {
    const submission = {
      ...chart,
      privateNote: "internal only",
      source: { ...candleSource, internal: "internal URL" },
      candles: [{ ...candle, internal: "unpublished" }],
    };
    const [id, other] = await Promise.all([
      saveTelegramChart(submission),
      saveTelegramChart({ ...chart, movingAverages: [60], showVolume: true }),
    ]);
    expect(id).not.toBe(other);
    expect(z.uuidv4().safeParse(id).success).toBe(true);
    const dir = join(sandbox, ".local/state/openinstinct/telegram-charts");
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, `${id}.json`))).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).toSorted()).toEqual(
      [`${id}.json`, `${other}.json`].toSorted()
    );
    await expect(readTelegramChartSnapshot(id)).resolves.toEqual({
      ...chart,
      version: 1,
      market: "US",
      movingAverages: [5, 20],
      studies: [],
      showVolume: false,
      visibleFrom: "2025-11-25T14:30:00.000Z",
      candles: [
        {
          at: "2025-11-25T14:30:00.000Z",
          open: 5,
          high: 6.25,
          low: 4,
          close: 6,
          volume: 0,
        },
      ],
    });
    await expect(readTelegramChartSnapshot(other)).resolves.toMatchObject({
      movingAverages: [60],
      showVolume: true,
    });
  });

  it("keeps the volume panel on for older v1 files", async () => {
    const id = randomUUID();
    const dir = join(sandbox, ".local/state/openinstinct/telegram-charts");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, `${id}.json`),
      JSON.stringify({
        ...chart,
        version: 1,
        market: "US",
      })
    );
    await expect(readTelegramChartSnapshot(id)).resolves.toMatchObject({
      movingAverages: [5, 20],
      showVolume: true,
      studies: [],
    });
  });

  it("rejects invalid dates, prices, volume, range and inconsistent times", async () => {
    const badCandles = [
      [{ ...candle, at: "bad date" }],
      [{ ...candle, open: "0" }],
      [{ ...candle, high: "5.50" }],
      [{ ...candle, low: "7" }],
      [{ ...candle, volume: "-1" }],
      [{ ...candle, close: Number.POSITIVE_INFINITY }],
      [candle, { ...candle, at: "2025-11-25T14:30:00Z" }],
    ];
    await Promise.all(
      badCandles.map((candles) =>
        expect(saveTelegramChart({ ...chart, candles })).rejects.toThrow(
          z.ZodError
        )
      )
    );
    await expect(
      saveTelegramChart({ ...chart, visibleFrom: "2025-11-25T15:00:00Z" })
    ).rejects.toThrow(z.ZodError);
    await expect(readTelegramChartSnapshot(randomUUID())).resolves.toBeNull();
  });

  it("only accepts a finite positive number for a reference price", () => {
    const data = { ...chart, version: 1, market: "US" };
    for (const referencePrice of [0, -1, NaN, Infinity, "5.75", null]) {
      expect(chartSnapshot.safeParse({ ...data, referencePrice }).success).toBe(
        false
      );
    }
  });
});

it("serves the issued chart, its data and only the fixed viewer assets", async () => {
  const submission = {
    ...chart,
    referencePrice: 5.75,
    referenceLabel: "private note from chat",
  };
  const id = await saveTelegramChart(submission);
  await using server = createTelegramChartViewer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = z.object({ port: z.int() }).parse(server.address());
  const base = `http://127.0.0.1:${String(port)}`;
  const path = `/telegram/chart/${id}`;
  const page = await fetch(base + path);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(page.headers.get("cache-control")).toContain("no-store");
  const data = await fetch(`${base}${path}/data`);
  const snapshot: unknown = await data.json();
  expect(snapshot).toEqual(await readTelegramChartSnapshot(id));
  expect(snapshot).toMatchObject({
    referencePrice: 5.75,
    movingAverages: [5, 20],
  });
  expect(snapshot).not.toHaveProperty("referenceLabel");
  const study = await fetch(base + path + "/studies/rsi");
  expect(study.status).toBe(200);
  expect(study.headers.get("cache-control")).toContain("no-store");
  expect(await study.json()).toMatchObject({
    type: "rsi",
    parameters: { period: 14 },
    series: [{ points: [] }],
  });
  expect(await readTelegramChartSnapshot(id)).toEqual(snapshot);
  const head = await fetch(`${base}${path}/data`, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(
    data.headers.get("content-length")
  );
  expect(await head.text()).toBe("");
  // Resolve dependencies exactly as the browser does, relative to the public
  // module URL. Never follow a login redirect or accept HTML as JavaScript.
  const visited = new Set<string>();
  async function visitModule(url: URL) {
    if (visited.has(url.href)) return;
    visited.add(url.href);
    expect(url.origin).toBe(base);
    expect(url.pathname).toMatch(/^\/chart-assets\/[^/]+$/u);
    const response = await fetch(url, { redirect: "manual" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/javascript");
    const { importedFiles } = preProcessFile(await response.text());
    await Promise.all(
      importedFiles.map(({ fileName }) => visitModule(new URL(fileName, url)))
    );
  }
  const entry = /<script type="module" src="([^"]+)"/u.exec(
    await page.text()
  )?.[1];
  if (!entry) throw new Error("Missing viewer entry point.");
  await visitModule(new URL(entry, base));
  expect(visited).toContain(base + "/chart-assets/decimal.ts");

  const write = await fetch(`${base}${path}/data`, { method: "POST" });
  expect(write.status).toBe(405);
  expect(write.headers.get("allow")).toBe("GET, HEAD");

  await Promise.all(
    (
      [
        ["bootstrap.js", "text/javascript"],
        ["viewer.js", "text/javascript"],
        ["annotations.js", "text/javascript"],
        ["annotation-callouts.js", "text/javascript"],
        ["picker.js", "text/javascript"],
        ["indicator-catalog.js", "text/javascript"],
        ["study-selection.js", "text/javascript"],
        ["bar-hit.js", "text/javascript"],
        ["viewport.js", "text/javascript"],
        ["history.js", "text/javascript"],
        ["history-studies.js", "text/javascript"],
        ["technical-indicators.ts", "text/javascript"],
        ["investor-flow.js", "text/javascript"],
        ["indicators.js", "text/javascript"],
        ["studies.js", "text/javascript"],
        ["study-overlays.js", "text/javascript"],
        ["viewer.css", "text/css"],
        ["lightweight-charts.js", "text/javascript"],
      ] as const
    ).map(async ([file, mime]) => {
      const asset = await fetch(`${base}/chart-assets/${file}`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain(mime);
      expect(asset.headers.get("cache-control")).toContain("no-store");
    })
  );

  await Promise.all(
    [
      "/",
      "/telegram/chart",
      "/telegram/chart/not-an-id",
      `/telegram/chart/${randomUUID()}`,
      `${path}/extra`,
      `${path}/studies/unknown`,
      `${path}/studies/rsi/more`,
      `/telegram/chart/${randomUUID()}/studies/rsi`,
      "/chart-assets/",
      "/chart-assets/package.json",
      "/telegram/chart-assets/",
      "/telegram/chart-assets/package.json",
      "/api/auth/session",
      "/_next/static",
      "/eve",
    ].map(async (otherPath) => {
      const response = await fetch(base + otherPath);
      expect(response.status).toBe(404);
    })
  );
});

it("centers sparse selections in blank logical space and keeps zoomed selections over real bars", () => {
  expect(centeredBarRange(1, 19)).toEqual({ from: -9, to: 9 });
  expect(centeredBarRange(3, 19)).toEqual({ from: -8, to: 10 });
  expect(centeredBarRange(60, 60)).toEqual({ from: 0, to: 59 });
  expect(centeredBarRange(60, 19, 25)).toEqual({ from: 16, to: 34 });
  expect(centeredBarRange(60, 19, 59)).toEqual({ from: 41, to: 59 });
});

const krw = (reading: string) => reading + "원";

it("formats an annotated component in its own units with the stored precision", () => {
  const lower = {
    pane: "lower" as const,
    parameters: {},
    label: "지표",
    series: [],
  };
  expect(
    formatStudyReading({ ...lower, type: "rsi" }, 42.12345678, krw, "주")
  ).toBe("42.12345678");
  expect(
    formatStudyReading({ ...lower, type: "macd" }, -3.125, krw, "주")
  ).toBe("-3.125원");
  expect(formatStudyReading({ ...lower, type: "roc" }, 2.75, krw, "주")).toBe(
    "2.75%"
  );
  expect(formatStudyReading({ ...lower, type: "obv" }, 109937, krw, "주")).toBe(
    "109,937주"
  );
});

it("keeps isolated line observations without joining nonadjacent visible bars", () => {
  const bars = Array.from({ length: 9 }, (_, i) => ({
    time: `2025-11-${String(i + 1).padStart(2, "0")}`,
  }));
  const points = lineData(
    [
      [0, 100],
      [1, 102],
      [3, 105],
      [6, 110],
      [7, 111],
    ],
    bars
  );
  expect(points.strokes).toEqual([
    { time: "2025-11-01", value: 100 },
    { time: "2025-11-02", value: 102, color: "transparent" },
    { time: "2025-11-07", value: 110 },
    { time: "2025-11-08", value: 111 },
  ]);
  expect(points.isolated).toEqual([{ time: "2025-11-04", value: 105 }]);
});

it("leaves a break between cumulative lines calculated from different starting dates", () => {
  const bars = [1, 2, 3, 4, 5].map((day) => ({
    time: `2025-11-0${String(day)}`,
  }));
  const points = lineData(
    [
      [0, 95],
      [1, 100],
      [2, 115],
      [3, 110],
    ],
    bars,
    2
  );
  expect(points.strokes).toEqual([
    { time: "2025-11-01", value: 95 },
    { time: "2025-11-02", value: 100, color: "transparent" },
    { time: "2025-11-03", value: 115 },
    { time: "2025-11-04", value: 110 },
  ]);
  expect(
    lineData(
      [
        [1, 100],
        [2, 115],
      ],
      bars,
      2
    ).isolated
  ).toHaveLength(2);
});

it("aligns signed investor shares to visible trading days, keeping zero and skipping missing data", () => {
  const dates = [
    "2026-11-23",
    "2026-11-24",
    "2026-11-25",
    "2026-11-26",
    "2026-11-27",
  ];
  const bars = dates.map((date) => ({ time: Date.parse(date) / 1000 }));
  const rows = new Map(
    dates.flatMap((date, index) => {
      // One session missing and another session reported only for a different investor.
      if (index === 1) return [];
      const row = {
        date,
        updatedAt: date + "T18:00:00+09:00",
        publication: "reported" as const,
        foreigner: [300, null, 0, null, -90][index] ?? null,
        institution: 1,
        individual: null,
        otherCorporation: null,
      };
      return [[Date.parse(date) / 1000, row] as const];
    })
  );
  const points = investorHistogram(bars, rows, "foreigner");
  expect(points.map(({ time, value }) => [time, value])).toEqual([
    [bars[0]?.time, 300],
    [bars[2]?.time, 0],
    [bars[4]?.time, -90],
  ]);
  expect(new Set(points.map(({ color }) => color)).size).toBe(3);
});
