import { z } from "zod";
import { env } from "@shared/environment";
import type { resolveMarketInstrument } from "@shared/market-instruments/catalog";

const config =
  env.MARKET_QUOTE_GATEWAY_URL &&
  env.MARKET_QUOTE_GATEWAY_TOKEN &&
  env.MARKET_QUOTE_CLIENT_ID &&
  env.MARKET_QUOTE_CLIENT_SECRET
    ? {
        origin: env.MARKET_QUOTE_GATEWAY_URL,
        gatewayToken: env.MARKET_QUOTE_GATEWAY_TOKEN,
        authorization: `Basic ${Buffer.from(
          `${env.MARKET_QUOTE_CLIENT_ID}:${env.MARKET_QUOTE_CLIENT_SECRET}`
        ).toString("base64")}`,
      }
    : null;

export const tossMarketQuoteConfigured = config !== null;

const price = z
  .string()
  .max(48)
  .regex(/^\d+(?:\.\d+)?$/u)
  .refine((value) => Number(value) > 0);
const timestamp = z.iso.datetime({ offset: true });
export const tossCandleClose = z.object({
  closePrice: price,
  currency: z.string().optional(),
  timestamp,
});
export const marketTimeZones = { KR: "Asia/Seoul", US: "America/New_York" };
const marketDays = {
  KR: new Intl.DateTimeFormat("sv-SE", {
    timeZone: marketTimeZones.KR,
    dateStyle: "short",
  }),
  US: new Intl.DateTimeFormat("sv-SE", {
    timeZone: marketTimeZones.US,
    dateStyle: "short",
  }),
};

export function marketDate(market: keyof typeof marketDays, date: Date) {
  return marketDays[market].format(date);
}

export async function readToss<T extends z.ZodType>(
  path: string,
  query: URLSearchParams,
  schema: T,
  signal: AbortSignal
): Promise<z.output<T>> {
  if (!config) throw new Error("Toss market data is not configured.");
  const url = new URL(`/toss/api/v1/${path}`, config.origin);
  url.search = query.toString();
  const response = await fetch(url, {
    cache: "no-store",
    headers: {
      accept: "application/json",
      authorization: config.authorization,
      "x-trading-history-gateway-key": config.gatewayToken,
    },
    redirect: "error",
    signal,
  });
  if (!response.ok) throw new Error("Toss market data is unavailable.");
  return schema.parse(await response.json());
}

export type MarketInstrument = Extract<
  ReturnType<typeof resolveMarketInstrument>,
  { status: "resolved" }
>;

export function readTossCandlePage<T extends z.ZodType>(
  { symbol, unit }: Pick<MarketInstrument, "symbol" | "unit">,
  options: { interval: "1m" | "1d"; count: number; before?: string },
  schema: T,
  signal: AbortSignal
): Promise<z.output<T>> {
  const isIndex = unit === "POINTS";
  const query = new URLSearchParams(isIndex ? [] : [["symbol", symbol]]);
  query.set("interval", options.interval);
  query.set("count", String(options.count));
  if (options.before) query.set("before", options.before);
  if (!isIndex) query.set("adjusted", "true");
  return readToss(
    isIndex ? `market-indicators/${symbol}/candles` : "candles",
    query,
    schema,
    signal
  );
}
