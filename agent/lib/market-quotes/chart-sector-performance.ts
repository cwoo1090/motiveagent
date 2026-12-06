import { calls } from "eve/events";
import type { DynamicContext } from "eve/tools";
import type { z } from "zod";
import {
  type candlePeriod,
  isCurrentChartWindow,
} from "@shared/telegram-chart/contract";
import type { availableMarketCandles } from "./candles";
import { availableSectorPerformance } from "./sectors";
import { marketDate } from "@shared/market-data/toss";

export function chartSectorPerformance(
  context: DynamicContext | undefined,
  prices: z.output<typeof availableMarketCandles>,
  period: z.output<typeof candlePeriod>
) {
  const market = prices.unit === "USD" ? "US" : "KR";
  const now = new Date();
  const today = marketDate(market, now);
  const lastDay = marketDate(market, new Date(prices.lastAt));
  if (prices.unit === "POINTS")
    return { evidence: { status: "requires_stock" } } as const;
  if (
    Date.parse(prices.lastAt) > now.getTime() ||
    !isCurrentChartWindow(period, lastDay, today)
  )
    return { evidence: { status: "historical_range_unsupported" } } as const;
  const matching = new Map<
    string,
    z.output<typeof availableSectorPerformance>
  >();
  if (context?.turn) {
    for (const call of calls(context.view, {
      kind: "tool",
      name: "get_sector_performance",
      turnId: context.turn.id,
    }).toReversed()) {
      if (call.outcome !== "completed") continue;
      const parsed = availableSectorPerformance.safeParse(call.output);
      if (!parsed.success) continue;
      const entry = parsed.data;
      if (
        entry.market !== market ||
        entry.stock?.market !== market ||
        entry.stock.symbol !== prices.symbol ||
        Date.parse(entry.fetchedAt) > now.getTime() ||
        marketDate(market, new Date(entry.fetchedAt)) !== today
      )
        continue;
      const key = `${entry.sector.sectorId}:${entry.period}`;
      if (!matching.has(key)) matching.set(key, entry);
    }
  }
  const [entry] = matching.values();
  if (matching.size !== 1 || !entry)
    return {
      evidence: {
        status:
          matching.size > 1
            ? "ambiguous_sector_result"
            : "requires_same_turn_stock_sector_result",
      },
    } as const;
  const layer = {
    sectorId: entry.sector.sectorId,
    name: entry.sector.name,
    period: entry.period,
    changePercent: entry.changePercent,
    fetchedAt: entry.fetchedAt,
    source: entry.source,
  };
  return { layer, evidence: { status: "available", ...layer } } as const;
}
