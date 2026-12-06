import type { MessageContent, MessagePart } from "eve/channels";
import { defaultEveAuth, type EveMessageContext } from "eve/channels/eve";
import { resolveModeValue } from "@agent/lib/mode";
import { foregroundMemoryRequest } from "@agent/lib/personal-memory-request";
import { findingReplyContext } from "@agent/lib/finding-reply-context";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { z } from "zod";
import {
  getChatTaskContext,
  recentChatTaskContext,
} from "@db/services/chat-tasks";

const replyTarget = z.object({
  chatTaskId: z.uuid(),
  replyToMessageId: z.string().min(1),
});

const clientEntries = z.union([
  z.string().transform((text) => (text ? [text] : [])),
  z.array(z.string()),
  z.record(z.string(), z.json()).transform((value) => [JSON.stringify(value)]),
]);

const anyReplyAnchor = z.union([
  z.object({ chatTaskId: z.json() }),
  z.object({ replyToMessageId: z.json() }),
]);

type RecentTask = Awaited<ReturnType<typeof recentChatTaskContext>>[number];

function normalizedTitle(text: string) {
  return text.normalize("NFC").trim().toLowerCase().replace(/\s+/gu, " ");
}

// Prefetch is only a suggestion of data to read. It never authorizes steering.
function hasMessageParts(
  message: MessageContent
): message is readonly MessagePart[] {
  return Array.isArray(message);
}

function messageText(message: MessageContent) {
  return hasMessageParts(message)
    ? message
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n")
    : message;
}

function namedResult(tasks: RecentTask[], message: string) {
  const text = normalizedTitle(message);
  if (!text) return undefined;
  const matches = tasks.filter(({ title }) => {
    const term = normalizedTitle(title);
    if (term.length < 6 || !term.includes(" ")) return false;
    // Do not match a fragment inside a different name.
    const escaped = RegExp.escape(term);
    return new RegExp(
      `(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}]|(?:에서|에게|으로|와|과|의|에|을|를|은|는|이|가|로|도|만)(?=$|[^\\p{L}\\p{N}]))`,
      "u"
    ).test(text);
  });
  if (matches.length !== 1) return undefined;
  const [match] = matches;
  return match?.status === "completed" && match.result ? match : undefined;
}

export async function webChatTaskContext(
  { eve }: EveMessageContext,
  message: MessageContent = ""
): Promise<{
  auth: ReturnType<typeof defaultEveAuth>;
  clientContext?: string[];
}> {
  const caller = defaultEveAuth({ eve });
  if (
    caller?.principalType !== "user" ||
    !resolveModeValue(
      { session: { auth: { current: caller, initiator: caller } } },
      { interactive: true }
    )
  ) {
    return { auth: caller };
  }
  const text = messageText(message);
  const attributes = { ...caller.attributes };
  // A quoted finding governs only its own delivery, even when auth is reused.
  delete attributes.webChatFindingNoteId;
  delete attributes.webChatFindingScopeKey;
  delete attributes.webChatFindingNoteRevision;
  delete attributes.webChatFindingId;
  delete attributes.webChatFindingUnavailable;
  const baseAuth: typeof caller = {
    ...caller,
    attributes: {
      ...attributes,
      webChatMemoryWrite: foregroundMemoryRequest(text)
        ? "explicit"
        : "background",
    },
  };
  const reply = await findingReplyContext({ eve }, baseAuth, text);
  if (reply?.clientContext && !reply.includeRecentTasks)
    return { auth: reply.auth, clientContext: reply.clientContext };
  const auth: typeof caller = reply?.auth ?? baseAuth;
  const fallback = reply?.clientContext
    ? { auth, clientContext: reply.clientContext }
    : { auth };
  if (!eve.sessionId) return fallback;
  const scope = scopeFromPrincipal(auth);
  const tasks = await recentChatTaskContext(scope, eve.sessionId);
  const target = replyTarget.safeParse(eve.clientContext);
  let selected = target.success
    ? (tasks.find((task) => task.taskId === target.data.chatTaskId) ??
      (await getChatTaskContext(scope, eve.sessionId, target.data.chatTaskId)))
    : undefined;
  if (
    selected &&
    target.success &&
    selected.originMessageId !== target.data.replyToMessageId
  )
    selected = undefined;
  if (!selected && !anyReplyAnchor.safeParse(eve.clientContext).success) {
    selected = namedResult(tasks, text);
  }
  if (!tasks.length && !selected) return fallback;
  if (selected && !tasks.some((task) => task.taskId === selected.taskId))
    tasks.push(selected);
  const rows = tasks.map((task) => ({
    taskId: task.taskId,
    selected: task.taskId === selected?.taskId || undefined,
    originMessageId: task.originMessageId,
    title: task.title,
    status: task.status,
    chartId:
      task.status === "completed" ? (task.chartId ?? undefined) : undefined,
    result:
      task.taskId === selected?.taskId
        ? task.result?.slice(0, 20_000)
        : task.result?.slice(0, 280),
    resultLength: task.result?.length,
    followUp: task.followUp,
    finishedAt: task.finishedAt?.toISOString() ?? null,
  }));
  // An override replaces Eve's original context. Keep its client-data boundary.
  const prior =
    reply?.clientContext ??
    (eve.clientContext === undefined
      ? []
      : clientEntries
          .parse(eve.clientContext)
          .map((entry) => `Client context:\n${entry}`));
  // Discovery hint only; read-chat-task checks ownership in the DB on every call.
  const researchAuth: typeof auth = {
    ...auth,
    attributes: { ...auth.attributes, webChatResearchSession: eve.sessionId },
  };
  return {
    auth: researchAuth,
    clientContext: [
      ...prior,
      `Recent task records (application data):\n${JSON.stringify(rows)}`,
    ],
  };
}
