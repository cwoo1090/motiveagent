import {
  and,
  arrayContains,
  arrayOverlaps,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  gt,
  lt,
  not,
  notExists,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  agentSessions,
  chats,
  chartCloseWatches,
  chatTasks,
  db,
  filingMemoryScopes,
  personalMemoryCaptures,
  personalMemoryWatermarks,
  personalNotes,
  personalReviewScopes,
  webChatPilotEnrollments,
  webChatDeliveredTurns as delivered,
} from "@db";
import { canEnrollForReview, reviewChannel } from "./webchat-pilot";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import type { ChatTaskMemoryHandoff } from "@shared/personal-memory/schema";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import {
  erasePersonalReviewHistory,
  touchPersonalReview,
} from "./personal-reviews";

type DeliveredTurn = Pick<
  typeof delivered.$inferInsert,
  | "turnId"
  | "originMessageIds"
  | "relatedNoteIds"
  | "question"
  | "answers"
  | "deliveredAt"
  | "chartId"
>;

function owner(namespace: string, scope: AccessScope, scopeKey: string) {
  return and(
    eq(delivered.namespace, namespace),
    eq(delivered.workspaceId, scope.workspaceId),
    eq(delivered.userId, scope.userId),
    eq(delivered.scopeKey, scopeKey)
  );
}

async function enrolledNamespace(
  executor: Pick<typeof db, "select">,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  condition?: SQL
) {
  const telegram = scope.userId.startsWith("telegram:");
  if (telegram && !canEnrollForReview(scope)) return undefined;
  const namespaceOf = (
    table: typeof filingMemoryScopes | typeof personalReviewScopes
  ) =>
    executor
      .select({ namespace: table.namespace })
      .from(table)
      .where(
        and(
          eq(table.workspaceId, scope.workspaceId),
          eq(table.userId, scope.userId),
          eq(table.scopeKey, scopeKey)
        )
      );
  const reviewedChat = namespaceOf(personalReviewScopes).innerJoin(
    chats,
    and(
      eq(chats.sessionId, sessionId),
      eq(chats.workspaceId, scope.workspaceId),
      eq(chats.channel, reviewChannel(scope))
    )
  );
  const enrolled = namespaceOf(filingMemoryScopes)
    .union(reviewedChat)
    .as("enrolled_scopes");
  const rows = await executor
    .select({
      namespace: enrolled.namespace,
      enabled: telegram
        ? exists(
            executor
              .select({ id: webChatPilotEnrollments.userId })
              .from(webChatPilotEnrollments)
              .where(
                and(
                  eq(webChatPilotEnrollments.namespace, enrolled.namespace),
                  eq(webChatPilotEnrollments.workspaceId, scope.workspaceId),
                  eq(webChatPilotEnrollments.userId, scope.userId)
                )
              )
          )
        : sql<boolean>`true`,
    })
    .from(enrolled)
    .innerJoin(
      agentSessions,
      and(
        eq(agentSessions.workspaceId, scope.workspaceId),
        eq(agentSessions.createdByUserId, scope.userId),
        eq(agentSessions.sessionId, sessionId)
      )
    )
    .where(condition)
    .limit(2);
  // A key must identify exactly one deployment even when both pilots run.
  return rows.length === 1 && rows[0]?.enabled ? rows[0].namespace : undefined;
}

export async function canBackfillWebChatDelivery(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  sourceId: string
) {
  if ((await enrolledNamespace(db, scope, scopeKey, sessionId)) !== namespace)
    return false;
  const [active] = await db
    .select({ id: personalNotes.id })
    .from(personalNotes)
    .where(
      and(
        eq(personalNotes.workspaceId, scope.workspaceId),
        eq(personalNotes.userId, scope.userId),
        eq(personalNotes.scopeKey, scopeKey),
        isNotNull(personalNotes.content),
        or(
          sql`${personalNotes.questionOrigin}->>'sessionId' = ${sessionId} and ${personalNotes.questionOrigin}->>'sourceId' = ${sourceId}`,
          sql`exists (select 1 from jsonb_array_elements(${personalNotes.content}->'sources') as src where src->>'kind'='user_message'
          and src->>'sessionId' = ${sessionId} and src->>'sourceId' = ${sourceId})`
        )
      )
    )
    .limit(1);
  return !!active;
}

