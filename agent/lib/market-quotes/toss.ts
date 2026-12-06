import { z } from "zod";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import {
  marketDate,
  readToss,
  readTossCandlePage,
  tossCandleClose,
  type MarketInstrument,
} from "@shared/market-data/toss";
export { tossMarketQuoteConfigured } from "@shared/market-data/toss";

const quotes = z.object({
  result: z.array(
    z.object({
      symbol: z.string(),
      currency: z.string().optional(),
      lastPrice: tossCandleClose.shape.closePrice,
      timestamp: tossCandleClose.shape.timestamp.nullish(),
    })
  ),
});
const dailyCandles = z.object({
  result: z.object({
    candles: z.array(tossCandleClose),
  }),
});

async function percentageMove(
  instrument: MarketInstrument,
  lastPrice: string,
  asOf: string,
  signal: AbortSignal
): Promise<string | null> {
  const { unit, market } = instrument;
  try {
    const { result } = await readTossCandlePage(
      instrument,
      { interval: "1d", count: 5 },
      dailyCandles,
      signal
    );
    const quoteDay = marketDate(market, new Date(asOf));
    const previous = result.candles
      .filter(
        (candle) =>
          (unit === "POINTS" || candle.currency === unit) &&
          marketDate(market, new Date(candle.timestamp)) < quoteDay
      )
      .toSorted((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
    if (!previous) return null;
    const previousClose = Number(previous.closePrice);
    return (
      ((Number(lastPrice) - previousClose) / previousClose) *
      100
    ).toFixed(4);
  } catch {
    return null;
  }
}

export async function readMarketQuote(
  query: string,
  includeChange: boolean,
  abortSignal: AbortSignal
) {
  const instrument = resolveMarketInstrument(query);
  if (instrument.status !== "resolved") return instrument;

  const { symbol, name, unit } = instrument;
  const isIndex = unit === "POINTS";
  const endpoint = isIndex ? "market-indicators/prices" : "prices";
  const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(8_000)]);
  try {
    const { result } = await readToss(
      endpoint,
      new URLSearchParams({ symbols: symbol }),
      quotes,
      signal
    );
    const quote = result.find(
      (row) => row.symbol === symbol && (isIndex || row.currency === unit)
    );
    if (!quote) return { status: "unavailable" } as const;
    const asOf = quote.timestamp ?? null;
    const observedAt = new Date().toISOString();
    const changePercent =
      includeChange && asOf
        ? await percentageMove(instrument, quote.lastPrice, asOf, signal)
        : null;
    return {
      status: "available",
      symbol,
      name,
      unit,
      price: quote.lastPrice,
      changePercent,
      asOf,
      observedAt,
      source: {
        title: "토스증권",
        url: `https://openapi.tossinvest.com/api/v1/${endpoint}?symbols=${encodeURIComponent(symbol)}`,
      },
    } as const;
  } catch {
    return { status: "unavailable" } as const;
  }
}
