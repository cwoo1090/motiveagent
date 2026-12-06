import { completedTelegramReply } from "./telegram-reply";
import {
  calls,
  deliveries,
  emptySessionView,
  foldEvents,
  position,
  turn,
  type SessionView,
} from "eve/events";
import { sessions } from "eve/server";
import { z } from "zod";
import { deliveredText } from "@agent/lib/content-text";
import { visibleWebChatAnswer } from "@agent/lib/webchat-visible-answer";
import { capturePersonalNoteTurn } from "@agent/lib/personal-note-evidence";
import {
  canBackfillWebChatDelivery,
  recordWebChatDeliveredTurns,
  settleWebChatTurnWithoutAnswer,
} from "@db/services/webchat-delivered";
import { sentMessages } from "@shared/chat/webchat-deliveries";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import type { AccessScope } from "@shared/identity/access-scope";

const readNote = z.object({ id: z.uuid(), kind: z.literal("research") });
const savedNote = z.object({ id: z.uuid(), status: z.literal("saved") });

function receipt(
  view: SessionView,
  sessionId: string,
  turnId: string,
  userId: string,
  messages: ReturnType<typeof sentMessages>
) {
  const incoming = deliveries(view, { turnId }).filter(
    (item) =>
      item.principal?.type === "user" &&
      item.principal.id === userId &&
      item.parts?.length &&
      item.source &&
      "channel" in item.source &&
      item.source.channel ===
        (userId.startsWith("telegram:") ? "channel:telegram" : "channel:eve") &&
      !item.source.hook &&
      !item.source.scheduleId
  );
  if (!incoming.length) return null;
  const question = incoming.map((d) => deliveredText(d.parts ?? [])).join("\n");
  const completedCalls = calls(view, { turnId, kind: "tool" }).filter(
    (c) => c.outcome === "completed"
  );
  const relatedNoteIds = new Set<string>();
  let explicitlySaved = false;
  for (const call of completedCalls) {
    if (call.name === "notes__read") {
      const result = readNote.safeParse(call.output);
      if (result.success) relatedNoteIds.add(result.data.id);
    }
    if (call.name === "notes__save") {
      const result = savedNote.safeParse(call.output);
      if (result.success) {
        explicitlySaved = true;
        relatedNoteIds.add(result.data.id);
      }
    }
  }
  const telegram = userId.startsWith("telegram:")
    ? completedTelegramReply(view, turnId)
    : undefined;
  const answer = telegram
    ? {
        answers: telegram.bubbles ?? [telegram.text],
        visible: [],
        deliveredAt: turn(view, turnId)?.endedAt,
      }
    : visibleWebChatAnswer(view, turnId, completedCalls, messages);
  if (!answer?.deliveredAt) return null;
  const { answers, visible, deliveredAt } = answer;
  const record = {
    turnId,
    originMessageIds: incoming.slice(-8).map((d) => `message:${d.deliveryId}`),
    relatedNoteIds: [...relatedNoteIds].slice(0, 16),
    deliveredAt: new Date(deliveredAt),
  };
  const capture = capturePersonalNoteTurn(view, sessionId, turnId, userId);
  // Keep only a content-free watermark when the user's actual subsequent
  // exchange cannot safely be compared. This prevents announcing stale news.
  const safe =
    !capture.suppress &&
    (explicitlySaved ||
      capture.sources.some((s) => s.kind === "user_message")) &&
    incoming.length <= 8 &&
    !incoming.some((d) => d.parts?.some((p) => p.kind !== "text")) &&
    question.length <= 4_000 &&
    mayRetainWebChatText(question) &&
    answers.length > 0 &&
    !visible.some((m) => m.parts.some((p) => p.type !== "text")) &&
    answers.every(mayRetainWebChatText) &&
    answers.join("\n\n").length <= 24_000;
  const chart = telegram?.chartId
    ? { id: telegram.chartId }
    : visible.find((message) => message.purpose === "final")?.chart;
  return safe
    ? { ...record, question, answers, ...(chart && { chartId: chart.id }) }
    : { ...record, question: "", answers: [] };
}