const activeTurnMs = 15 * 60_000;

// A completed turn may not yet have reached the retained-receipt callback.
// Mark the already-enrolled owner before model work so the autonomous gate
// cannot mistake the old transcript for a current one during this interval.
export async function markWebChatTurnPending(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  turnId: string
) {
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    const closed = tx
      .select({ id: delivered.turnId })
      .from(delivered)
      .where(
        and(
          owner(namespace, scope, scopeKey),
          eq(delivered.sessionId, sessionId),
          inArray(delivered.turnId, [turnId, `settled:${turnId}`])
        )
      );
    if (
      (await enrolledNamespace(
        tx,
        scope,
        scopeKey,
        sessionId,
        notExists(closed)
      )) !== namespace
    )
      return;
    const [inserted] = await tx
      .insert(delivered)
      .values({
        ...scope,
        namespace,
        scopeKey,
        sessionId,
        turnId: `pending:${turnId}`,
        originMessageIds: [],
        relatedNoteIds: [],
        question: "",
        answers: [],
        deliveredAt: new Date(),
      })
      .onConflictDoNothing()
      .returning({ at: delivered.deliveredAt });
    if (inserted)
      await touchPersonalReview(tx, namespace, scope, scopeKey, inserted.at);
  });
}

export async function settleWebChatTurnWithoutAnswer(
  scope: AccessScope,
  sessionId: string,
  turnId: string
) {
  // Session IDs are globally unique. Only an owned WebChat callback may end its
  // pending marker. Preserve an empty terminal row to fence delivery replay.
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    await tx
      .update(delivered)
      .set({ turnId: `settled:${turnId}` })
      .where(
        and(
          eq(delivered.workspaceId, scope.workspaceId),
          eq(delivered.userId, scope.userId),
          eq(delivered.sessionId, sessionId),
          eq(delivered.turnId, `pending:${turnId}`)
        )
      );
  });
}

async function chartEnrollment(
  tx: PersonalMemoryTransaction,
  namespace: string,
  scope: AccessScope
) {
  if (!canEnrollForReview(scope)) return undefined;
  const [row] = await tx
    .select({ at: webChatPilotEnrollments.enrolledAt })
    .from(webChatPilotEnrollments)
    .where(
      and(
        eq(webChatPilotEnrollments.namespace, namespace),
        eq(webChatPilotEnrollments.workspaceId, scope.workspaceId),
        eq(webChatPilotEnrollments.userId, scope.userId)
      )
    )
    .limit(1);
  return row?.at;
}

// Carry a chart over one exchange only. An intervening message, a private
// receipt, or an ambiguous timestamp keeps the text-only turn independent.
export async function precedingDeliveredChart(
  tx: PersonalMemoryTransaction,
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  before: Date,
  enrolledAt: Date
) {
  const [last, previous] = await tx
    .select({
      turnId: delivered.turnId,
      chartId: delivered.chartId,
      sourceTurnId: delivered.chartSourceTurnId,
      at: delivered.deliveredAt,
      origins: delivered.originMessageIds,
    })
    .from(delivered)
    .where(
      and(
        owner(namespace, scope, scopeKey),
        eq(delivered.sessionId, sessionId),
        lt(delivered.deliveredAt, before)
      )
    )
    .orderBy(desc(delivered.deliveredAt), delivered.turnId)
    .limit(2);
  if (
    !last?.chartId ||
    last.sourceTurnId ||
    last.at < enrolledAt ||
    last.at.getTime() === previous?.at.getTime() ||
    last.origins.length !== 1
  )
    return undefined;
  return { turnId: last.turnId, chartId: last.chartId };
}

