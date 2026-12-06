import { and, desc, eq, lt, sql } from "drizzle-orm";
import { agentSessions, db, telegramMessageAnchors as anchors } from "@db";
import {
  accessScopeForUser,
  type AccessScope,
} from "@shared/identity/access-scope";

function telegramOwner(scope: AccessScope) {
  return (
    /^telegram:[1-9]\d{0,15}$/u.test(scope.userId) &&
    accessScopeForUser(scope.userId).workspaceId === scope.workspaceId
  );
}

type Anchor = Pick<
  typeof anchors.$inferInsert,
  "topicId" | "sessionId" | "chartId" | "findingId" | "taskId"
> & { messageId: string; conversationStart?: number };

export async function saveTelegramMessageAnchor(
  scope: AccessScope,
  anchor: Anchor
) {
  if (
    !telegramOwner(scope) ||
    !/^[1-9]\d*$/u.test(anchor.messageId) ||
    !Number.isSafeInteger(Number(anchor.messageId))
  )
    throw new Error("Invalid private Telegram message anchor.");
  // Insert from a scoped session so an invalid caller cannot reserve the
  // legitimate recipient's message ID, even if concurrent with delivery.
  await db
    .insert(anchors)
    .select(
      db
        .select({
          workspaceId: agentSessions.workspaceId,
          userId: agentSessions.createdByUserId,
          topicId: sql<number>`${anchor.topicId}::bigint`.as("topic_id"),
          conversationStart:
            sql<number>`${anchor.conversationStart ?? 0}::bigint`.as(
              "conversation_start"
            ),
          messageId: sql<number>`${Number(anchor.messageId)}::bigint`.as(
            "message_id"
          ),
          sessionId: agentSessions.sessionId,
          chartId: sql<string | null>`${anchor.chartId ?? null}::uuid`.as(
            "chart_id"
          ),
          findingId: sql<string | null>`${anchor.findingId ?? null}::text`.as(
            "finding_id"
          ),
          taskId: sql<string | null>`${anchor.taskId ?? null}::uuid`.as(
            "task_id"
          ),
        })
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.sessionId, anchor.sessionId),
            eq(agentSessions.workspaceId, scope.workspaceId),
            eq(agentSessions.createdByUserId, scope.userId)
          )
        )
    )
    .onConflictDoNothing();
}

function owned(scope: AccessScope) {
  return and(
    eq(anchors.workspaceId, scope.workspaceId),
    eq(anchors.userId, scope.userId),
    eq(agentSessions.workspaceId, scope.workspaceId),
    eq(agentSessions.createdByUserId, scope.userId)
  );
}

export async function readTelegramSessionDestination(
  scope: AccessScope,
  sessionId: string
) {
  if (!telegramOwner(scope)) return undefined;
  const [row] = await db
    .select({
      topicId: anchors.topicId,
      conversationStart: anchors.conversationStart,
    })
    .from(anchors)
    .innerJoin(agentSessions, eq(anchors.sessionId, agentSessions.sessionId))
    .where(and(owned(scope), eq(anchors.sessionId, sessionId)))
    .orderBy(desc(anchors.messageId))
    .limit(1);
  return row && { chatId: scope.userId.slice("telegram:".length), ...row };
}

export async function readTelegramMessageAnchor(
  scope: AccessScope,
  topicId: number,
  conversationStart: number,
  messageId: string,
  previous = false
) {
  if (
    !telegramOwner(scope) ||
    !/^[1-9]\d*$/u.test(messageId) ||
    !Number.isSafeInteger(Number(messageId))
  )
    return undefined;
  const [row] = await db
    .select({
      sessionId: anchors.sessionId,
      chartId: anchors.chartId,
      findingId: anchors.findingId,
      taskId: anchors.taskId,
    })
    .from(anchors)
    .innerJoin(agentSessions, eq(anchors.sessionId, agentSessions.sessionId))
    .where(
      and(
        owned(scope),
        eq(anchors.topicId, topicId),
        eq(anchors.conversationStart, conversationStart),
        previous
          ? lt(anchors.messageId, Number(messageId))
          : eq(anchors.messageId, Number(messageId))
      )
    )
    .orderBy(desc(anchors.messageId))
    .limit(1);
  return row;
}

export async function hasTelegramSessionChart(
  scope: AccessScope,
  sessionId: string,
  chartId: string
) {
  if (!telegramOwner(scope)) return false;
  const [row] = await db
    .select({ id: anchors.chartId })
    .from(anchors)
    .innerJoin(agentSessions, eq(anchors.sessionId, agentSessions.sessionId))
    .where(
      and(
        owned(scope),
        eq(anchors.sessionId, sessionId),
        eq(anchors.chartId, chartId)
      )
    )
    .limit(1);
  return Boolean(row);
}
