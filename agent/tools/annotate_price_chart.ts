import { chartOnlyResult, endsChartTurn } from "@shared/chat/chart-reply";
import {
  chartCaption,
  chartReplyLanguage,
  showChartWhileWorking,
} from "@agent/lib/market-quotes/chart-reply";
import { isSourceComparison } from "@agent/lib/mode";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { chartEvaluationTime } from "@agent/lib/market-quotes/chart-time";
import {
  chartWriter,
  readIssuedChart,
} from "@agent/lib/market-quotes/chart-access";
import {
  chartMarkRequest,
  chartMarks,
} from "@agent/lib/market-quotes/chart-marks";
import {
  hasIssuedChart,
  isCompletePriceChart,
} from "@agent/lib/market-quotes/chart-delivery";
import { optionalChartIdSchema } from "@shared/chat/message-delivery";

import { lastBarClosed } from "@shared/telegram-chart/studies";

const annotate = defineTool({
  description:
    "Add evidence-backed marks to a chart already issued in this request. Use exact times, the study index and series keys returned by inspect_chart_series. Each mark belongs to the price chart or one stored study; use separate marks for related observations on different panes. Existing candles, studies and drawings are preserved in a new immutable chart. Use its chart_ready id for delivery. Check evidence for any omitted marks.",
  endsTurn: endsChartTurn,
  inputSchema: z.strictObject({
    reply_language: chartReplyLanguage,
    showWhileWorking: showChartWhileWorking,
    chartId: optionalChartIdSchema.unwrap(),
    evaluatedAt: chartEvaluationTime,
    marks: z.array(chartMarkRequest).min(1).max(5),
  }),
  async execute(
    {
      chartId,
      marks,
      evaluatedAt,
      reply_language: replyLanguage,
      showWhileWorking,
    },
    execution
  ) {
    execution.abortSignal.throwIfAborted();
    const source = await readIssuedChart(chartId, execution);
    if (!source) return { status: "chart_unavailable" } as const;
    const start = source.candles.findIndex(
      ({ at }) => at === source.visibleFrom
    );
    const latest = source.candles.at(-1);
    if (start < 0 || !latest) throw new Error("Invalid visible chart range.");
    const closed = lastBarClosed(
      latest.at,
      source.observedAt
        ? {
            observedAt: Date.parse(source.observedAt),
            timeZone: source.timeZone,
            interval: source.interval,
          }
        : undefined
    );
    const originalGroups = source.annotations ?? [];
    const added = chartMarks(
      {
        interval: source.interval,
        timeZone: source.timeZone,
        candles: source.candles.slice(start),
      },
      marks,
      closed,
      source.studies,
      originalGroups,
      evaluatedAt
    );
    const evidence = { marks: added.evidence };
    if (!added.annotations.length)
      return {
        status: "no_marks_added",
        sourceChartId: chartId,
        evidence,
      } as const;
    execution.abortSignal.throwIfAborted();
    const saveIssuedChart = chartWriter(execution);
    try {
      const complete =
        added.annotations.length === marks.length &&
        isCompletePriceChart(chartId, execution);
      const id = await saveIssuedChart(
        {
          ...source,
          annotations: [...originalGroups, ...added.annotations],
        },
        complete
      );
      const ready = {
        status: "chart_ready",
        id,
        sourceChartId: chartId,
        evidence,
        text: `${source.name} 차트에 분석 주석을 추가했어요.`,
      } as const;
      if (
        showWhileWorking &&
        !replyLanguage &&
        complete &&
        (execution.channel.kind === "channel:eve" ||
          execution.channel.kind === "channel:telegram")
      )
        return { ...ready, delivery: "chart_first" as const };
      return replyLanguage && !isSourceComparison(execution) && complete
        ? chartOnlyResult({
            ...ready,
            text: chartCaption(
              source,
              source.visibleFrom,
              latest.at,
              replyLanguage
            ),
          })
        : ready;
    } catch {
      return {
        status: "chart_save_failed",
        sourceChartId: chartId,
        evidence,
      } as const;
    }
  },
});

export default defineDynamic((context) =>
  hasIssuedChart(context) ? { annotate_price_chart: annotate } : null
);