export async function recordWebChatDeliveredTurns(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  records: DeliveredTurn[],
  liveChartCandidate = true
) {
  const bounded = records
    .filter(
      (row) =>
        row.turnId.length > 0 &&
        row.turnId.length <= 256 &&
        row.originMessageIds.length > 0 &&
        row.originMessageIds.length <= 8 &&
        row.relatedNoteIds.length <= 16
    )
    .map((row) =>
      row.answers.length === 0 ||
      row.question.length > 4_000 ||
      !mayRetainWebChatText(row.question) ||
      row.answers.length > 12 ||
      row.answers.join("\n\n").length > 24_000 ||
      !row.answers.every(mayRetainWebChatText)
        ? {
            turnId: row.turnId,
            originMessageIds: row.originMessageIds,
            relatedNoteIds: row.relatedNoteIds,
            deliveredAt: row.deliveredAt,
            question: "",
            chartId: null,
            answers: [],
          }
        : row
    );
  if (!bounded.length) return;
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    if ((await enrolledNamespace(tx, scope, scopeKey, sessionId)) !== namespace)
      return;
    // Both a late capture callback and a legacy replay can race a forget.
    const [mark] = await tx
      .select({ cutoff: personalMemoryWatermarks.explicitThrough })
      .from(personalMemoryWatermarks)
      .where(
        and(
          eq(personalMemoryWatermarks.workspaceId, scope.workspaceId),
          eq(personalMemoryWatermarks.userId, scope.userId),
          eq(personalMemoryWatermarks.scopeKey, scopeKey)
        )
      )
      .limit(1);
    const cutoff = mark?.cutoff?.getTime() ?? -Infinity;
    const eligible = bounded.filter(
      (row) => row.deliveredAt.getTime() > cutoff
    );
    // An unrelated note edit can advance the workspace watermark. An older
    // receipt may still be recovered for a *currently retained* original user
    // statement, verified under the same owner lock as a possible withdrawal.
    const older = bounded.filter((row) => row.deliveredAt.getTime() <= cutoff);
    if (older.length) {
      const [linked] = await tx
        .select({
          ids: sql<
            string[]
          >`coalesce(array_agg(distinct ref.id), array[]::text[])`,
        })
        .from(personalNotes)
        .innerJoin(
          sql`lateral (select item->>'sourceId' as id from jsonb_array_elements(${personalNotes.content}->'sources') item
                where item->>'kind'='user_message' and item->>'sessionId' = ${sessionId}
                union all select ${personalNotes.questionOrigin}->>'sourceId' as id where ${personalNotes.questionOrigin}->>'sessionId'=${sessionId}) ref`,
          sql`true`
        )
        .where(
          and(
            eq(personalNotes.workspaceId, scope.workspaceId),
            eq(personalNotes.userId, scope.userId),
            eq(personalNotes.scopeKey, scopeKey),
            isNotNull(personalNotes.content),
            inArray(
              sql<string>`ref.id`,
              older.flatMap((row) => row.originMessageIds)
            )
          )
        );
      const allowed = new Set(linked?.ids);
      eligible.push(
        ...older.filter((row) =>
          row.originMessageIds.some((id) => allowed.has(id))
        )
      );
    }
    await tx.delete(delivered).where(
      and(
        owner(namespace, scope, scopeKey),
        eq(delivered.sessionId, sessionId),
        inArray(
          delivered.turnId,
          records.map((row) => `pending:${row.turnId}`)
        )
      )
    );
    if (!eligible.length) return;
    const enrolledAt =
      liveChartCandidate && eligible.length
        ? await chartEnrollment(tx, namespace, scope)
        : undefined;
    const single = eligible.length === 1 ? eligible[0] : undefined;
    const prior =
      single &&
      enrolledAt &&
      !single.chartId &&
      single.answers.length &&
      single.originMessageIds.length === 1 &&
      single.deliveredAt >= enrolledAt
        ? await precedingDeliveredChart(
            tx,
            namespace,
            scope,
            scopeKey,
            sessionId,
            single.deliveredAt,
            enrolledAt
          )
        : undefined;
    const inserted = await tx
      .insert(delivered)
      .values(
        eligible.map((row) => ({
          workspaceId: scope.workspaceId,
          userId: scope.userId,
          namespace,
          scopeKey,
          sessionId,
          turnId: row.turnId,
          originMessageIds: row.originMessageIds,
          relatedNoteIds: row.relatedNoteIds,
          question: row.question,
          answers: row.answers,
          chartId: row.chartId ?? prior?.chartId,
          chartSourceTurnId: prior?.turnId,
          chartCheckAt:
            enrolledAt &&
            row.deliveredAt >= enrolledAt &&
            (row.chartId || prior) &&
            row.originMessageIds.length === 1
              ? row.deliveredAt
              : null,
          deliveredAt: row.deliveredAt,
        }))
      )
      // A history backfill can arrive just before the genuine callback. It
      // may supply the receipt, but only the callback can admit classification.
      // A finished classification keeps its token until the receipt is erased.
      .onConflictDoUpdate({
        target: [
          delivered.namespace,
          delivered.workspaceId,
          delivered.userId,
          delivered.scopeKey,
          delivered.sessionId,
          delivered.turnId,
        ],
        set: {
          chartId: sql`excluded.chart_id`,
          chartSourceTurnId: sql`excluded.chart_source_turn_id`,
          chartCheckAt: sql`excluded.chart_check_at`,
        },
        setWhere: sql`excluded.chart_check_at is not null and ${delivered.chartCheckAt} is null and ${delivered.chartCheckToken} is null
          and ${delivered.question}=excluded.question and ${delivered.answers}=excluded.answers and ${delivered.originMessageIds}=excluded.origin_message_ids
          and ${delivered.deliveredAt}=excluded.delivered_at and (${delivered.chartId} is null or ${delivered.chartId}=excluded.chart_id)`,
      })
      .returning({ at: delivered.deliveredAt });
    if (inserted.length)
      await touchPersonalReview(
        tx,
        namespace,
        scope,
        scopeKey,
        new Date(Math.max(...inserted.map((row) => row.at.getTime())))
      );
    // Keep origin receipts as long as a live note cites that actual user message.
    const old = await tx
      .select({ turnId: delivered.turnId })
      .from(delivered)
      .where(
        and(
          owner(namespace, scope, scopeKey),
          eq(delivered.sessionId, sessionId),
          not(
            exists(
              tx
                .select({ id: personalNotes.id })
                .from(personalNotes)
                .where(
                  and(
                    eq(personalNotes.workspaceId, scope.workspaceId),
                    eq(personalNotes.userId, scope.userId),
                    eq(personalNotes.scopeKey, scopeKey),
                    isNotNull(personalNotes.content),
                    sql`((${personalNotes.questionOrigin}->>'sessionId' = ${delivered.sessionId} and ${personalNotes.questionOrigin}->>'sourceId'=ANY(${delivered.originMessageIds})) or exists (select 1 from jsonb_array_elements(${personalNotes.content}->'sources') as src
             where src->>'kind' = 'user_message' and src->>'sessionId' = ${delivered.sessionId} and src->>'sourceId' = ANY(${delivered.originMessageIds})))`
                  )
                )
            )
          )
        )
      )
      .orderBy(desc(delivered.deliveredAt), desc(delivered.turnId))
      .offset(24)
      .limit(32);
    if (old.length)
      await tx.delete(delivered).where(
        and(
          owner(namespace, scope, scopeKey),
          eq(delivered.sessionId, sessionId),
          inArray(
            delivered.turnId,
            old.map((row) => row.turnId)
          )
        )
      );
  });
}

