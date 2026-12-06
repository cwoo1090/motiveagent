import { chartOnlyResult, endsChartTurn } from "@shared/chat/chart-reply";
import {
  chartCaption,
  chartReplyLanguage,
  showChartWhileWorking,
} from "@agent/lib/market-quotes/chart-reply";
import { isSourceComparison } from "@agent/lib/mode";
import { isDeepStrictEqual } from "node:util";
import { calls } from "eve/events";
import { defineDynamic, defineTool, type DynamicContext } from "eve/tools";
import { z } from "zod";
import {
  availableMarketCandles,
  candleEvidence,
  candlesWithWarmup,
  marketCandleLookupInput,
  marketCandlesInput,
  readMarketCandleWindow,
} from "@agent/lib/market-quotes/candles";
import { marketDate } from "@shared/market-data/toss";
import { defaultInvestorFlowDates } from "@shared/market-data/investor-flow";
import { resolveMarketInstrument } from "@shared/market-instruments/catalog";
import {
  chartInvestorFlow,
  previousInvestorFlows,
} from "@agent/lib/market-quotes/chart-investor-flow";
import {
  chartMarkRequest,
  chartMarks,
} from "@agent/lib/market-quotes/chart-marks";
import { chartSectorPerformance } from "@agent/lib/market-quotes/chart-sector-performance";
import { chartWriter } from "@agent/lib/market-quotes/chart-access";
import { scheduledTelegramPrincipal } from "@agent/lib/telegram-principal";
import { chartEvaluationTime } from "@agent/lib/market-quotes/chart-time";
import { tossMarketQuoteConfigured } from "@agent/lib/market-quotes/toss";
import { marketChartPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import { readTelegramPilotEnv } from "@shared/environment";
import { referencePrice as referencePriceSchema } from "@shared/telegram-chart/contract";
import {
  defaultIndicatorWarmupBars,
  indicatorExpression,
} from "@shared/telegram-chart/indicator-requests";
import { investorGroup } from "@shared/telegram-chart/investor-flow";
import {
  analyzeChartPattern,
  patternRequest,
} from "@shared/telegram-chart/pattern-analysis";
import {
  computeChartStudies,
  lastBarClosed,
} from "@shared/telegram-chart/studies";
import { getTechnicalIndicatorWarmupCount } from "@shared/telegram-chart/technical-indicators";

function previousCandles(
  context: DynamicContext,
  symbol: string,
  interval: z.output<typeof marketCandlesInput>["interval"],
  period: z.output<typeof marketCandlesInput>["period"] | undefined
) {
  if (!context.turn) return null;
  const earlier = calls(context.view, {
    kind: "tool",
    name: "get_market_candles",
    turnId: context.turn.id,
  });
  for (const call of earlier.toReversed()) {
    if (call.outcome !== "completed") continue;
    const request = marketCandleLookupInput.safeParse(call.input);
    if (
      !request.success ||
      request.data.interval !== interval ||
      (period && !isDeepStrictEqual(request.data.period, period))
    )
      continue;
    const result = availableMarketCandles.safeParse(call.output);
    if (
      result.success &&
      result.data.symbol === symbol &&
      result.data.interval === interval &&
      result.data.count === result.data.candles.length
    ) {
      // A cached last candle can still be forming, even if this tool runs later.
      return {
        result: result.data,
        period: request.data.period,
        observedAt: Date.parse(
          result.data.observedAt ?? call.startedAt ?? result.data.lastAt
        ),
      };
    }
  }
  return null;
}

const chartInput = marketCandlesInput.extend({
  reply_language: chartReplyLanguage,
  showWhileWorking: showChartWhileWorking,
  period: marketCandlesInput.shape.period
    .optional()
    .describe(
      "Omit to reuse this turn's matching analysis window. Otherwise use latest/count for bars, today for the exchange date, or dates for inclusive calendar dates. Daily flow defaults to 30 calendar days; other charts to 60 bars."
    ),
  patterns: z
    .array(patternRequest)
    .max(3)
    .default([])
    .describe(
      "Requested checks, once each: W/쌍바닥, 눌림목 or 돌파 후 리테스트. Use the dated rules/evidence for the latest valid setup on visible bars."
    ),
  evaluatedAt: chartEvaluationTime,
  marks: z
    .array(chartMarkRequest)
    .max(5)
    .default([])
    .describe(
      "Label the specific point or interval your takeaway relies on. Leave marks empty when the overall shape conveys the takeaway or an existing label identifies the same evidence. Anchor to exact bar times or select window_high, window_low or peak_volume to resolve an observed price or volume event in this call. Use OHLC {at,field} or study slot + {at,series}. For other unknown anchors inspect first and publish the annotated result."
    ),
  indicators: z
    .array(indicatorExpression)
    .max(8)
    .default([])
    .describe(
      "Plot studies relevant to the request. Periods count bars; anchored VWAP and volume profile use the visible range."
    ),
  investorFlow: z
    .array(investorGroup)
    .max(4)
    .default([])
    .describe(
      "Requested Korean stock daily net-buy series (shares), by investor group."
    ),
  includeSectorPerformance: z
    .boolean()
    .default(false)
    .describe(
      "Attach this turn’s get_sector_performance result for the stock, sector and current period. Historical comparisons are unavailable."
    ),
  movingAverages: z
    .array(z.int().min(1).max(1000))
    .max(6)
    .default([])
    .describe(
      "Close SMA overlays in bars; use the sma indicator for numeric evidence."
    ),
  showVolume: z
    .boolean()
    .default(false)
    .describe("Display volume when relevant; candles always include volume."),
  referencePrice: referencePriceSchema
    .optional()
    .describe("Exact user-stated level in the instrument's own unit."),
});

export default defineDynamic((context) => {
  if (!tossMarketQuoteConfigured || !marketChartPrincipal(context)) return null;
  return {
    create_price_chart: defineTool({
      description:
        "Show KR/US price history when it helps explain your answer or the user asks to see it. Use marks for the specific evidence behind an explanation. If you need the data to decide, omit showWhileWorking and read the resulting chart. Before replying, annotate any point or interval your main claim relies on that the chart does not already identify. An overall trend can use the chart as drawn. Preserve the user's instrument and criteria. Distinguish confirmed, candidate and partial evidence. Attach the ready id as chartId.",
      inputSchema: chartInput,
      endsTurn: endsChartTurn,
      async execute(
        {
          indicators,
          patterns,
          evaluatedAt,
          marks,
          movingAverages,
          showVolume,
          referencePrice,
          investorFlow,
          includeSectorPerformance,
          query,
          interval,
          period: requestedPeriod,
          reply_language: replyLanguage,
          showWhileWorking,
        },
        execution
      ) {
        const { abortSignal } = execution;
        const saveIssuedChart = chartWriter(execution);
        if (
          (execution.channel.kind === "channel:telegram" ||
            scheduledTelegramPrincipal(execution)) &&
          !readTelegramPilotEnv().TELEGRAM_MINI_APP_ORIGIN
        )
          return { status: "chart_link_unavailable" } as const;
        const currentTurn =
          context.session.id === execution.session.id &&
          context.turn?.id === execution.session.turn.id
            ? context
            : undefined;
        const instrument = resolveMarketInstrument(query);
        if (instrument.status !== "resolved") return instrument;
        const dailyFlow =
          investorFlow.length > 0 &&
          instrument.unit === "KRW" &&
          interval === "1d";
        const flowReceipts = dailyFlow
          ? previousInvestorFlows(currentTurn, instrument.symbol)
          : [];
        const latestFlow = flowReceipts[0];
        const flowPeriod = latestFlow && {
          kind: "dates" as const,
          from:
            latestFlow.status === "available" && !latestFlow.complete
              ? (latestFlow.records[0]?.date ?? latestFlow.from)
              : latestFlow.from,
          through: latestFlow.through,
        };
        const analysisPeriod = requestedPeriod ?? flowPeriod;
        const previous =
          currentTurn &&
          previousCandles(
            currentTurn,
            instrument.symbol,
            interval,
            analysisPeriod
          );
        const input = {
          query,
          interval,
          period:
            analysisPeriod ??
            previous?.period ??
            (dailyFlow
              ? { kind: "dates" as const, ...defaultInvestorFlowDates() }
              : { kind: "latest" as const, count: 60 }),
        };
        const requestedStudies = indicators.filter(
          (request, index) =>
            indicators.findIndex((other) =>
              isDeepStrictEqual(request, other)
            ) === index
        );
        // An explicit SMA has a stored series and evidence. Draw each period once.
        const legacyAverages = movingAverages.filter(
          (period) =>
            !requestedStudies.some(
              (study) => study.type === "sma" && study.period === period
            )
        );
        const studyWarmupBars = Math.max(
          0,
          ...requestedStudies.map(getTechnicalIndicatorWarmupCount)
        );
        const warmupCount = Math.max(
          defaultIndicatorWarmupBars,
          ...legacyAverages.map((period) => period - 1),
          studyWarmupBars
        );
        const { result, preceding } = previous
          ? { result: previous.result, preceding: [] }
          : await readMarketCandleWindow(input, abortSignal, warmupCount);
        if (result.status !== "available") return result;
        const observedAt =
          previous?.observedAt ??
          Date.parse(result.observedAt ?? result.lastAt);
        const visibleFrom = result.firstAt;
        const [candles, flow] = await Promise.all([
          candlesWithWarmup(
            result,
            input.period,
            warmupCount,
            abortSignal,
            preceding
          ),
          investorFlow.length
            ? chartInvestorFlow(
                flowReceipts,
                result,
                [...new Set(investorFlow)],
                abortSignal
              )
            : undefined,
        ]);
        abortSignal.throwIfAborted();
        const observation = {
          interval: result.interval,
          timeZone: result.timeZone,
          observedAt,
        };
        const { studies, evidence: readings } = computeChartStudies(
          candles,
          visibleFrom,
          requestedStudies,
          observation
        );
        const closed = lastBarClosed(result.lastAt, observation);
        const patternResults = patterns
          .filter(
            (request, i) =>
              patterns.findIndex((other) => other.type === request.type) === i
          )
          .map((request) =>
            analyzeChartPattern(result.candles, request, closed, referencePrice)
          );
        const patternGroups = patternResults.flatMap(({ annotation }) =>
          annotation ? [annotation] : []
        );
        const custom = marks.length
          ? chartMarks(
              result,
              marks,
              closed,
              studies,
              patternGroups,
              evaluatedAt
            )
          : undefined;
        const annotations = [...patternGroups, ...(custom?.annotations ?? [])];
        const sector = includeSectorPerformance
          ? chartSectorPerformance(currentTurn, result, input.period)
          : undefined;
        abortSignal.throwIfAborted();
        const evidence = {
          ...candleEvidence(result, observedAt),
          ...(patternResults.length > 0 && {
            patterns: patternResults.map((analysis) => analysis.evidence),
          }),
          ...(custom && { marks: custom.evidence }),
          ...(flow && { investorFlow: flow.evidence }),
          ...(sector && { sectorPerformance: sector.evidence }),
          ...(readings.length > 0 && {
            indicators: readings.map((reading, study) =>
              Object.assign({ study }, reading)
            ),
            // Cumulative values and smoothing are seeded from the available history.
            indicatorHistory: {
              from: candles[0]?.at ?? visibleFrom,
              warmupBars: candles.length - result.count,
              requestedStudyWarmupBars: studyWarmupBars,
            },
          }),
        };
        try {
          const snapshot = {
            ...result,
            ...(annotations.length > 0 && { annotations }),
            candles,
            visibleFrom,
            observedAt: new Date(observedAt).toISOString(),
            period: input.period,
            ...(flow?.layer && { investorFlow: flow.layer }),
            ...(sector?.layer && { sectorPerformance: sector.layer }),
            studies,
            movingAverages: legacyAverages,
            showVolume,
            referencePrice,
          };
          const complete =
            result.complete &&
            (input.period.kind !== "dates" ||
              input.period.through <=
                marketDate(
                  instrument.unit === "USD" ? "US" : "KR",
                  new Date(observedAt)
                )) &&
            (input.period.kind !== "latest" ||
              result.count === input.period.count) &&
            !patterns.length &&
            (!custom || custom.annotations.length === marks.length) &&
            (!investorFlow.length || flow?.layer?.complete === true) &&
            (!includeSectorPerformance || Boolean(sector?.layer)) &&
            candles.length - result.count >=
              Math.max(
                studyWarmupBars,
                ...legacyAverages.map((period) => period - 1)
              ) &&
            studies.every((study) =>
              study.series.length
                ? study.series.every((series) => series.points.length > 0)
                : Boolean(study.bins?.length) || Boolean(study.markers?.length)
            );
          const id = await saveIssuedChart(snapshot, complete);
          const text = chartCaption(
            result,
            visibleFrom,
            result.lastAt,
            replyLanguage
          );
          const ready = { status: "chart_ready", id, text, evidence } as const;
          if (
            showWhileWorking &&
            !replyLanguage &&
            complete &&
            (execution.channel.kind === "channel:eve" ||
              execution.channel.kind === "channel:telegram")
          ) {
            const first = { ...ready, delivery: "chart_first" as const };
            // Eve offloads large results. Keep the visible receipt and price summary
            // inline; detailed series remain available through inspect_chart_series.
            if (JSON.stringify(first).length <= 16_384) return first;
            return {
              ...first,
              evidence: {
                name: result.name,
                symbol: result.symbol,
                unit: result.unit,
                interval,
                firstAt: result.firstAt,
                lastAt: result.lastAt,
                count: result.count,
                latestCandleStatus: evidence.latestCandleStatus,
                summary: evidence.summary,
              },
            };
          }
          return replyLanguage && !isSourceComparison(execution) && complete
            ? chartOnlyResult(ready)
            : ready;
        } catch {
          return {
            status: "chart_save_failed",
            evidence,
          } as const;
        }
      },
    }),
  };
});
