import { z } from "zod";
import { candleBar } from "./contract.ts";
import { investorFlowRow } from "./investor-flow.ts";

export const chartHistoryPage = z.object({
  candles: z.array(candleBar).max(120),
  // Calculation inputs preceding the page. They do not advance its visible
  // cursor or its market-flow coverage.
  warmupCandles: z.array(candleBar).max(1000).optional(),
  warmupUnavailable: z.literal(true).optional(),
  nextBefore: z.iso.datetime().nullable(),
  investorFlowRows: z.array(investorFlowRow).max(60),
  flowStatus: z.enum(["complete", "partial", "unavailable"]).nullable(),
});
export type ChartHistoryPage = z.output<typeof chartHistoryPage>;