export async function retainFinishedTaskDelivery(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  sessionId: string,
  taskId: string,
  revision: number,
  at: Date,
  handoff: ChatTaskMemoryHandoff,
  result: string,
  chartId?: string | null
) {
  const selection = handoff.selection;
  if (!selection || handoff.userSource.sessionId !== sessionId) return;
  const namespace = await enrolledNamespace(
    tx,
    scope,
    selection.scopeKey,
    sessionId
  );
  if (!namespace) return;
  // A task admitted before a user's erasure can complete afterwards. Its
  // retained link must not revive an original statement that was forgotten.
  const [watermark] = await tx
    .select({ cutoff: personalMemoryWatermarks.explicitThrough })
    .from(personalMemoryWatermarks)
    .where(
      and(
        eq(personalMemoryWatermarks.workspaceId, scope.workspaceId),
        eq(personalMemoryWatermarks.userId, scope.userId),
        eq(personalMemoryWatermarks.scopeKey, selection.scopeKey)
      )
    );
  if (
    watermark?.cutoff &&
    Date.parse(handoff.userSource.observedAt) <= watermark.cutoff.getTime()
  ) {
    const [origin] = await tx
      .select({ id: delivered.turnId })
      .from(delivered)
      .where(
        and(
          owner(namespace, scope, selection.scopeKey),
          eq(delivered.sessionId, sessionId),
          arrayContains(delivered.originMessageIds, [
            handoff.userSource.sourceId,
          ]),
          sql`jsonb_array_length(${delivered.answers}) > 0`
        )
      )
      .limit(1);
    if (!origin) return;
  }
  const safe =
    mayRetainWebChatText(handoff.userSource.text) &&
    mayRetainWebChatText(result);
  const enrolledAt =
    safe && chartId ? await chartEnrollment(tx, namespace, scope) : undefined;
  const [inserted] = await tx
    .insert(delivered)
    .values({
      ...scope,
      namespace,
      scopeKey: selection.scopeKey,
      sessionId,
      turnId: `${safe ? "task" : "protected-task"}:${taskId}:${String(revision)}`,
      originMessageIds: [handoff.userSource.sourceId],
      relatedNoteIds: selection.notes.map((n) => n.id),
      question: safe ? handoff.userSource.text : "",
      answers: [],
      chartId: safe ? chartId : null,
      chartCheckAt: enrolledAt && at >= enrolledAt ? at : null,
      deliveredAt: at,
    })
    .onConflictDoNothing()
    .returning({ at: delivered.deliveredAt });
  if (inserted)
    await touchPersonalReview(
      tx,
      namespace,
      scope,
      selection.scopeKey,
      inserted.at
    );
}

