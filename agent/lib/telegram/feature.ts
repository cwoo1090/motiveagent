import type { TelegramChannelConfig } from "eve/channels/telegram";
import { SessionNotActiveError } from "eve/client";
import type { Session } from "eve/sessions";
import {
  beginTelegramFeature,
  telegramConversationForMessage,
} from "@db/services/telegram-conversations";
import {
  cancelTelegramResearchTask,
  replacedTelegramTasks,
} from "@db/services/telegram-task-control";
import type { AccessScope } from "@shared/identity/access-scope";
import { stopChatTaskWorker } from "@shared/environment/internal-agent-request";

type Inbound = Parameters<NonNullable<TelegramChannelConfig["onMessage"]>>[0];

export async function endReplacedTelegramSession(session: Session) {
  try {
    // Ending the pinned session retires idle serve tasks and pending approvals.
    await session.end({
      reason: "A new Telegram research feature started.",
    });
    // The end control can close the stream without a delivery.settled receipt.
    for await (const event of session.stream({ startIndex: -1 })) {
      if (event.type === "session.ended") return;
    }
    throw new Error("The previous Telegram session did not confirm its end.");
  } catch (error) {
    if (!SessionNotActiveError.is(error)) throw error;
  }
}

export async function switchTelegramFeature(
  inbound: Pick<Inbound, "resolveConversation">,
  scope: AccessScope,
  topicId: number,
  messageId: number
) {
  const feature = await beginTelegramFeature(scope, topicId, messageId);
  if (feature?.start === undefined) return feature;
  const previous = await inbound.resolveConversation(feature.previous);
  if (previous) await endReplacedTelegramSession(previous);
  const tasks = await replacedTelegramTasks(
    scope,
    topicId,
    feature.previous,
    messageId
  );
  await Promise.all(
    tasks.map(async (task) => {
      if (await cancelTelegramResearchTask(scope, task.id, task.sessionId))
        await stopChatTaskWorker(task.id);
    })
  );
  return (await telegramConversationForMessage(scope, topicId)) ===
    feature.start
    ? feature
    : null;
}
