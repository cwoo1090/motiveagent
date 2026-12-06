import { calls, type CallObservation, type SessionView } from "eve/events";
import { z } from "zod";
import { deliveredChart } from "@shared/chat/chart-reply";
import { deliveredMarketPrices } from "@shared/chat/market-price-reply";
import {
  finalReplyBubblesSchema,
  optionalChartIdSchema,
  telegramTaskHandoffReceiptSchema,
} from "@shared/chat/message-delivery";
import { chatTurnHasFollowUp, sentMessages } from "@shared/chat/deliveries";

const chart = z.strictObject({
  status: z.literal("chart_ready"),
  id: z.uuid(),
  text: z.string().trim().min(1),
});
const issuedChart = z.object({
  status: chart.shape.status,
  id: chart.shape.id,
});
const finalEnvelope = z.object({
  chartId: optionalChartIdSchema.catch(undefined),
  reattachedChart: z.literal(true).optional(),
  kind: z.literal("message"),
  purpose: z.literal("final"),
});
const groupedHandoff = z.object({ tasks: z.array(z.unknown()) });
function handoffDisposition(completed: readonly CallObservation[]) {
  let suppressed = false;
  for (const call of completed) {
    const outputs =
      call.name === "start-chat-tasks"
        ? (groupedHandoff.safeParse(call.output).data?.tasks ?? [])
        : call.name === "start-chat-task"
          ? [call.output]
          : [];
    for (const output of outputs) {
      const receipt = telegramTaskHandoffReceiptSchema.safeParse(output).data;
      if (!receipt) continue;
      if (receipt.status !== "ack_suppressed") return "accepted";
      suppressed = true;
    }
  }
  return suppressed ? "suppressed" : null;
}

export function telegramTaskOwnsReply(view: SessionView, turnId: string) {
  return (
    handoffDisposition(
      calls(view, { kind: "tool", turnId }).filter(
        (call) => call.outcome === "completed"
      )
    ) !== null
  );
}

const immediate = z.object({
  text: z.string().trim().min(1),
  originMessageId: z.string().min(1),
  revision: z.int().nonnegative(),
});
const bodyText = z.string().trim().min(1);
const message = z.union([
  finalEnvelope.extend({ text: bodyText }),
  finalEnvelope.extend({ bubbles: finalReplyBubblesSchema }),
]);

interface TelegramReply {
  text: string;
  bubbles?: string[];
  chartId?: string;
}

// The channel and the transcript worker must agree on the single reply the user saw.
export function completedTelegramReply(
  view: SessionView,
  turnId: string
): TelegramReply | null {
  if (chatTurnHasFollowUp(view, turnId)) {
    const written = sentMessages(view, turnId).get(`${turnId}:assistant`) ?? [];
    const answers = written.filter(
      (item) => item.purpose === "immediate" || item.purpose === "final"
    );
    const bubbles = answers.flatMap((item) =>
      item.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
    );
    const chartId = answers.findLast((item) => item.chart)?.chart?.id;
    return bubbles.length || chartId
      ? { text: bubbles.join("\n\n"), bubbles, chartId }
      : null;
  }
  const completed = calls(view, { kind: "tool", turnId }).filter(
    (call) => call.outcome === "completed"
  );
  const disposition = handoffDisposition(completed);
  if (disposition === "suppressed") return null;
  if (disposition === "accepted") {
    const quick = immediate.safeParse(
      completed.findLast((call) => call.name === "send-immediate-answer")
        ?.output
    ).data;
    return quick ? { text: quick.text } : null;
  }
  const ready = completed
    .filter((call) => call.name === "send_price_chart")
    .map((call) => chart.safeParse(call.output))
    .findLast((item) => item.success);
  if (ready?.success) return { text: ready.data.text, chartId: ready.data.id };
  const final = completed
    .filter((call) => call.name === "send_message")
    .map((call) => message.safeParse(call.output).data)
    .findLast((reply) => reply !== undefined);
  if (!final) {
    const chartReply = deliveredChart(view, turnId);
    if (chartReply) return chartReply;
    const prices = deliveredMarketPrices(view, turnId);
    return prices?.purpose === "final" ? { text: prices.text } : null;
  }
  const { chartId } = final;
  const issued =
    chartId &&
    (final.reattachedChart ??
      completed.some(
        (call) =>
          (call.name === "create_price_chart" ||
            call.name === "annotate_price_chart") &&
          issuedChart.safeParse(call.output).data?.id === chartId
      ));
  const content =
    "bubbles" in final
      ? { text: final.bubbles.join("\n\n"), bubbles: final.bubbles }
      : { text: final.text };
  return { ...content, chartId: issued ? chartId : undefined };
}
