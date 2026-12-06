import { hasTelegramSessionChart } from "@db/services/telegram-message-anchors";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import { completedTelegramReply } from "@agent/lib/telegram-reply";
import { defineState } from "eve/context";
import { calls, deliveries } from "eve/events";
import type { DynamicContext, ToolContext } from "eve/tools";
import { z } from "zod";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { hasCompletedChatTaskChart } from "@db/services/chat-tasks";
import { hasPublishedChartFinding } from "@db/services/chat-findings";
import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import { isChartTool } from "@shared/chat/chart-reply";
import { sentMessages } from "@shared/chat/deliveries";
import { sendMessageOutputSchema } from "@shared/chat/message-delivery";
import {
  marketChartPrincipal,
  webChatMarketPrincipal,
} from "./webchat-principal";

// A steer can replace a worker assignment within the same session and turn.
function chartScope(
  session: Pick<ToolContext["session"], "id" | "auth">,
  turnId: string
) {
  const caller = session.auth.current ?? session.auth.initiator;
  return JSON.stringify([
    session.id,
    turnId,
    caller?.principalId,
    caller?.attributes.workspaceId,
    caller?.attributes.chatTaskId,
    caller?.attributes.chatTaskRevision,
  ]);
}

const createdCharts = defineState<{
  scope: string;
  ids: string[];
  callIds?: string[];
  completeIds?: string[];
}>("openinstinct.created-price-charts", () => ({ scope: "", ids: [] }));

export function recordCreatedPriceChart(
  id: string,
  context: ToolContext,
  complete = false
) {
  const scope = chartScope(context.session, context.session.turn.id);
  createdCharts.update((previous) => ({
    scope,
    ids: previous.scope === scope ? [...previous.ids, id] : [id],
    completeIds: [
      ...(previous.scope === scope ? (previous.completeIds ?? []) : []),
      ...(complete ? [id] : []),
    ],
    callIds:
      previous.scope === scope
        ? [...(previous.callIds ?? []), context.callId]
        : [context.callId],
  }));
}

// An edit inherits any missing layer or coverage from its source chart.
export function isCompletePriceChart(id: string, context: ToolContext) {
  const issued = createdCharts.get();
  return (
    issued.scope === chartScope(context.session, context.session.turn.id) &&
    issued.completeIds?.includes(id) === true
  );
}

const readyChart = z.object({
  status: z.literal("chart_ready"),
  id: z.uuidv4(),
});

// Discovery is per model step, and execution separately authorizes each chart ID.
// Checking the issuance stamp also handles a steer inside the same worker turn.
export function hasIssuedChart(context: DynamicContext) {
  if (!context.turn || !marketChartPrincipal(context)) return false;
  const applied = calls(context.view, {
    kind: "tool",
    turnId: context.turn.id,
  }).filter(
    (call) =>
      (call.name === "create_price_chart" ||
        call.name === "annotate_price_chart") &&
      call.outcome === "completed"
  );
  if (!applied.length) return false;
  const issued = createdCharts.get();
  if (
    issued.scope !== chartScope(context.session, context.turn.id) ||
    !issued.ids.length
  )
    return false;
  return applied.some((call) => {
    if (call.output === undefined) {
      // Older persisted issuance stamps have IDs only. Preserve those requests
      // when Eve has moved their full chart evidence out of the projection.
      return issued.callIds?.includes(call.callId) ?? true;
    }
    const chart = readyChart.safeParse(call.output).data;
    return chart !== undefined && issued.ids.includes(chart.id);
  });
}

export function isCreatedPriceChart(
  chartId: string,
  context: Pick<ToolContext, "session">
) {
  const { scope, ids } = createdCharts.get();
  return (
    scope === chartScope(context.session, context.session.turn.id) &&
    ids.includes(chartId)
  );
}

export function assertCreatedPriceChart(
  chartId: string | undefined,
  context: Pick<ToolContext, "session">
) {
  if (chartId !== undefined && !isCreatedPriceChart(chartId, context)) {
    throw new Error(
      "Use only a ready id returned by create_price_chart or annotate_price_chart for this request."
    );
  }
}

