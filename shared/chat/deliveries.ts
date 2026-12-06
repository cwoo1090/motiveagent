import {
  issuedComparisonImage,
  offloadedComparisonCall,
} from "./comparison-image/contract";
import { isMotiveChatChannel } from "./channel";
import {
  markdownBullets,
  splitFinalReply,
  splitKeySources,
} from "./reply-bubbles";
import { deliveredChart, isChartTool } from "./chart-reply";
import { deliveredMarketPrices, isPriceLookup } from "./market-price-reply";
import {
  call as observedCall,
  calls,
  deliveries,
  parts as contentParts,
  reply,
  runs,
  turns,
  type CallObservation,
  type DeliveryObservation,
  type RunObservation,
  type SessionView,
} from "eve/events";
import type { EveMessagePart } from "eve/react";
import { z } from "zod";
import {
  reactionTextFor,
  reactToMessageToolResultSchema,
} from "@shared/chat/reaction";
import {
  chatProgressTextSchema,
  chatTaskGroupHandoffHistorySchema,
  chatTaskGroupReceiptSchema,
  chatTaskHandoffHistorySchema,
  chatTaskUpdateAcknowledgementSchema,
  immediateAnswerInputSchema,
  sendMessageOutputSchema,
  sendMessageToolResultSchema,
  telegramTaskHandoffReceiptSchema,
  type ChatMessagePurpose,
} from "@shared/chat/message-delivery";
import { meteredSearchTools } from "@shared/chat/usage";

export interface ChatDelivery {
  chart?: { id: string; beforeText?: boolean };
  comparisonImageId?: string;
  comparisonCallId?: string;
  id: string;
  keySources?: string[];
  parts: EveMessagePart[];
  purpose?: ChatMessagePurpose | "immediate";
  timestamp?: string;
  hideTimestamp?: boolean;
  originMessageId?: string;
}

const earlyChartReceipt = z.object({
  status: z.literal("chart_ready"),
  id: z.uuidv4(),
  delivery: z.literal("chart_first"),
});

const taskHandoffTools = new Set(["start-chat-task", "start-chat-tasks"]);
const researchTools = new Set([
  ...taskHandoffTools,
  ...meteredSearchTools,
  "run_browser",
  "web_fetch",
  "web_search",
]);
const interactiveInput = z.object({ kind: z.enum(["message", "link"]) });
const issuedChart = z.object({
  status: z.literal("chart_ready"),
  id: z.uuidv4(),
});
const singleMessageIntent = z.object({ singleMessage: z.literal(true) });
const replyTextSchema = z.string().trim().min(1);
const chatTaskProgressSchema = z.object({
  acknowledgement: chatProgressTextSchema,
  immediateAnswer: z.undefined().optional(),
});
const unsuccessfulTaskResultSchema = z.object({
  status: z.enum(["failed", "cancelled"]),
});
const groupedHandoff = z.object({ tasks: z.array(z.unknown()) });
const progressReceipt = z.object({
  kind: z.literal("message"),
  purpose: z.literal("progress"),
  text: chatProgressTextSchema,
});
const requestedPurpose = z.object({ purpose: z.enum(["progress", "final"]) });
const directReplyOptions = z.object({
  reply_language: z.string().optional(),
  reply_format: z.string().optional(),
});

function hasTelegramHandoff(call: CallObservation) {
  if (call.outcome !== "completed" || !taskHandoffTools.has(call.name))
    return false;
  const receipts =
    call.name === "start-chat-tasks"
      ? (groupedHandoff.safeParse(call.output).data?.tasks ?? [])
      : [call.output];
  return receipts.some(
    (receipt) => telegramTaskHandoffReceiptSchema.safeParse(receipt).success
  );
}

function chatInput({ parts, source }: DeliveryObservation) {
  return Boolean(
    parts?.length &&
    source &&
    "channel" in source &&
    isMotiveChatChannel(source.channel) &&
    !source.hook &&
    !source.scheduleId
  );
}

