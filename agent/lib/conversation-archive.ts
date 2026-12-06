import {
  calls,
  deliveries,
  reply,
  turn,
  type CallObservation,
  type JsonValue,
  type SessionView,
} from "eve/events";
import { z } from "zod";
import type { SessionStreamEvent } from "eve/client";
import { deliveredText } from "./content-text";
import { capturePersonalNoteTurn } from "./personal-note-evidence";
import { findingScopeCorrection } from "./personal-memory-request";
import { completedTelegramReply } from "./telegram-reply";
import {
  isAcceptedWebChatTask,
  visibleWebChatAnswer,
} from "./webchat-visible-answer";
import { sentMessages } from "@shared/chat/webchat-deliveries";
import type { AccessScope } from "@shared/identity/access-scope";
import type { ArchivedConversationTurn } from "@shared/personal-memory/transcript";
import {
  credentialText,
  mayRetainWebChatText,
  requestsNoRetention,
} from "@shared/personal-memory/retention";

const redacted = "[redacted]";
const secretField =
  /^(?:(?:.*_)?(?:password|passcode|secret|token|cookie|authorization|credentials?|api_key|private_key|secret_key|otp|cvv|cvc)|live_?view_?url|browser_?ws_?endpoint|init_?data|ticket)$/iu;

function archiveText(text: string) {
  if (
    credentialText.test(text) ||
    /(?:["'](?:password|passcode|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|cookie|otp)["']\s*:\s*["']|\b(?:my password is|my passcode is)\s+\S|\bBasic\s+[A-Za-z0-9+/]{12,}={0,2}\b)/iu.test(
      text
    ) ||
    /(?:\b(?:otp|password|verification code)\b|비밀번호|인증\s*(?:번호|코드))\s*(?:is\s+|[:=은는]\s*)?\d{4,8}\b/iu.test(
      text
    )
  )
    return redacted;
  return text
    .replace(/https?:\/\/[^\s<>"`\])]+/giu, (raw) => {
      const url = URL.parse(raw);
      if (
        !url ||
        url.username ||
        (url.pathname === "/telegram/vault" &&
          url.searchParams.has("request")) ||
        url.password ||
        (/(?:^|\.)kernel\.sh$/iu.test(url.hostname) &&
          url.pathname.startsWith("/browser/live/")) ||
        (url.hostname === "api.kernel.com" &&
          url.pathname === "/browser/remote") ||
        [...url.searchParams.keys()].some((key) =>
          /token|secret|password|signatur|credential|authorization|api.?key|^key$|^sig$|^ticket$|^code$|initdata/iu.test(
            key
          )
        )
      )
        return redacted;
      return raw;
    })
    .replaceAll("\u0000", "\uFFFD");
}

// Eve already validates the recursive JSON union at the stream boundary.
/* oxlint-disable anti-slop/no-runtime-typeof -- Traverse the already validated JSON value by its native variant. */
function archiveValue(value: JsonValue): JsonValue {
  if (typeof value === "string") return archiveText(value);
  if (Array.isArray(value)) return value.map(archiveValue);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]: [string, JsonValue]) => [
        key.replaceAll("\u0000", "\uFFFD"),
        secretField.test(
          key.replaceAll("-", "_").replace(/([a-z])([A-Z])/gu, "$1_$2")
        )
          ? redacted
          : archiveValue(item),
      ])
    );
  return value;
}

/* oxlint-enable anti-slop/no-runtime-typeof */

// Large payloads may be present on the committed fact but represented by a reference
// in the hook's compact view. Preserve null, missing and explicitly withheld values.
export function committedCallValues(events: readonly SessionStreamEvent[]) {
  const values = new Map<string, Pick<CallObservation, "input" | "output">>();
  for (const event of events) {
    if (event.type === "call.requested" && event.data.input !== undefined) {
      values.set(event.data.callId, {
        ...values.get(event.data.callId),
        input: event.data.input,
      });
    }
    if (event.type === "call.settled" && event.data.output !== undefined) {
      values.set(event.data.callId, {
        ...values.get(event.data.callId),
        output: event.data.output,
      });
    }
  }
  return values;
}

