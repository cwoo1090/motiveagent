import { and, desc, eq, lt } from "drizzle-orm";
import {
  db,
  telegramConversationResets as resets,
  workspaceMemberships,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import { ensureScope } from "./scope";

function inTopic(scope: AccessScope, topicId: number) {
  return and(
    eq(resets.workspaceId, scope.workspaceId),
    eq(resets.userId, scope.userId),
    eq(resets.topicId, topicId)
  );
}

export async function beginTelegramFeature(
  scope: AccessScope,
  topicId: number,
  messageId: number
) {
  // A conversation start records the last excluded message. The command itself
  // must be routable in the new conversation, including on a webhook retry.
  const boundary = messageId - 1;
  await ensureScope(scope);
  return db.transaction(async (tx) => {
    await tx
      .select({ id: workspaceMemberships.userId })
      .from(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, scope.workspaceId),
          eq(workspaceMemberships.userId, scope.userId)
        )
      )
      .for("update");
    const [latest] = await tx
      .select({ id: resets.messageId })
      .from(resets)
      .where(inTopic(scope, topicId))
      .orderBy(desc(resets.messageId))
      .limit(1);
    if (!boundary)
      return latest ? null : { start: undefined, previous: undefined };
    if (!latest || latest.id < boundary) {
      await tx
        .insert(resets)
        .values({ ...scope, topicId, messageId: boundary });
      return { start: boundary, previous: latest?.id };
    }
    if (latest.id > boundary) {
      const [recorded] = await tx
        .select({ id: resets.messageId })
        .from(resets)
        .where(and(inTopic(scope, topicId), eq(resets.messageId, boundary)));
      if (!recorded) return null;
    }
    // Retry cleanup against the predecessor, never the command's own session.
    const [previous] = await tx
      .select({ id: resets.messageId })
      .from(resets)
      .where(and(inTopic(scope, topicId), lt(resets.messageId, boundary)))
      .orderBy(desc(resets.messageId))
      .limit(1);
    return { start: boundary, previous: previous?.id };
  });
}

export async function telegramConversationForMessage(
  scope: AccessScope,
  topicId: number,
  messageId?: number
) {
  const [lastReset] = await db
    .select({ id: resets.messageId })
    .from(resets)
    .where(
      and(
        inTopic(scope, topicId),
        messageId === undefined ? undefined : lt(resets.messageId, messageId)
      )
    )
    .orderBy(desc(resets.messageId))
    .limit(1);
  return lastReset?.id;
}