export async function eraseWebChatDeliveredForNote(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  noteId: string,
  sources: readonly { sessionId: string; sourceId: string }[]
) {
  await erasePersonalReviewHistory(tx, scope, scopeKey);
  const removed = await tx
    .delete(delivered)
    .where(
      and(
        eq(delivered.workspaceId, scope.workspaceId),
        eq(delivered.userId, scope.userId),
        eq(delivered.scopeKey, scopeKey),
        or(
          arrayContains(delivered.relatedNoteIds, [noteId]),
          ...sources.map((ref) =>
            and(
              eq(delivered.sessionId, ref.sessionId),
              arrayContains(delivered.originMessageIds, [ref.sourceId])
            )
          )
        )
      )
    )
    .returning({
      namespace: delivered.namespace,
      sessionId: delivered.sessionId,
      turnId: delivered.turnId,
    });
  if (!removed.length) return;
  // A short follow-up can refer to a chart from the previous turn. Erase its
  // derived chart binding and private work while retaining its own conversation.
  const detached = await tx
    .update(delivered)
    .set({
      chartId: null,
      chartSourceTurnId: null,
      chartCheckAt: null,
      chartCheckToken: null,
    })
    .where(
      and(
        eq(delivered.workspaceId, scope.workspaceId),
        eq(delivered.userId, scope.userId),
        eq(delivered.scopeKey, scopeKey),
        or(
          ...removed.map((r) =>
            and(
              eq(delivered.namespace, r.namespace),
              eq(delivered.sessionId, r.sessionId),
              eq(delivered.chartSourceTurnId, r.turnId)
            )
          )
        )
      )
    )
    .returning({
      namespace: delivered.namespace,
      sessionId: delivered.sessionId,
      turnId: delivered.turnId,
    });
  if (detached.length)
    await tx
      .delete(chartCloseWatches)
      .where(
        and(
          eq(chartCloseWatches.workspaceId, scope.workspaceId),
          eq(chartCloseWatches.userId, scope.userId),
          eq(chartCloseWatches.scopeKey, scopeKey),
          or(
            ...detached.map((r) =>
              and(
                eq(chartCloseWatches.namespace, r.namespace),
                eq(chartCloseWatches.sessionId, r.sessionId),
                eq(chartCloseWatches.turnId, r.turnId)
              )
            )
          )
        )
      );
}