export function conversationTurnSnapshot(
  view: SessionView,
  scope: AccessScope,
  sessionId: string,
  turnId: string,
  values?: ReturnType<typeof committedCallValues>
): ArchivedConversationTurn | null {
  const outcome = turn(view, turnId)?.outcome;
  const telegram = scope.userId.startsWith("telegram:");
  const channel = telegram ? "channel:telegram" : "channel:eve";
  const incoming = deliveries(view, { turnId }).filter(
    (item) => item.parts?.length
  );
  if (
    !outcome ||
    !incoming.length ||
    incoming.some(
      (d) =>
        d.principal?.type !== "user" ||
        d.principal.id !== scope.userId ||
        !d.source ||
        !("channel" in d.source) ||
        d.source.channel !== channel ||
        d.source.hook !== undefined ||
        d.source.scheduleId !== undefined ||
        !d.startedAt
    )
  )
    return null;
  const capture = capturePersonalNoteTurn(
    view,
    sessionId,
    turnId,
    scope.userId
  );
  if (
    capture.suppress ||
    incoming.some((d) => requestsNoRetention(deliveredText(d.parts ?? [])))
  )
    return null;
  const observed = calls(view, { kind: "tool", turnId });
  if (
    observed.some((call) => call.name === "run_browser") &&
    incoming.some((d) => /^\s*\d{4,8}\s*$/u.test(deliveredText(d.parts ?? [])))
  )
    return null;
  const users = incoming.map((d) => ({
    kind: "user_message" as const,
    sourceId: `message:${d.deliveryId}`,
    sessionId,
    observedAt: d.startedAt ?? "",
    text: archiveText(deliveredText(d.parts ?? [])),
  }));
  const attachments = incoming.flatMap((d) => {
    const files = (d.parts ?? []).flatMap((p) =>
      p.kind === "file"
        ? [
            {
              mediaType: p.mediaType,
              ...(p.filename && { filename: archiveText(p.filename) }),
              ...(p.size !== undefined && { size: p.size }),
            },
          ]
        : []
    );
    return files.length ? [{ sourceId: `message:${d.deliveryId}`, files }] : [];
  });
  const completed = observed.filter((c) => c.outcome === "completed");
  const sent = sentMessages(view, turnId);
  const progress = (sent.get(`${turnId}:assistant`) ?? [])
    .filter((message) => message.purpose === "progress")
    .map((message) => ({
      id: message.id,
      at: message.timestamp,
      text: message.parts
        .flatMap((part) =>
          part.type === "text" ? [archiveText(part.text)] : []
        )
        .join("\n"),
    }));
  const web = telegram
    ? null
    : visibleWebChatAnswer(view, turnId, completed, sent);
  const tg = telegram ? completedTelegramReply(view, turnId) : null;
  const answers = tg
    ? (tg.bubbles ?? [tg.text])
    : (web?.answers ??
      reply(view, turnId).flatMap((p) =>
        p.phase === "reply" ? (z.string().safeParse(p.value).data ?? []) : []
      ));
  const reviewable =
    outcome === "completed" &&
    !attachments.length &&
    capture.sources.filter((s) => s.kind === "user_message").length ===
      users.length &&
    incoming.every((d) => {
      const text = deliveredText(d.parts ?? []);
      return (
        mayRetainWebChatText(text) &&
        text === archiveText(text) &&
        !findingScopeCorrection(text)
      );
    }) &&
    (telegram ? !!tg?.text : !!web || completed.some(isAcceptedWebChatTask)) &&
    !web?.visible.some((m) => m.parts.some((p) => p.type !== "text")) &&
    answers.every(
      (text) => mayRetainWebChatText(text) && text === archiveText(text)
    );
  const toolCalls = observed.map((c) => {
    const raw = values?.get(c.callId);
    const input = c.inputRef?.withheld
      ? undefined
      : raw?.input !== undefined
        ? raw.input
        : c.input;
    const output = c.outputRef?.withheld
      ? undefined
      : raw?.output !== undefined
        ? raw.output
        : c.output;
    if (
      (input === undefined && c.inputRef && !c.inputRef.withheld) ||
      (output === undefined && c.outputRef && !c.outputRef.withheld)
    )
      throw new Error("Referenced tool payload is unavailable for archival.");
    return {
      callId: c.callId,
      name: c.name,
      startedAt: c.startedAt,
      endedAt: c.endedAt,
      outcome: c.outcome,
      withheldInput: c.inputRef?.withheld,
      withheldOutput: c.outputRef?.withheld,
      input: input === undefined ? undefined : archiveValue(input),
      output: output === undefined ? undefined : archiveValue(output),
      error: c.error && {
        code: c.error.code,
        message: archiveText(c.error.message),
      },
    };
  });
  return {
    outcome,
    users,
    attachments,
    progress,
    answers: answers.map(archiveText),
    toolCalls,
    reviewable,
  };
}