export function chatTurnHasFollowUp(view: SessionView, turnId: string) {
  const inputs = deliveries(view, { turnId }).filter(chatInput);
  return new Set(inputs.map((input) => input.consumedAt)).size > 1;
}

export function pendingFollowUpProgress(view: SessionView, turnId: string) {
  const inputs = deliveries(view, { turnId }).filter(chatInput);
  if (new Set(inputs.map((input) => input.consumedAt)).size < 2) return false;
  const latest = inputs.reduce((last, input) =>
    (input.consumedAt ?? -1) >= (last.consumedAt ?? -1) ? input : last
  );
  const notices =
    sentMessages(view, turnId)
      .get(`${turnId}:assistant`)
      ?.filter(({ purpose }) => purpose === "progress") ?? [];
  return (
    notices.length > 0 &&
    !notices.some(
      (notice) => notice.originMessageId === `${latest.deliveryId}:user`
    )
  );
}

function replyGroups(view: SessionView, forTurn?: string) {
  const inputs = Map.groupBy(
    deliveries(view, { turnId: forTurn }).filter(chatInput),
    ({ turnId }) => turnId
  );
  const modelRuns = Map.groupBy(
    runs(view, { turnId: forTurn }),
    ({ turnId }) => turnId
  );
  const byRun = new Map<string, string>();
  const byTurn = new Map<
    string,
    { id: string; lastRun?: RunObservation; input?: string }[]
  >();
  const channels = new Map<string, string>();
  for (const [turnId, messages] of inputs) {
    if (!turnId) continue;
    const source = messages[0]?.source;
    if (!source || !("channel" in source)) continue;
    channels.set(turnId, source.channel);
    const base = `${turnId}:assistant`;
    let group: NonNullable<ReturnType<typeof byTurn.get>>[number] = {
      id: base,
    };
    const groups = [group];
    const consumed = messages.toSorted(
      (a, b) => (a.consumedAt ?? -1) - (b.consumedAt ?? -1)
    );
    for (const run of modelRuns.get(turnId) ?? []) {
      const input = consumed.findLast(
        (message) => (message.consumedAt ?? 0) <= run.requestedAt
      )?.deliveryId;
      if (input && group.lastRun && group.input && group.input !== input) {
        group = { id: `${base}:${input}`, input };
        groups.push(group);
      }
      group.input ??= input;
      group.lastRun = run;
      byRun.set(run.runId, group.id);
    }
    byTurn.set(turnId, groups);
  }
  return { byRun, byTurn, channels };
}

function progressText(call: CallObservation) {
  if (call.outcome !== "completed") return undefined;
  if (call.name === "send_message")
    return progressReceipt.safeParse(call.output).data?.text;
  if (call.name === "update-chat-task")
    return chatTaskUpdateAcknowledgementSchema.safeParse(call.output).data
      ?.acknowledgement;
  return undefined;
}

export function chatProgressForCall(view: SessionView, callId: string) {
  const settled = observedCall(view, callId);
  const turnId = settled?.turnId;
  if (!turnId || settled.kind !== "tool" || !progressText(settled))
    return undefined;
  return explicitProgress(
    settled,
    calls(view, { turnId, kind: "tool" }),
    replyGroups(view, turnId).byRun
  );
}

function explicitProgress(
  settled: CallObservation,
  tools: readonly CallObservation[],
  byRun: ReadonlyMap<string, string>
) {
  const text = progressText(settled);
  if (!text) return undefined;
  const base = `${settled.turnId ?? ""}:assistant`;
  const groupOf = ({ runId }: CallObservation) =>
    (runId ? byRun.get(runId) : undefined) ?? base;
  const group = groupOf(settled);
  const first = tools.find(
    (tool) =>
      groupOf(tool) === group &&
      ((tool.name === "send_message" &&
        (requestedPurpose.safeParse(tool.input).data?.purpose === "progress" ||
          progressText(tool) !== undefined)) ||
        (tool.name === "update-chat-task" && progressText(tool) !== undefined))
  );
  if (first?.callId !== settled.callId) return undefined;
  const ownsReply = tools.some((tool) => {
    if (tool.runId !== settled.runId || tool.callId === settled.callId)
      return false;
    if (
      taskHandoffTools.has(tool.name) ||
      tool.name === "send_price_chart" ||
      tool.name === "send-immediate-answer"
    )
      return true;
    if (tool.name === "send_message")
      return (
        requestedPurpose.safeParse(tool.input).data?.purpose === "final" ||
        sendMessageOutputSchema.safeParse(tool.output).data?.purpose === "final"
      );
    if (!isPriceLookup(tool.name) && !isChartTool(tool.name)) return false;
    const direct = directReplyOptions.safeParse(tool.input).data;
    return Boolean(direct?.reply_language ?? direct?.reply_format);
  });
  if (ownsReply) return undefined;
  return researchBubble(group, "progress", text, settled.endedAt);
}

