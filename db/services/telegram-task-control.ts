import { cancelChatTask } from "./chat-tasks";
import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { chatTasks, db, telegramTaskDeliveries } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";

// Slash commands arrive before Eve resolves the session. Match the same private
// user, topic and reset epoch as the original handoff. The native message ID
// keeps a replayed stop from selecting a task started by a later message.
function tasksBeforeMessage(
  scope: AccessScope,
  topicId: number,
  conversationStart: number | undefined,
  beforeMessageId: number
) {
  return and(
    eq(chatTasks.workspaceId, scope.workspaceId),
    eq(chatTasks.createdByUserId, scope.userId),
    eq(telegramTaskDeliveries.chatId, scope.userId.slice("telegram:".length)),
    eq(telegramTaskDeliveries.topicId, topicId),
    conversationStart === undefined
      ? isNull(telegramTaskDeliveries.conversationStart)
      : eq(telegramTaskDeliveries.conversationStart, conversationStart),
    lt(telegramTaskDeliveries.messageId, beforeMessageId)
  );
}

export function runningTelegramTasks(
  scope: AccessScope,
  topicId: number,
  conversationStart: number | undefined,
  beforeMessageId: number,
  taskId?: string
) {
  return db
    .select({
      id: chatTasks.id,
      title: chatTasks.title,
      sessionId: chatTasks.chatSessionId,
    })
    .from(chatTasks)
    .innerJoin(
      telegramTaskDeliveries,
      eq(telegramTaskDeliveries.taskId, chatTasks.id)
    )
    .where(
      and(
        tasksBeforeMessage(scope, topicId, conversationStart, beforeMessageId),
        eq(chatTasks.status, "running"),
        taskId ? eq(chatTasks.id, taskId) : undefined
      )
    )
    .orderBy(chatTasks.createdAt)
    .limit(10);
}

export function replacedTelegramTasks(
  scope: AccessScope,
  topicId: number,
  conversationStart: number | undefined,
  beforeMessageId: number
) {
  // Include cancelled rows so a transport retry can finish stopping a worker.
  return db
    .select({ id: chatTasks.id, sessionId: chatTasks.chatSessionId })
    .from(chatTasks)
    .innerJoin(
      telegramTaskDeliveries,
      eq(telegramTaskDeliveries.taskId, chatTasks.id)
    )
    .where(
      and(
        tasksBeforeMessage(scope, topicId, conversationStart, beforeMessageId),
        inArray(chatTasks.status, ["running", "cancelled"])
      )
    );
}

// An explicit user stop has its own confirmation. Suppress the worker cancellation
// notification in the same transaction so recovery cannot send a duplicate.
export function cancelTelegramResearchTask(
  scope: AccessScope,
  taskId: string,
  sessionId: string
) {
  return db.transaction(async (tx) => {
    const id = await cancelChatTask(scope, taskId, sessionId, tx);
    if (id)
      await tx
        .update(telegramTaskDeliveries)
        .set({ state: "suppressed", claimId: null })
        .where(eq(telegramTaskDeliveries.taskId, id));
    return id;
  });
}

/** A handoff can outlive the incoming delivery. Follow only this question's workers. */
export async function hasRunningTelegramReply(
  sessionId: string,
  chatId: string,
  topicId: number,
  messageId: number
) {
  const [task] = await db
    .select({ id: chatTasks.id })
    .from(chatTasks)
    .innerJoin(
      telegramTaskDeliveries,
      eq(telegramTaskDeliveries.taskId, chatTasks.id)
    )
    .where(
      and(
        eq(chatTasks.chatSessionId, sessionId),
        eq(chatTasks.status, "running"),
        eq(telegramTaskDeliveries.chatId, chatId),
        eq(telegramTaskDeliveries.topicId, topicId),
        eq(telegramTaskDeliveries.messageId, messageId)
      )
    )
    .limit(1);
  return Boolean(task);
}
