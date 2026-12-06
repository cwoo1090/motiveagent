import { z } from "zod";
import type { ChartSubmission } from "@shared/telegram-chart/contract";

export const showChartWhileWorking = z
  .boolean()
  .optional()
  .describe(
    "Set true for a user-requested chart ready to display before commentary. Omit for intermediate charts that you still plan to edit, worker assignments, and explicit chart-only delivery."
  );

export const chartReplyLanguage = z
  .enum(["ko", "en"])
  .optional()
  .describe(
    "Opt in to immediate chart-only delivery only when the user explicitly asks for just the chart, without commentary or a next question. For ordinary requests to see a chart, omit this field so you can read its evidence and write the final reply."
  );

export function chartCaption(
  chart: Pick<
    ChartSubmission,
    "name" | "symbol" | "interval" | "timeZone" | "complete"
  >,
  from: string,
  through: string,
  language?: "ko" | "en"
) {
  const date = new Intl.DateTimeFormat("sv-SE", {
    timeZone: chart.timeZone,
    dateStyle: "short",
    ...(chart.interval === "1m" && { timeStyle: "short" }),
  });
  const start = date.format(new Date(from));
  const end = date.format(new Date(through));
  const label =
    chart.name === chart.symbol
      ? chart.name
      : `${chart.name} (${chart.symbol})`;
  const minute = chart.interval === "1m";
  if (language === "en") {
    const range = start === end ? `on ${start}` : `from ${start} to ${end}`;
    return `Here’s how ${label} moved ${range}${minute ? " (" + chart.timeZone + ")" : ""}, in ${chart.interval === "1m" ? "one-minute" : "daily"} candles.${chart.complete ? "" : " Only part of the requested period is available."}`;
  }
  const range = start === end ? start : `${start}부터 ${end}까지`;
  const zone = chart.timeZone === "Asia/Seoul" ? "한국" : "미국 동부";
  return `${label} 흐름을 ${minute ? zone + " 시간 기준 " : ""}${range} ${minute ? "1분봉" : "일봉"}으로 볼게요.${chart.complete ? "" : " 요청한 기간 중 확인된 구간만 담았어요."}`;
}
