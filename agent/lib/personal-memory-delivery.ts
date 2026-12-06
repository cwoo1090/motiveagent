import { deliveredChart } from "@shared/chat/chart-reply";
import { readWebChatPilot } from "@db/services/webchat-pilot";
import { deliveredMarketPrices } from "@shared/chat/market-price-reply";
import {
  calls,
  foldEvents,
  position,
  reply,
  turn,
  type SessionView,
} from "eve/events";
import type { SessionContext } from "eve/context";
import { invitedTelegramPrincipal } from "@agent/lib/telegram-principal";
import {
  runtimePersonalNoteNamespace,
  telegramNoteScopeKey,
} from "@agent/lib/personal-note-namespace";
import { completedTelegramReply } from "@agent/lib/telegram-reply";
import type { AccessScope } from "@shared/identity/access-scope";
import type { MemoryTurnCompletedContext } from "eve/memory";
import { sessions } from "eve/server";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import {
  capturePersonalNoteTurn,
  readPersonalNoteTurnView,
} from "@agent/lib/personal-note-evidence";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import { selectedFindingReply } from "@agent/lib/personal-memory-request";
import { processPersonalMemoryCapture } from "@agent/lib/process-personal-memory";
import { reportMemorySkip } from "@agent/lib/report-memory-skip";
import { enqueuePersonalMemoryCapture } from "@db/services/personal-memory-captures";
import { isSessionOwned } from "@db/services/sessions";
import { registerFilingMemoryScope } from "@db/services/filing-reviews";
import { registerPersonalReviewScope } from "@db/services/personal-reviews";
import { enrollPersonalDream } from "@db/services/personal-dreams";
import { settleWebChatTurnWithoutAnswer } from "@db/services/webchat-delivered";
import { isAcceptedWebChatTask } from "@agent/lib/webchat-visible-answer";
import { captureWebChatDelivery } from "@agent/lib/webchat-delivery-context";
import { env } from "@shared/environment";
import {
  immediateAnswerInputSchema,
  sendMessageToolResultSchema,
} from "@shared/chat/message-delivery";

function hasVisibleWebChatReply(view: SessionView, turnId: string) {
  const outcome = turn(view, turnId)?.outcome;
  if (outcome !== undefined && outcome !== "completed") return false;
  for (const call of calls(view, { turnId, kind: "tool" })) {
    if (call.outcome !== "completed") continue;
    if (call.name === "send_message") {
      const message = sendMessageToolResultSchema.safeParse({
        kind: "tool-result",
        toolName: call.name,
        output: call.output,
      });
      if (message.success && message.data.output.purpose !== "progress")
        return true;
    }
    if (
      call.name === "send-immediate-answer" &&
      immediateAnswerInputSchema.safeParse(call.input).success
    )
      return true;
    if (isAcceptedWebChatTask(call)) return true;
  }
  if (
    outcome === "completed" &&
    (deliveredChart(view, turnId) || deliveredMarketPrices(view, turnId))
  )
    return true;
  return reply(view, turnId).some((part) => {
    if (part.kind !== "text" || part.phase !== "reply" || part.interrupted)
      return false;
    const text = z.string().trim().min(1).safeParse(part.value);
    return (
      text.success &&
      text.data !== "DELIVERY_COMPLETE" &&
      text.data !== "<eve-empty-delivery/>"
    );
  });
}

async function visibleTurn(
  sessionId: string,
  turnId: string,
  abortSignal: AbortSignal
) {
  let view = await readPersonalNoteTurnView(sessionId, turnId, abortSignal);
  const observed = () =>
    hasVisibleWebChatReply(view, turnId) ||
    turn(view, turnId)?.status === "settled";
  if (!observed()) {
    // The completed-turn callback establishes success. A separate stream
    // reader can briefly lag even the final deliverable; only then follow it.
    const timeout = AbortSignal.timeout(2_000);
    const signal = AbortSignal.any([abortSignal, timeout]);
    try {
      for await (const event of sessions
        .attach(sessionId)
        .stream({ startIndex: position(view), follow: true, signal })) {
        view = foldEvents(view, [event]);
        if (observed()) break;
      }
    } catch (error) {
      if (!timeout.aborted || abortSignal.aborted) throw error;
    }
  }
  return hasVisibleWebChatReply(view, turnId) ? view : null;
}

// Eve invokes this phase only after the successful turn's stream commit. Its
// scope key is the exact key the next interactive recall will read.
export async function captureAfterWebChatDelivery(
  context: MemoryTurnCompletedContext
) {
  const { session, turn: completed, memory, abortSignal } = context;
  const caller = session.auth.current;
  // Telegram captures its turn after the Bot API acknowledges delivery.
  if (
    caller?.principalType !== "user" ||
    caller.attributes.conversationChannel === "telegram" ||
    !resolveModeValue(context, { interactive: true })
  )
    return;
  const scope = scopeFromPrincipal(caller);
  const value = memory.scope.value;
  if (
    !Array.isArray(value) ||
    value[0] !== scope.workspaceId ||
    value[1] !== scope.userId ||
    !(await isSessionOwned(scope, session.id))
  )
    return;

  const view = await visibleTurn(session.id, completed.id, abortSignal);
  const filings = env.MOTIVE_DART_RESEARCH === "1";
  const reviews = env.MOTIVE_PROACTIVE_REVIEW === "1";
  if (!view) {
    if (filings || reviews)
      await settleWebChatTurnWithoutAnswer(scope, session.id, completed.id);
    return;
  }
  await captureDeliveredTurn(
    view,
    session,
    completed,
    scope,
    memory.scope.namespace,
    memory.scope.key,
    filings,
    reviews
  );
}

