import { and, desc, eq, lt } from "drizzle-orm";
import { db, telegramConversationResets as resets } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";

// Historical resets still determine the address of existing chats and replayed messages.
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
        eq(resets.workspaceId, scope.workspaceId),
        eq(resets.userId, scope.userId),
        eq(resets.topicId, topicId),
        messageId === undefined ? undefined : lt(resets.messageId, messageId)
      )
    )
    .orderBy(desc(resets.messageId))
    .limit(1);
  return lastReset?.id;
}
