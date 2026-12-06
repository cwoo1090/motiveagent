import { z } from "zod";
import type { ToolContext } from "eve/tools";
import { datasetId } from "@agent/lib/python-analysis/dataset-id";
import {
  marketDate,
  tossMarketQuoteConfigured,
} from "@shared/market-data/toss";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import { lastBarClosed } from "@shared/telegram-chart/studies";
import { candleFile } from "./analysis-data";
import { readMarketCandles } from "./candles";

export const dailyPricesInput = z.strictObject({
  instruments: z.array(z.string().trim().min(1).max(100)).min(1).max(4),
  from: z.iso.date(),
  through: z.iso.date(),
});

function unavailable(message: string) {
  return { status: "error" as const, message };
}

export async function readDailyPriceFiles(
  request: z.infer<typeof dailyPricesInput>,
  execution: ToolContext
) {
  if (!tossMarketQuoteConfigured)
    return unavailable("Market data is not configured.");
  if (request.from > request.through)
    return unavailable("The start date must be on or before the end date.");
  // Validate every symbol and its exchange's current date before starting any I/O.
  const instruments = [];
  const known = new Set<string>();
  const now = new Date();
  for (const query of request.instruments) {
    const item = resolveMarketInstrument(query);
    if (item.status !== "resolved")
      return unavailable(
        `Cannot identify a single instrument for "${query}". Use a verified ticker or the normal market lookup.`
      );
    if (known.has(item.symbol))
      return unavailable(
        `Duplicate instrument: ${item.symbol}. Give each instrument once in input file order.`
      );
    if (request.through >= marketDate(item.market, now))
      return unavailable(
        `Use a past end date in ${item.market} for closed daily bars. For today's data use the normal market lookup.`
      );
    known.add(item.symbol);
    instruments.push(item);
  }
  const period = {
    kind: "dates" as const,
    from: request.from,
    through: request.through,
  };
  execution.abortSignal.throwIfAborted();
  const reads = await Promise.all(
    instruments.map((instrument) =>
      readMarketCandles(
        { query: instrument.symbol, interval: "1d", period },
        execution.abortSignal
      )
    )
  );
  execution.abortSignal.throwIfAborted();
  const files = [];
  for (const [i, data] of reads.entries()) {
    const instrument = instruments[i];
    if (!instrument || data.status !== "available")
      return unavailable(
        `Daily prices for "${request.instruments[i] ?? "requested instrument"}": ${data.status}. Inspect the requested instrument and range with get_market_candles.`
      );
    if (
      !data.complete ||
      data.symbol !== instrument.symbol ||
      data.unit !== instrument.unit ||
      data.from !== period.from ||
      data.through !== period.through ||
      data.interval !== "1d"
    )
      return unavailable(
        `Incomplete or unavailable daily bars for "${request.instruments[i] ?? "requested instrument"}". Check the requested period or inspect it with get_market_candles.`
      );
    if (
      lastBarClosed(data.lastAt, {
        interval: "1d",
        timeZone: data.timeZone,
        observedAt: Date.parse(data.observedAt),
      }) !== true
    )
      return unavailable(
        `The final bar for ${instrument.symbol} has no verified close.`
      );
    const dates = data.candles.map((bar) =>
      marketDate(instrument.market, new Date(bar.at))
    );
    const firstDate = dates[0],
      lastDate = dates.at(-1);
    if (
      !firstDate ||
      !lastDate ||
      firstDate < period.from ||
      lastDate > period.through ||
      new Set(dates).size !== dates.length
    )
      return unavailable(
        `The daily dates for ${instrument.symbol} are incomplete or ambiguous.`
      );
    const file = candleFile(
      datasetId(execution.session.id, execution.callId, instrument.symbol),
      data
    );
    files.push({
      ...file,
      source: {
        ...file.source,
        dailyPrices: {
          symbol: data.symbol,
          unit: data.unit,
          timeZone: data.timeZone,
          from: period.from,
          through: period.through,
          firstDate,
          lastDate,
          count: data.count,
        },
      },
    });
  }
  return { status: "ok" as const, files };
}
