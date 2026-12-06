import { marketPriceAnswer } from "@shared/chat/market-price-reply";
import { dailyCloseReply } from "@agent/lib/market-quotes/price-reply";
import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import {
  candleEvidence,
  marketCandleLookupInput,
  candlesWithWarmup,
  readMarketCandleWindow,
} from "@agent/lib/market-quotes/candles";
import { tossMarketQuoteConfigured } from "@agent/lib/market-quotes/toss";
import { analysisDatasetReceipt } from "@agent/lib/market-quotes/analysis-data";
import { defaultIndicatorWarmupBars } from "@shared/telegram-chart/indicator-requests";
import { computeChartStudies } from "@shared/telegram-chart/studies";
import { marketDate } from "@shared/market-data/toss";
import { resolveModeValue } from "@agent/lib/mode";

const getMarketCandles = defineTool({
  description:
    "For a standalone single-date close in WebChat or Telegram, set reply_language and matching from/through. Look up a historical close or 1-minute/daily OHLCV for a KR/US stock or KOSPI/KOSDAQ. Use latest for a bar count, today for the exchange date, or dates for an inclusive local range. Use the full-period summary for long series; give actual coverage if partial. Samples may omit bars. Change is first open to last price. Only closed daily bars establish a session close. For close_unverified mark the price, volume and derived changes provisional at observedAt. Name Toss Securities only when asked for the provider.",
  inputSchema: marketCandleLookupInput,
  async execute(input, context) {
    const { result, preceding } = await readMarketCandleWindow(
      input,
      context.abortSignal,
      input.includeRsi14 ? defaultIndicatorWarmupBars : 0
    );
    if (result.status !== "available") return result;
    if (!input.includeRsi14)
      return {
        ...result,
        ...analysisDatasetReceipt(context, result),
        ...dailyCloseReply(context, input, result),
      };
    const history = await candlesWithWarmup(
      result,
      input.period,
      defaultIndicatorWarmupBars,
      context.abortSignal,
      preceding
    );
    context.abortSignal.throwIfAborted();
    const { studies } = computeChartStudies(history, result.firstAt, [
      { type: "rsi", period: 14 },
    ]);
    const rsi = new Map(studies[0]?.series[0]?.points);
    const candles = [];
    for (const [i, bar] of result.candles.entries()) {
      candles.push({ ...bar, rsi_14: rsi.get(i) ?? null });
    }
    const enriched = {
      ...result,
      candles,
      rsiWarmupBars: history.length - result.count,
    };
    return { ...enriched, ...analysisDatasetReceipt(context, enriched) };
  },
  toModelOutput(output) {
    if (output.status !== "available") return toolOutput.json(output);
    const evidence = candleEvidence(output);
    if (!output.dataset || !evidence.sampleLimited)
      return toolOutput.json(evidence);
    const { candles, ...range } = evidence;
    const market = output.unit === "USD" ? "US" : "KR";
    const columns = output.dataset.columns;
    const samples = candles.map((bar) => {
      const cells = new Map(Object.entries(bar));
      cells.set("date", marketDate(market, new Date(bar.at)));
      return columns.map((column) => cells.get(column) ?? null);
    });
    return toolOutput.json({
      ...range,
      sample_values_in_dataset_column_order: samples,
    });
  },
  endsTurn: (output) => marketPriceAnswer.safeParse(output).success,
});

export default defineDynamic((context) =>
  tossMarketQuoteConfigured
    ? resolveModeValue(context, {
        interactive: getMarketCandles,
        "scheduled-worker": getMarketCandles,
        "chat-task-worker": getMarketCandles,
      })
    : null
);
