import type { PriceChartSnapshot } from "@shared/telegram-chart/contract";
import { candleBar } from "@shared/telegram-chart/contract";
import type { ChartHistoryPage } from "@shared/telegram-chart/history";
import { tossCandlePage } from "@shared/market-data/candles";
import {
  chartFlowRow,
  readInvestorFlow,
} from "@shared/market-data/investor-flow";
import { marketDate, readTossCandlePage } from "@shared/market-data/toss";

const day = 86_400_000;

function timeKey(snapshot: PriceChartSnapshot, instant: string) {
  return snapshot.interval === "1d"
    ? marketDate(snapshot.market, new Date(instant))
    : instant.slice(0, 19);
}

async function olderPrices(
  snapshot: PriceChartSnapshot,
  before: string,
  signal: AbortSignal,
  limit: number
) {
  const boundary = timeKey(snapshot, before);
  const saved = snapshot.candles
    .filter((entry) => timeKey(snapshot, entry.at) < boundary)
    .slice(-limit);
  if (saved.length) return { candles: saved, nextBefore: saved[0]?.at ?? null };

  // The provider's before is inclusive. The viewer's cursor is exclusive.
  // A same-session daily bar can have a different wall-clock timestamp.
  let cursor = new Date(Date.parse(before) - 1).toISOString();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  for (let page = 0; page < 3; page++) {
    // An overlap-only upstream page can supply a new cursor without a new bar.
    // oxlint-disable-next-line eslint/no-await-in-loop
    const { result } = await readTossCandlePage(
      snapshot,
      { interval: snapshot.interval, count: limit + 1, before: cursor },
      tossCandlePage,
      timeout
    );
    const byTime = new Map<string, PriceChartSnapshot["candles"][number]>();
    for (const bar of result.candles) {
      if (snapshot.unit !== "POINTS" && bar.currency !== snapshot.unit)
        throw new Error("Unexpected candle currency.");
      const candle = candleBar.parse({
        at: bar.timestamp,
        open: bar.openPrice,
        high: bar.highPrice,
        low: bar.lowPrice,
        close: bar.closePrice,
        volume: bar.volume,
      });
      const key = timeKey(snapshot, candle.at);
      if (key < boundary && !byTime.has(key)) byTime.set(key, candle);
    }
    const ordered = [...byTime.values()].toSorted((a, b) =>
      a.at.localeCompare(b.at)
    );
    const candles = ordered.slice(-limit);
    const first = candles[0];
    if (first)
      return {
        candles,
        nextBefore:
          ordered.length > limit || result.nextBefore ? first.at : null,
      };
    if (!result.nextBefore) return { candles, nextBefore: null };
    if (Date.parse(result.nextBefore) >= Date.parse(cursor)) break;
    cursor = result.nextBefore;
  }
  throw new Error("Candle history did not advance.");
}

async function previousFlow(
  snapshot: PriceChartSnapshot,
  candles: PriceChartSnapshot["candles"],
  signal: AbortSignal
): Promise<Pick<ChartHistoryPage, "investorFlowRows" | "flowStatus">> {
  const investors = snapshot.investorFlow?.investors;
  if (!investors || !candles.length)
    return { investorFlowRows: [], flowStatus: null };
  const dates = candles.map(({ at }) => marketDate("KR", new Date(at)));
  const visible = new Set(dates);
  // A prolonged trading halt can span more than one allowed 366-day request.
  const windows: { from: string; through: string }[] = [];
  for (const date of dates) {
    const last = windows.at(-1);
    if (last && Date.parse(date) - Date.parse(last.from) < 366 * day)
      last.through = date;
    else windows.push({ from: date, through: date });
  }
  const rows: ChartHistoryPage["investorFlowRows"] = [];
  let interrupted = false;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  for (const range of windows) {
    try {
      // Keep sparse-history requests sequential under one shared deadline.
      // oxlint-disable-next-line eslint/no-await-in-loop
      const flow = await readInvestorFlow(
        { query: snapshot.symbol, ...range },
        timeout
      );
      if (flow.status === "available") {
        rows.push(
          ...flow.records
            .filter((row) => visible.has(row.date))
            .map(chartFlowRow)
        );
        interrupted ||= !flow.complete;
      } else if (flow.status !== "no_data") interrupted = true;
    } catch {
      signal.throwIfAborted();
      interrupted = true;
      break;
    }
  }
  const complete =
    rows.length === dates.length &&
    rows.every((row) => investors.every((group) => row[group] !== null));
  return {
    investorFlowRows: rows,
    flowStatus: complete ? "complete" : interrupted ? "unavailable" : "partial",
  };
}

export async function readChartHistory(
  snapshot: PriceChartSnapshot,
  before: string,
  signal: AbortSignal,
  warmup = 0
): Promise<ChartHistoryPage> {
  const visibleCount = snapshot.interval === "1d" ? 60 : 120;
  // The gateway accepts up to 200 candles, including its overlap bar.
  const maxBatch = 199;
  const page = await olderPrices(
    snapshot,
    before,
    signal,
    Math.min(maxBatch, visibleCount + warmup)
  );
  const candles = page.candles.slice(-visibleCount);
  const earlier = page.candles.slice(0, page.candles.length - candles.length);
  const nextBefore = earlier.length
    ? (candles[0]?.at ?? null)
    : page.nextBefore;
  async function seedHistory() {
    let cursor = page.nextBefore;
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    // The long SMA/EMA window can span several upstream pages. Bound work
    // even when an upstream cursor yields just one candle at a time.
    for (let i = 0; i < 8 && cursor && earlier.length < warmup; i++) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop
        const older = await olderPrices(
          snapshot,
          cursor,
          timeout,
          Math.min(maxBatch, warmup - earlier.length)
        );
        earlier.unshift(...older.candles);
        cursor = older.nextBefore;
      } catch {
        signal.throwIfAborted();
        // A failed seed request must not discard a valid candle page. With
        // too few inputs the indicator engine omits unseeded observations.
        break;
      }
    }
    return {
      warmupCandles: earlier,
      ...(cursor &&
        earlier.length < warmup && { warmupUnavailable: true as const }),
    };
  }
  const [flow, seeds] = await Promise.all([
    previousFlow(snapshot, candles, signal),
    warmup ? seedHistory() : undefined,
  ]);
  return {
    candles,
    nextBefore,
    ...flow,
    ...seeds,
  };
}