export function sentMessages(view: SessionView, forTurn?: string) {
  const messagesByTurn = new Map<string, ChatDelivery[]>();
  const priceTurns = new Set<string>();
  const chartTurns = new Set<string>();
  const comparisons = new Map<
    string,
    Pick<ChatDelivery, "comparisonImageId" | "comparisonCallId">
  >();
  const chatCallsByTurn = new Map<string, CallObservation[]>();
  // Registered tasks render their own outcomes in the timeline, including failures.
  const unregisteredTasksByTurn = new Map<string, string[]>();
  const {
    byRun,
    byTurn,
    channels: interactiveTurns,
  } = replyGroups(view, forTurn);

  const toolCalls = calls(view, { kind: "tool", turnId: forTurn });
  const toolsByTurn = Map.groupBy(toolCalls, ({ turnId }) => turnId);
  for (const settled of toolCalls) {
    if (settled.turnId === undefined) continue;
    const turnMessageId =
      (settled.runId ? byRun.get(settled.runId) : undefined) ??
      `${settled.turnId}:assistant`;
    if (interactiveTurns.has(settled.turnId)) {
      const image = issuedComparisonImage(settled);
      if (image) comparisons.set(turnMessageId, { comparisonImageId: image });
      else if (offloadedComparisonCall(settled))
        comparisons.set(turnMessageId, { comparisonCallId: settled.callId });
    }
    if (interactiveTurns.has(settled.turnId) && isChartTool(settled.name)) {
      chartTurns.add(turnMessageId);
      const chart =
        settled.outcome === "completed" &&
        earlyChartReceipt.safeParse(settled.output).data;
      if (chart) {
        const id = turnMessageId;
        const messages = messagesByTurn.get(id) ?? [];
        messages.push({
          id: `${id}:chart:${chart.id}`,
          purpose: "immediate",
          timestamp: settled.endedAt,
          chart: { id: chart.id },
          parts: [],
        });
        messagesByTurn.set(id, messages);
      }
    }
    if (
      interactiveTurns.has(settled.turnId) &&
      (researchTools.has(settled.name) ||
        settled.name === "send-immediate-answer")
    ) {
      const chatCalls = chatCallsByTurn.get(turnMessageId) ?? [];
      chatCalls.push(settled);
      chatCallsByTurn.set(turnMessageId, chatCalls);
    }
    if (settled.state !== "completed") continue;
    if (interactiveTurns.has(settled.turnId) && progressText(settled)) {
      const progress = explicitProgress(
        settled,
        toolsByTurn.get(settled.turnId) ?? [],
        byRun
      );
      if (progress) {
        const messages = messagesByTurn.get(turnMessageId) ?? [];
        messages.push(progress);
        messagesByTurn.set(turnMessageId, messages);
        if (settled.name === "update-chat-task")
          unregisteredTasksByTurn.set(turnMessageId, []);
      }
      continue;
    }
    if (isPriceLookup(settled.name) && interactiveTurns.has(settled.turnId))
      priceTurns.add(turnMessageId);
    if (
      settled.name === "start-chat-task" &&
      !unregisteredTasksByTurn.has(turnMessageId)
    ) {
      unregisteredTasksByTurn.set(turnMessageId, []);
    } else if (settled.name === "start-chat-tasks") {
      const receipt = chatTaskGroupReceiptSchema.safeParse(settled.output);
      if (receipt.success) {
        unregisteredTasksByTurn.set(
          turnMessageId,
          receipt.data.tasks
            .filter((task) => task.taskId === null)
            .map((task) => task.title)
        );
      }
    }
    const result = toolResult(settled);
    const delivery = sendMessageToolResultSchema.safeParse(result);
    const reaction = reactToMessageToolResultSchema.safeParse(result);
    const parts: EveMessagePart[] = [];
    if (reaction.success) {
      if (reaction.data.output.operation !== "add") continue;
      parts.push({
        state: "done",
        text: reactionTextFor(reaction.data.output.type),
        type: "text",
      });
    } else if (delivery.success) {
      const { output } = delivery.data;
      const isInteractiveFinal =
        output.purpose === "final" && interactiveTurns.has(settled.turnId);
      const texts =
        output.kind === "link"
          ? [output.url]
          : (output.bubbles ??
            messageTextBubbles(
              output.text,
              isInteractiveFinal &&
                !singleMessageIntent.safeParse(settled.input).success,
              Boolean(output.attachments?.length)
            ));
      for (const text of texts) {
        parts.push({
          state: "done",
          text:
            isInteractiveFinal && output.kind === "message"
              ? markdownBullets(text)
              : text,
          type: "text",
        });
      }
      const attachments = output.kind === "message" ? output.attachments : [];
      for (const attachment of attachments ?? []) {
        parts.push({
          filename: attachment.name,
          mediaType: attachment.mimeType ?? defaultMediaType[attachment.kind],
          type: "file",
          url: attachment.url,
        });
      }
    } else {
      continue;
    }

    const messages = messagesByTurn.get(turnMessageId) ?? [];
    const message: ChatDelivery = {
      id: `${turnMessageId}:${settled.callId}`,
      parts,
      timestamp: settled.endedAt,
    };
    if (delivery.success) {
      const { output } = delivery.data;
      if (output.purpose) message.purpose = output.purpose;
      if (output.kind === "message" && output.keySources)
        message.keySources = output.keySources;
      if (output.kind === "message" && output.chartId) {
        // Older Telegram tool inputs lacked kind. A bare ID in those receipts
        // was only delivered when a chart tool issued it during the same turn.
        const legacyTelegram =
          interactiveTurns.get(settled.turnId) === "channel:telegram" &&
          !interactiveInput.safeParse(settled.input).success;
        if (
          !legacyTelegram ||
          output.reattachedChart ||
          calls(view, { kind: "tool", turnId: settled.turnId }).some(
            (call) =>
              call.outcome === "completed" &&
              isChartTool(call.name) &&
              issuedChart.safeParse(call.output).data?.id === output.chartId
          )
        )
          message.chart = { id: output.chartId };
      }
    }
    messages.push(message);
    messagesByTurn.set(turnMessageId, messages);
  }

  for (const turn of turns(view)) {
    const groups = byTurn.get(turn.turnId);
    if (!groups) continue;
    const turnMessages: ChatDelivery[] = [];
    for (const group of groups) {
      const { id } = group;
      const lastGroup = group === groups.at(-1);
      const earlierRun = lastGroup ? undefined : group.lastRun;
      const chatCalls = chatCallsByTurn.get(id) ?? [];
      const telegramHandoff = chatCalls.some(hasTelegramHandoff);
      const handoff = taskHandoff(id, chatCalls);
      const immediate = directAnswer(chatCalls) ?? handoff.answer;
      const delivered = messagesByTurn.get(id) ?? [];
      const messages = immediate
        ? withImmediateAnswer(
            delivered,
            id,
            immediate.text,
            immediate.timestamp
          )
        : delivered;
      const progress = immediate
        ? handoff.progress
        : researchProgress(
            view,
            id,
            chatCalls.find(
              (call) =>
                researchTools.has(call.name) &&
                (!taskHandoffTools.has(call.name) || !unsuccessfulHandoff(call))
            )
          );
      if (progress) messages.push(progress);

      messages.sort((a, b) =>
        (a.timestamp ?? "").localeCompare(b.timestamp ?? "")
      );
      const firstFinal = telegramHandoff
        ? undefined
        : messages.find((message) => message.purpose === "final");
      const firstProgress = immediate
        ? progress
        : messages.find(
            (message) =>
              message.purpose === "progress" &&
              (!firstFinal ||
                (message.timestamp ?? "") <= (firstFinal.timestamp ?? ""))
          );
      if (firstProgress) firstProgress.id = `${id}:progress`;
      const visible = messages.filter(
        (message) =>
          (message.purpose !== "progress" || message === firstProgress) &&
          (message.purpose !== "final" || message === firstFinal)
      );

      if (
        priceTurns.has(id) &&
        !visible.some((message) => message.purpose === "final")
      ) {
        const price = deliveredMarketPrices(view, turn.turnId, earlierRun);
        if (price)
          visible.push({
            id: `${id}:market-price`,
            parts: [{ type: "text", state: "done", text: price.text }],
            purpose: price.purpose,
            timestamp: earlierRun?.endedAt ?? turn.endedAt,
          });
      }

      if (
        chartTurns.has(id) &&
        !telegramHandoff &&
        !visible.some((message) => message.purpose === "final")
      ) {
        const chartReply = deliveredChart(view, turn.turnId, earlierRun);
        if (chartReply)
          visible.push({
            id: `${id}:chart`,
            parts: [{ type: "text", state: "done", text: chartReply.text }],
            chart: { id: chartReply.chartId },
            purpose: "final",
            timestamp: earlierRun?.endedAt ?? turn.endedAt,
          });
      }

      // Keep the original chart mounted when the later explanation cites it again.
      for (const message of visible) {
        if (
          message.purpose === "final" &&
          message.chart &&
          visible.some(
            (earlier) =>
              earlier.purpose === "immediate" &&
              earlier.chart?.id === message.chart?.id
          )
        ) {
          delete message.chart;
        }
      }

      const unregistered = unregisteredTasksByTurn.get(id);
      if (
        lastGroup &&
        turn.outcome === "completed" &&
        !telegramHandoff &&
        unregistered?.length !== 0 &&
        !visible.some(
          (message) =>
            message.purpose !== "progress" && message.purpose !== "immediate"
        )
      ) {
        const text = reply(view, turn.turnId)
          .flatMap((part) => {
            if (part.kind !== "text" || part.phase !== "reply") return [];
            if (byRun.get(part.runId) && byRun.get(part.runId) !== id)
              return [];
            const parsed = replyTextSchema.safeParse(part.value);
            return parsed.success ? [parsed.data] : [];
          })
          .filter(
            (value) =>
              value &&
              value !== "DELIVERY_COMPLETE" &&
              value !== "<eve-empty-delivery/>"
          )
          .join("\n\n");
        const fallback = unregistered?.length
          ? `${unregistered.join(", ")} 작업을 시작하지 못했어요.`
          : "답변을 보내지 못했어요. 다시 시도해 주세요.";
        visible.push({
          id: `${id}:final-reply`,
          parts: splitFinalReply(
            text && markdownBullets(text) !== immediate?.text ? text : fallback
          ).map((bubble) => ({
            state: "done",
            text: markdownBullets(bubble),
            type: "text",
          })),
          purpose: "final",
          timestamp: turn.endedAt,
        });
      }

      const comparison = comparisons.get(id);
      const answer = visible.find((m) => m.purpose === "final");
      if (comparison && answer && !handoff.progress && !telegramHandoff)
        Object.assign(answer, comparison);
      messagesByTurn.delete(id);
      if (groups.length > 1 && group.input) {
        for (const message of visible)
          message.originMessageId = `${group.input}:user`;
      }
      turnMessages.push(...visible);
    }
    if (turnMessages.length)
      messagesByTurn.set(`${turn.turnId}:assistant`, turnMessages);
  }

  for (const [id, messages] of messagesByTurn) {
    messagesByTurn.set(id, messages.flatMap(splitDeliveryBubbles));
  }
  return messagesByTurn;
}