export function previousChartMessages(request: DynamicContext) {
  const telegram = request.channel.kind === "channel:telegram";
  const principal = telegram
    ? invitedTelegramPrincipal(request)
    : webChatMarketPrincipal(request);
  if (!principal || (!telegram && request.channel.kind !== "channel:eve"))
    return [];
  const hasCharts = calls(request.view, {
    kind: "tool",
  }).some((call) => {
    if (call.outcome !== "completed") return false;
    if (isChartTool(call.name)) return true;
    if (call.name !== "send_message") return false;
    const message = sendMessageOutputSchema.safeParse(call.output).data;
    return message?.kind === "message" && Boolean(message.chartId);
  });
  if (!hasCharts && !telegram) return [];
  const messages = sentMessages(request.view);
  const charts = new Map<string, string>();
  for (const { source, principal: author, turnId } of deliveries(
    request.view
  )) {
    if (
      !turnId ||
      turnId === request.turn?.id ||
      author?.type !== "user" ||
      author.id !== principal.principalId ||
      !source ||
      !("channel" in source) ||
      source.channel !== request.channel.kind ||
      source.hook ||
      source.scheduleId
    )
      continue;
    const delivered = (messages.get(`${turnId}:assistant`) ?? []).filter(
      (message) =>
        (message.purpose === "final" || message.purpose === "immediate") &&
        message.chart
    );
    if (!delivered.length && telegram) {
      // Older Telegram turns used a terminal send_price_chart receipt.
      const reply = completedTelegramReply(request.view, turnId);
      if (reply?.chartId) {
        charts.delete(reply.chartId);
        charts.set(reply.chartId, reply.text.slice(0, 100));
      }
    }
    for (const message of delivered) {
      if (!message.chart) continue;
      const caption =
        message.parts.find((part) => part.type === "text")?.text ?? "";
      charts.delete(message.chart.id);
      charts.set(message.chart.id, caption.slice(0, 100));
    }
  }
  const quotedChartId = readyChart.shape.id.safeParse(
    principal.attributes.telegramQuotedChartId
  ).data;
  if (
    telegram &&
    principal.attributes.telegramQuotedSessionId === request.session.id &&
    quotedChartId
  ) {
    charts.delete(quotedChartId);
    charts.set(quotedChartId, "Chart on the quoted message");
  }
  return Array.from(charts, ([id, caption]) => ({ id, caption })).toReversed();
}

// Only final chat delivery accepts an older chart. Inspection, annotation
// and worker completion continue to use the turn-scoped creation receipt.
export async function assertPreviouslyDeliveredChart(
  chartId: string,
  request: DynamicContext | undefined,
  execution: ToolContext,
  inHistory: boolean
) {
  const telegram = execution.channel.kind === "channel:telegram";
  const principal = telegram
    ? invitedTelegramPrincipal(execution)
    : webChatMarketPrincipal(execution);
  if (
    principal &&
    (telegram || execution.channel.kind === "channel:eve") &&
    request?.session.id === execution.session.id &&
    request.turn?.id === execution.session.turn.id &&
    request.session.auth.current?.principalId === principal.principalId &&
    request.session.auth.current.attributes.workspaceId ===
      principal.attributes.workspaceId
  ) {
    const scope = scopeFromPrincipal(principal);
    if (
      (inHistory ||
        (telegram &&
          (await hasTelegramSessionChart(
            scope,
            execution.session.id,
            chartId
          ))) ||
        (await hasCompletedChatTaskChart(
          scope,
          execution.session.id,
          chartId
        )) ||
        (await hasPublishedChartFinding(
          runtimePersonalNoteNamespace(),
          scope,
          execution.session.id,
          chartId
        ))) &&
      (await readWorkspacePriceChart(scope, chartId))
    )
      return;
  }
  throw new Error(
    "Use a chart ID from create_price_chart or annotate_price_chart in this turn, or the exact chart previously delivered in this conversation."
  );
}
