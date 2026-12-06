import { calls } from "eve/events";
import type { DynamicContext } from "eve/tools";
import type { z } from "zod";
import {
  type investorGroup,
  investorFlowSource,
} from "@shared/telegram-chart/investor-flow";
import type { availableMarketCandles } from "./candles";
import {
  availableInvestorFlow,
  emptyInvestorFlow,
  readInvestorFlow,
} from "./investor-flow";
import { marketDate } from "@shared/market-data/toss";
import { chartFlowRow } from "@shared/market-data/investor-flow";

export function previousInvestorFlows(
  context: DynamicContext | undefined,
  symbol: string
) {
  if (!context?.turn) return [];
  // Eve records the underlying tool name and full output for deferred WebChat calls, too.
  return calls(context.view, {
    kind: "tool",
    name: "get_investor_flow",
    turnId: context.turn.id,
  })
    .toReversed()
    .flatMap((call) => {
      if (call.outcome !== "completed") return [];
      const result =
        availableInvestorFlow.safeParse(call.output).data ??
        emptyInvestorFlow.safeParse(call.output).data;
      return result?.symbol === symbol ? [result] : [];
    });
}

export async function chartInvestorFlow(
  receipts: ReturnType<typeof previousInvestorFlows>,
  prices: z.output<typeof availableMarketCandles>,
  investors: z.output<typeof investorGroup>[],
  signal: AbortSignal
) {
  if (prices.unit !== "KRW" || prices.interval !== "1d")
    return { evidence: { status: "requires_kr_stock_daily_bars" } } as const;

  const dates = prices.candles.map(({ at }) => marketDate("KR", new Date(at)));
  const visibleDates = new Set(dates);
  const through = marketDate("KR", new Date(prices.lastAt));
  // The provider adapter accepts up to 366 inclusive calendar dates.
  const earliest = new Date(through);
  earliest.setUTCDate(earliest.getUTCDate() - 365);
  const firstSupportedDate = earliest.toISOString().slice(0, 10);
  const from = dates.find((date) => date >= firstSupportedDate) ?? through;
  const records = new Map<
    string,
    z.output<typeof availableInvestorFlow>["records"][number]
  >();
  const covered = new Set<string>();
  let missingStatus = "no_matching_data";
  for (const previous of receipts) {
    if (previous.status === "available") {
      for (const row of previous.records) {
        // Keep the newest lookup already shown in this turn, including absent readings.
        if (!visibleDates.has(row.date) || covered.has(row.date)) continue;
        records.set(row.date, row);
        covered.add(row.date);
      }
    }
    if (previous.status === "no_data" || previous.complete) {
      for (const date of dates) {
        if (date < previous.from || date > previous.through) continue;
        covered.add(date);
        if (previous.status === "no_data") missingStatus = "no_data";
      }
    }
    if (covered.size === visibleDates.size) break;
  }
  const missing = dates.filter((date) => date >= from && !covered.has(date));
  const fetchFrom = missing[0];
  const fetchThrough = missing.at(-1);
  if (fetchFrom && fetchThrough) {
    const fetched = await readInvestorFlow(
      { query: prices.symbol, from: fetchFrom, through: fetchThrough },
      signal
    );
    if (fetched.status === "available") {
      for (const row of fetched.records)
        if (visibleDates.has(row.date) && !covered.has(row.date))
          records.set(row.date, row);
    } else {
      missingStatus = fetched.status;
    }
  }
  const rows = dates.flatMap((date) => {
    const row = records.get(date);
    return row ? [chartFlowRow(row)] : [];
  });
  if (!rows.some((row) => investors.some((key) => row[key] !== null)))
    return {
      evidence: {
        status: rows.length
          ? "no_plottable_readings_for_requested_investors"
          : missingStatus,
        investors,
        from,
        through,
        source: investorFlowSource,
      },
    };
  const complete =
    rows.length === dates.length &&
    rows.every((row) => investors.every((key) => row[key] !== null));
  const layer = {
    unit: "shares" as const,
    investors,
    rows,
    complete,
    source: investorFlowSource,
  };
  return {
    layer,
    evidence: {
      status: "available",
      unit: layer.unit,
      investors,
      complete,
      from: dates[0],
      through,
      matchedBars: rows.length,
      totals: Object.fromEntries(
        investors.map((investor) => {
          const values = rows.flatMap((row) => row[investor] ?? []);
          return [
            investor,
            {
              reportedDays: values.length,
              netBuyVolume: values.length
                ? values
                    .reduce((sum, value) => sum + BigInt(value), 0n)
                    .toString()
                : null,
            },
          ];
        })
      ),
      source: layer.source,
      // The chart and same-turn text share the exact published row for each plotted day.
      latest: rows.at(-1),
      lastCandleHasFlow: records.has(through),
    },
  };
}