function directAnswer(chatCalls: readonly CallObservation[]) {
  for (const call of chatCalls) {
    if (
      call.name !== "send-immediate-answer" ||
      call.error ||
      (call.outcome !== undefined && call.outcome !== "completed")
    )
      continue;
    const input = immediateAnswerInputSchema.safeParse(call.input);
    if (input.success) {
      return {
        text: markdownBullets(input.data.text),
        timestamp: call.startedAt,
      };
    }
  }
  return undefined;
}

function taskHandoff(messageId: string, chatCalls: readonly CallObservation[]) {
  let failed;
  let firstProgress;
  for (const call of chatCalls) {
    if (!taskHandoffTools.has(call.name)) continue;
    const input =
      call.name === "start-chat-tasks"
        ? chatTaskGroupHandoffHistorySchema.safeParse(call.input)
        : chatTaskHandoffHistorySchema.safeParse(call.input);
    if (!input.success) continue;
    // Saved mixed handoffs contain both messages in a single call.
    const answer = "immediateAnswer" in input.data &&
      input.data.immediateAnswer && {
        text: markdownBullets(input.data.immediateAnswer),
        timestamp: call.startedAt,
      };
    if (unsuccessfulHandoff(call)) {
      if (answer) failed = answer;
      continue;
    }
    const progress = researchBubble(
      messageId,
      "progress",
      input.data.acknowledgement,
      call.startedAt
    );
    if (answer) return { answer, progress };
    firstProgress ??= progress;
  }
  return { answer: failed, progress: firstProgress };
}