export async function readWebChatDeliveredContext(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  namespace: string,
  sessionId: string,
  sourceId: string,
  noteId: string
) {
  if (!sourceId.startsWith("message:")) return [];
  const [pending] = await tx
    .select({ id: delivered.turnId })
    .from(delivered)
    .where(
      and(
        owner(namespace, scope, scopeKey),
        sql`${delivered.turnId} like 'pending:%'`,
        gt(delivered.deliveredAt, new Date(Date.now() - activeTurnMs))
      )
    )
    .limit(1);
  if (pending) return null;
  const taskOrigin = sourceId.slice("message:".length) + ":user";
  const directAnchor = and(
    eq(delivered.sessionId, sessionId),
    arrayContains(delivered.originMessageIds, [sourceId])
  );
  const directLink = arrayOverlaps(delivered.relatedNoteIds, [noteId]);
  const fields = {
    sessionId: delivered.sessionId,
    id: delivered.turnId,
    question: delivered.question,
    answers: delivered.answers,
    at: delivered.deliveredAt,
    anchored: sql<boolean>`(${directAnchor})`,
    linked: sql<boolean>`(${directLink})`,
  };
  const readable = and(
    owner(namespace, scope, scopeKey),
    exists(
      tx
        .select({ id: agentSessions.sessionId })
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.sessionId, delivered.sessionId),
            eq(agentSessions.workspaceId, scope.workspaceId),
            eq(agentSessions.createdByUserId, scope.userId)
          )
        )
    )
  );
  const direct = await tx
    .select(fields)
    .from(delivered)
    .where(and(readable, or(directAnchor, directLink)))
    .orderBy(desc(delivered.deliveredAt), desc(delivered.turnId))
    .limit(5);
  const recent = await tx
    .select(fields)
    .from(delivered)
    .where(and(readable, eq(delivered.sessionId, sessionId)))
    .orderBy(desc(delivered.deliveredAt), desc(delivered.turnId))
    .limit(3);

  const savedOrigin = sql<string>`coalesce(${chatTasks.groupOriginMessageId},${chatTasks.originMessageId})`;
  const taskAnchor = and(
    eq(chatTasks.chatSessionId, sessionId),
    eq(savedOrigin, taskOrigin)
  );
  const taskLink = or(
    exists(
      tx
        .select({ turnId: delivered.turnId })
        .from(delivered)
        .where(
          and(
            owner(namespace, scope, scopeKey),
            eq(delivered.sessionId, chatTasks.chatSessionId),
            sql`${delivered.turnId} = 'task:' || ${chatTasks.id}::text || ':' || ${chatTasks.revision}::text`,
            arrayContains(delivered.relatedNoteIds, [noteId])
          )
        )
    ),
    sql`(${chatTasks.memoryHandoff}->'selection'->>'scopeKey' = ${scopeKey}
    and exists (select 1 from jsonb_array_elements(${chatTasks.memoryHandoff}->'selection'->'notes') n where n->>'id' = ${noteId}))`,
    exists(
      tx
        .select({ id: personalMemoryCaptures.id })
        .from(personalMemoryCaptures)
        .where(
          and(
            eq(personalMemoryCaptures.workspaceId, scope.workspaceId),
            eq(personalMemoryCaptures.userId, scope.userId),
            eq(personalMemoryCaptures.scopeKey, scopeKey),
            sql`${personalMemoryCaptures.research}->>'taskId' = ${chatTasks.id}::text and (${personalMemoryCaptures.research}->>'taskRevision')::integer = ${chatTasks.revision}
        and exists (select 1 from jsonb_array_elements(${personalMemoryCaptures.research}->'notes') n where n->>'id' = ${noteId})`
          )
        )
    )
  );
  const tasks = await tx
    .select({
      id: chatTasks.id,
      sessionId: chatTasks.chatSessionId,
      revision: chatTasks.revision,
      question: chatTasks.originText,
      result: chatTasks.result,
      followUp: chatTasks.followUp,
      at: chatTasks.finishedAt,
      anchored: sql<boolean>`(${taskAnchor})`,
      linked: sql<boolean>`coalesce((${taskLink}),false)`,
    })
    .from(chatTasks)
    .innerJoin(
      agentSessions,
      eq(agentSessions.sessionId, chatTasks.chatSessionId)
    )
    .where(
      and(
        eq(agentSessions.workspaceId, scope.workspaceId),
        eq(agentSessions.createdByUserId, scope.userId),
        eq(chatTasks.workspaceId, scope.workspaceId),
        eq(chatTasks.createdByUserId, scope.userId),
        eq(chatTasks.status, "completed"),
        isNotNull(chatTasks.result),
        isNotNull(chatTasks.finishedAt),
        or(eq(chatTasks.chatSessionId, sessionId), taskLink)
      )
    )
    .orderBy(
      desc(
        sql`coalesce((${taskAnchor}),false) or coalesce((${taskLink}),false)`
      ),
      desc(chatTasks.finishedAt),
      desc(chatTasks.id)
    )
    .limit(5);

  const rows = [
    ...[...direct, ...recent]
      .filter((row) => row.answers.length > 0)
      .map((row) => ({
        id: `turn:${row.sessionId}:${row.id}`,
        question: row.question,
        text: row.answers.join("\n\n"),
        at: row.at,
        anchored: row.anchored,
        linked: row.linked,
      })),
    ...tasks.flatMap((row) =>
      row.at &&
      row.result &&
      row.result.length <= 24_000 &&
      mayRetainWebChatText(row.result) &&
      mayRetainWebChatText(row.question) &&
      (!row.followUp || mayRetainWebChatText(row.followUp))
        ? [
            {
              id: `task:${row.id}:${String(row.revision)}`,
              question: row.question,
              text: [row.result, row.followUp].filter(Boolean).join("\n\n"),
              at: row.at,
              anchored: row.anchored,
              linked: row.linked,
            },
          ]
        : []
    ),
  ];
  const barriers = [...direct, ...recent].filter(
    (row) =>
      row.answers.length === 0 &&
      !row.id.startsWith("task:") &&
      !row.id.startsWith("settled:")
  );
  const unsafeTasks = tasks.filter(
    (row) =>
      row.at &&
      !(
        row.result &&
        row.result.length <= 24_000 &&
        mayRetainWebChatText(row.result) &&
        mayRetainWebChatText(row.question) &&
        (!row.followUp || mayRetainWebChatText(row.followUp))
      )
  );
  const unknownAt = [
    ...barriers.map((row) => row.at),
    ...unsafeTasks.flatMap((row) => (row.at ? [row.at] : [])),
  ];
  if (
    unknownAt.some(
      (at) => !rows.some((row) => (row.anchored || row.linked) && row.at > at)
    )
  )
    return null;
  if (!rows.some((row) => row.anchored || row.linked)) return [];
  const unique = [
    ...new Map(rows.map((row) => [row.id, row])).values(),
  ].toSorted(
    (a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id)
  );
  return unique.map(({ id, question, text, at, anchored, linked }) => ({
    id,
    question,
    text,
    deliveredAt: at.toISOString(),
    related: anchored || linked,
  }));
}