// Called by the Telegram channel after the Bot API acknowledges the final text or chart.
export async function captureDeliveredTelegramTurn(
  { session, view }: Pick<SessionContext, "session"> & { view: SessionView },
  turnId: string
) {
  const caller = invitedTelegramPrincipal({ session });
  if (
    !caller ||
    session.turn.id !== turnId ||
    turn(view, turnId)?.outcome !== "completed" ||
    !completedTelegramReply(view, turnId) ||
    calls(view, { kind: "tool", turnId }).some(
      (call) =>
        call.name === "start-chat-task" || call.name === "start-chat-tasks"
    )
  )
    return;
  const scope = scopeFromPrincipal(caller);
  if (!(await isSessionOwned(scope, session.id))) return;
  const namespace = runtimePersonalNoteNamespace();
  const enrolled =
    env.MOTIVE_PROACTIVE_REVIEW === "1" &&
    (await readWebChatPilot(namespace, scope)).enabled;
  await captureDeliveredTurn(
    view,
    session,
    session.turn,
    scope,
    namespace,
    telegramNoteScopeKey(namespace, scope),
    enrolled && env.MOTIVE_DART_RESEARCH === "1",
    enrolled
  );
}

async function captureDeliveredTurn(
  view: SessionView,
  session: SessionContext["session"],
  completed: SessionContext["session"]["turn"],
  scope: AccessScope,
  namespace: string,
  key: string,
  filings: boolean,
  reviews: boolean
) {
  const caller = session.auth.current;
  if (!caller) return;
  const capture = capturePersonalNoteTurn(
    view,
    session.id,
    completed.id,
    scope.userId
  );
  const savedExplicitly = calls(view, {
    turnId: completed.id,
    kind: "tool",
    name: "notes__save",
  }).some(
    (call) =>
      call.outcome === "completed" &&
      z.object({ status: z.literal("saved") }).safeParse(call.output).success
  );
  const eligible =
    !capture.suppress && (capture.sources.length > 0 || savedExplicitly);
  const args = [namespace, scope, key, session.id] as const;
  await Promise.all([
    (filings || reviews) &&
      (async () => {
        if (eligible) {
          const registrations = await Promise.allSettled([
            ...(filings ? [registerFilingMemoryScope(...args)] : []),
            ...(reviews ? [registerPersonalReviewScope(...args)] : []),
          ]);
          if (registrations.some((result) => result.status === "rejected"))
            console.warn("[webchat] scope registration unavailable");
        }
        await captureWebChatDelivery(...args, completed.id, view);
      })().catch(() => {
        console.warn("[webchat] delivery baseline unavailable");
      }),
    eligible &&
      env.MOTIVE_MEMORY_DREAMING !== "0" &&
      enrollPersonalDream(...args).catch(() => {
        console.warn("[personal-dreaming] scope registration unavailable");
      }),
  ]);
  const identity = {
    sessionId: session.id,
    turnId: completed.id,
    turnSequence: completed.sequence,
  };
  if (capture.suppress) {
    const receipt = await enqueuePersonalMemoryCapture(scope, key, {
      ...identity,
      suppress: true,
      observedAt: capture.observedAt,
      sources: [],
    });
    reportMemorySkip(receipt);
    return;
  }
  if (
    !capture.sources.length ||
    caller.attributes.webChatFindingUnavailable === "1"
  )
    return;
  let sources = capture.sources;
  if (caller.attributes.webChatFindingId) {
    const findingReply = selectedFindingReply({ session });
    const messages = sources.filter((source) => source.kind === "user_message");
    const user = messages[0];
    // A steered/batched turn can contain different user messages. Attribute a
    // finding reply only when a single genuine delivery supplies its evidence.
    if (
      !findingReply ||
      caller.attributes.webChatFindingScopeKey !== key ||
      messages.length !== 1 ||
      !user
    )
      return;
    sources = [
      { ...user, findingReply },
      ...sources.filter((source) => source.kind === "tool_result"),
    ];
  }
  await enqueuePersonalMemoryCapture(scope, key, {
    ...identity,
    sources,
  });
  // The response is already committed. A pending row survives a failed
  // immediate claim or a preceding owner lease for subsequent recovery.
  await processPersonalMemoryCapture({
    scope,
    scopeKey: key,
    sessionId: session.id,
    turnId: completed.id,
  }).catch(() => {
    console.warn("[personal-memory] immediate capture unavailable");
  });
}