function unsuccessfulHandoff(call: CallObservation) {
  if (call.name === "start-chat-tasks" && call.state === "completed") {
    const receipt = chatTaskGroupReceiptSchema.safeParse(call.output);
    return (
      !receipt.success ||
      receipt.data.tasks.every(
        (task) => task.status === "failed" || task.status === "cancelled"
      )
    );
  }
  return (
    call.error !== undefined ||
    (call.outcome !== undefined && call.outcome !== "completed") ||
    unsuccessfulTaskResultSchema.safeParse(call.output).success
  );
}

function withImmediateAnswer(
  delivered: readonly ChatDelivery[],
  id: string,
  text: string,
  timestamp: string | undefined
) {
  const immediate = researchBubble(id, "immediate", text, timestamp);
  const answer = text.replaceAll(/\s+/gu, " ").trim();
  const messages = [immediate];
  for (const delivery of delivered) {
    let parts = delivery.parts;
    if (delivery.purpose === "final") {
      // The explicit send may have split the same answer into paragraphs or bubbles.
      // Preserve any following question or attachment from that send.
      let prefix = "";
      for (const [index, part] of parts.entries()) {
        if (part.type !== "text") break;
        prefix = (prefix + " " + part.text).replaceAll(/\s+/gu, " ").trim();
        if (!answer.startsWith(prefix)) break;
        if (prefix === answer) {
          parts = parts.slice(index + 1);
          if (
            delivery.timestamp &&
            (!immediate.timestamp || delivery.timestamp < immediate.timestamp)
          ) {
            immediate.timestamp = delivery.timestamp;
          }
          break;
        }
      }
    }
    if (parts.length || delivery.chart) {
      const remaining = { ...delivery, parts };
      if (delivery.chart && parts !== delivery.parts) {
        // Keep the chart between the already displayed answer and its follow-up.
        remaining.chart = { ...delivery.chart, beforeText: true };
      }
      messages.push(remaining);
    }
  }
  return messages;
}

