import { and, eq, inArray } from "drizzle-orm";
import { agentSessions, conversationTurns, db } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";

function ownedSession(scope: AccessScope, sessionId: string) {
  return and(
    eq(agentSessions.sessionId, sessionId),
    eq(agentSessions.workspaceId, scope.workspaceId),
    eq(agentSessions.createdByUserId, scope.userId)
  );
}

export async function storeConversationTurns(
  scope: AccessScope,
  sessionId: string,
  turns: Omit<typeof conversationTurns.$inferInsert, "sessionId">[]
) {
  if (!turns.length) return;
  await db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: agentSessions.sessionId })
      .from(agentSessions)
      .where(ownedSession(scope, sessionId))
      .for("key share");
    if (!owner) throw new Error("Conversation is unavailable for this user.");
    await tx
      .insert(conversationTurns)
      .values(turns.map((turn) => ({ ...turn, sessionId })))
      .onConflictDoNothing();
  });
}

export async function readConversationTurns(
  scope: AccessScope,
  sessionId: string,
  turnIds: string[]
) {
  if (!turnIds.length) return [];
  return db
    .select({
      turnId: conversationTurns.turnId,
      turnSequence: conversationTurns.turnSequence,
      transcript: conversationTurns.transcript,
    })
    .from(conversationTurns)
    .innerJoin(
      agentSessions,
      eq(agentSessions.sessionId, conversationTurns.sessionId)
    )
    .where(
      and(
        ownedSession(scope, sessionId),
        inArray(conversationTurns.turnId, turnIds)
      )
    );
}