export async function captureWebChatDelivery(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  turnId: string,
  view: SessionView
) {
  // The successful capture callback may arrive just before its independent
  // stream mirror exposes all of the final turn. A partial receipt could omit
  // an intervening final answer.
  if (!turn(view, turnId)?.outcome) {
    const timeout = AbortSignal.timeout(2_000);
    try {
      for await (const event of sessions.attach(sessionId).stream({
        startIndex: position(view),
        follow: true,
        signal: timeout,
      })) {
        view = foldEvents(view, [event]);
        if (turn(view, turnId)?.outcome) break;
      }
    } catch (error) {
      if (!timeout.aborted) throw error;
    }
  }
  if (turn(view, turnId)?.outcome !== "completed") return;
  const result = receipt(
    view,
    sessionId,
    turnId,
    scope.userId,
    sentMessages(view)
  );
  if (!result) return settleWebChatTurnWithoutAnswer(scope, sessionId, turnId);
  await recordWebChatDeliveredTurns(namespace, scope, scopeKey, sessionId, [
    result,
  ]);
}

// A missing baseline can be recovered from a bounded window of the original
// authenticated conversation. Expired historical streams leave durable
// receipts intact. In-flight user instructions hold a proposed publication.
async function refreshReceipts(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  sourceId: string,
  requireAnchor: boolean,
  signal?: AbortSignal
) {
  if (
    !sourceId.startsWith("message:") ||
    !(await canBackfillWebChatDelivery(
      namespace,
      scope,
      scopeKey,
      sessionId,
      sourceId
    ))
  )
    return false;
  const timeout = AbortSignal.timeout(2_000);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const events = [];
    for await (const event of sessions
      .attach(sessionId)
      .stream({ startIndex: -512, follow: false, signal: bounded })) {
      events.push(event);
      if (events.length > 4_096) return false;
    }
    const view = foldEvents(emptySessionView(), events);
    const incoming = deliveries(view).filter(
      (item) =>
        item.principal?.type === "user" &&
        item.principal.id === scope.userId &&
        item.source &&
        "channel" in item.source &&
        item.source.channel === "channel:eve" &&
        !item.source.hook &&
        !item.source.scheduleId
    );
    if (
      !requireAnchor &&
      incoming.some((item) => !item.turnId || !turn(view, item.turnId)?.outcome)
    )
      return false;
    const starts = new Set(
      events.flatMap((e) => (e.type === "turn.started" ? [e.data.turnId] : []))
    );
    const messages = sentMessages(view);
    const rows = [...starts].flatMap((t) => {
      if (turn(view, t)?.outcome !== "completed") return [];
      const row = receipt(view, sessionId, t, scope.userId, messages);
      return row ? [row] : [];
    });
    const anchor = rows.find((row) => row.originMessageIds.includes(sourceId));
    if (requireAnchor && !anchor) return false;
    const recent = rows
      .filter(
        (row) =>
          row !== anchor && (!anchor || row.deliveredAt >= anchor.deliveredAt)
      )
      .slice(-6);
    await recordWebChatDeliveredTurns(
      namespace,
      scope,
      scopeKey,
      sessionId,
      [...(anchor ? [anchor] : []), ...recent],
      false
    );
    return !bounded.aborted;
  } catch (error) {
    signal?.throwIfAborted();
    const sdkError = z.object({ message: z.string() }).safeParse(error);
    if (
      !requireAnchor &&
      sdkError.success &&
      sdkError.data.message.startsWith(
        "Unsupported in eve: @workflow/core createWorld()"
      )
    )
      return true;
    const status = z.object({ status: z.number() }).safeParse(error);
    // The public SDK can discard session payloads under its retention policy.
    return (
      !requireAnchor &&
      status.success &&
      (status.data.status === 404 || status.data.status === 410)
    );
  }
}

export function backfillWebChatDelivery(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  sourceId: string,
  signal?: AbortSignal
) {
  return refreshReceipts(
    namespace,
    scope,
    scopeKey,
    sessionId,
    sourceId,
    true,
    signal
  );
}

export function refreshWebChatDelivery(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  sourceId: string,
  signal?: AbortSignal
) {
  return refreshReceipts(
    namespace,
    scope,
    scopeKey,
    sessionId,
    sourceId,
    false,
    signal
  );
}