function researchBubble(
  messageId: string,
  purpose: "immediate" | "progress",
  text: string,
  timestamp: string | undefined
): ChatDelivery {
  return {
    id: `${messageId}:${purpose}`,
    parts: [{ state: "done", text, type: "text" }],
    purpose,
    timestamp,
  };
}

function researchProgress(
  view: SessionView,
  messageId: string,
  research: CallObservation | undefined
): ChatDelivery | undefined {
  if (!research?.runId) return undefined;

  if (taskHandoffTools.has(research.name)) {
    const progress =
      research.name === "start-chat-tasks"
        ? chatTaskGroupHandoffHistorySchema.safeParse(research.input)
        : chatTaskProgressSchema.safeParse(research.input);
    if (progress.success) {
      return researchBubble(
        messageId,
        "progress",
        progress.data.acknowledgement,
        research.startedAt
      );
    }
  }
  for (const part of contentParts(view, {
    runId: research.runId,
    kind: "text",
  })) {
    if (
      part.phase !== "narration" ||
      part.interrupted ||
      !part.startedAt ||
      (research.startedAt && part.startedAt > research.startedAt)
    ) {
      continue;
    }
    const text = chatProgressTextSchema.safeParse(part.value);
    if (text.success) {
      return researchBubble(messageId, "progress", text.data, part.startedAt);
    }
  }
  return undefined;
}

export function chatTaskResultBubbles(text: string) {
  const { body, sources } = splitKeySources(text);
  return [...splitFinalReply(body).map(markdownBullets), ...sources];
}

function messageTextBubbles(
  text: string | undefined,
  isInteractiveFinal: boolean,
  hasAttachments: boolean
) {
  if (!text) return [];
  const bubbles = isInteractiveFinal
    ? splitFinalReply(text, hasAttachments)
    : [text];
  // Preserve authored line breaks when no new paragraph or bubble was added.
  return bubbles.length === 1 && bubbles[0] === text
    ? [text.replaceAll("\n", "  \n")]
    : bubbles;
}

function splitDeliveryBubbles(message: ChatDelivery) {
  const texts = message.parts.filter((part) => part.type === "text");
  if (texts.length < 2) return [message];

  const otherParts = message.parts.filter((part) => part.type !== "text");
  return texts.map((text, index) => {
    const last = index === texts.length - 1;
    const bubble: ChatDelivery = {
      chart: index === 0 ? message.chart : undefined,
      comparisonImageId: last ? message.comparisonImageId : undefined,
      comparisonCallId: last ? message.comparisonCallId : undefined,
      id: `${message.id}:bubble-${String(index + 1)}`,
      parts: last ? [text, ...otherParts] : [text],
      purpose: message.purpose,
      timestamp: message.timestamp,
      hideTimestamp: !last,
      originMessageId: message.originMessageId,
    };
    if (message.keySources?.includes(text.text))
      bubble.keySources = [text.text];
    return bubble;
  });
}

/**
 * The completed tool result shape the shared delivery schemas read: a v27
 * call carries its tool name on the call and its output on `call.settled`.
 */
function toolResult(settled: CallObservation) {
  return {
    kind: "tool-result" as const,
    output: settled.output,
    toolName: settled.name,
  };
}

const defaultMediaType = {
  audio: "audio/*",
  file: "application/octet-stream",
  image: "image/*",
  video: "video/*",
} as const;

const preview = z.object({
  state: z.literal("completed"),
  input: z.object({ showWhileWorking: z.literal(true) }),
  output: z.object({
    status: z.literal("available"),
    symbol: z.string().trim().min(1),
    price: z
      .string()
      .max(48)
      .regex(/^\d+(?:\.\d+)?$/u)
      .refine((value) => Number(value) > 0),
    unit: z.enum(["KRW", "USD", "POINTS"]),
    asOf: z.iso.datetime({ offset: true }),
  }),
});

export function pendingMarketQuotes(view: SessionView, turnId: string) {
  const quotes = new Map<string, z.infer<typeof preview>["output"]>();
  for (const call of calls(view, {
    kind: "tool",
    name: "get_market_quote",
    turnId,
  })) {
    const parsed = preview.safeParse(call);
    if (parsed.success) {
      const quote = parsed.data.output;
      quotes.set(quote.symbol, quote);
    }
  }
  return [...quotes.values()];
}
