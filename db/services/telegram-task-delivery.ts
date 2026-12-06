import { stageTelegramComparison } from "./telegram-comparison-photos";
import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import {
  db,
  chatTasks as tasks,
  agentSessions,
  telegramTaskDeliveries as routes,
  telegramInvitations,
  telegramMessageAnchors,
  telegramConversationResets as resets,
} from "@db";
import type { TelegramTaskRoute } from "@db/schema/telegram-task-deliveries";
import { readTelegramPilotEnv } from "@shared/environment";
import {
  accessScopeForUser,
  type AccessScope,
} from "@shared/identity/access-scope";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Phase = typeof routes.$inferSelect.phase;
const now = sql`now()`;
const joined = eq(tasks.id, routes.taskId);
const matchesRevision = eq(tasks.revision, routes.revision);

function owned(scope: AccessScope) {
  return and(
    eq(tasks.workspaceId, scope.workspaceId),
    eq(tasks.createdByUserId, scope.userId)
  );
}

function validDestination() {
  const settings = readTelegramPilotEnv();
  const allowed = [
    settings.TELEGRAM_PILOT_CHAT_ID,
    ...(settings.TELEGRAM_ALLOWED_USER_IDS ?? []),
  ].filter((id): id is string => !!id);
  return and(
    matchesRevision,
    eq(tasks.createdByUserId, sql`'telegram:' || ${routes.chatId}`),
    sql`exists (select 1 from ${agentSessions} where ${agentSessions.sessionId} = ${tasks.chatSessionId} and ${agentSessions.workspaceId} = ${tasks.workspaceId} and ${agentSessions.createdByUserId} = ${tasks.createdByUserId})`,
    or(
      allowed.length ? inArray(routes.chatId, allowed) : undefined,
      sql`exists (select 1 from ${telegramInvitations} where ${telegramInvitations.redeemedUserId} = ${routes.chatId})`
    ),
    sql`${routes.conversationStart} is not distinct from (select max(${resets.messageId}) from ${resets} where ${resets.workspaceId} = ${tasks.workspaceId} and ${resets.userId} = ${tasks.createdByUserId} and ${resets.topicId} = ${routes.topicId})`
  );
}

// Linking is in the same transaction as task registration. Replay keeps the first
// accepted assignment and acknowledgement; the recipient may never be replaced.
export async function registerTelegramTaskRoute(
  tx: Transaction,
  scope: AccessScope,
  task: Pick<typeof tasks.$inferSelect, "id" | "revision">,
  route: TelegramTaskRoute
) {
  const expected = accessScopeForUser(`telegram:${route.chatId}`);
  if (
    scope.userId !== expected.userId ||
    scope.workspaceId !== expected.workspaceId ||
    !route.acknowledgement.trim() ||
    !route.dispatch.prompt.trim()
  )
    throw new Error("Invalid Telegram research assignment or recipient.");
  await tx
    .insert(routes)
    .values({ ...route, revision: task.revision, taskId: task.id })
    .onConflictDoNothing();
  const [destination] = await tx
    .select({ id: routes.taskId })
    .from(routes)
    .innerJoin(tasks, joined)
    .where(
      and(
        eq(routes.taskId, task.id),
        owned(scope),
        validDestination(),
        eq(routes.chatId, route.chatId),
        eq(routes.topicId, route.topicId),
        eq(routes.messageId, route.messageId),
        route.conversationStart === null
          ? isNull(routes.conversationStart)
          : eq(routes.conversationStart, route.conversationStart)
      )
    );
  if (!destination)
    throw new Error("The Telegram research destination is unavailable.");
}

const claimFields = {
  taskId: routes.taskId,
  revision: routes.revision,
  phase: routes.phase,
  chatId: routes.chatId,
  topicId: routes.topicId,
  messageId: routes.messageId,
  conversationStart: routes.conversationStart,
  chatSessionId: tasks.chatSessionId,
  workerSessionId: tasks.workerSessionId,
  acknowledgement: routes.acknowledgement,
  status: tasks.status,
  result: tasks.result,
  followUp: tasks.followUp,
  chartId: tasks.chartId,
  comparisonImageId: tasks.comparisonImageId,
  scope: { userId: tasks.createdByUserId, workspaceId: tasks.workspaceId },
};
function deliverable() {
  return or(
    and(
      eq(routes.phase, "ack"),
      inArray(tasks.status, ["running", "completed", "failed"])
    ),
    and(
      eq(routes.phase, "result"),
      inArray(tasks.status, ["completed", "failed", "cancelled"])
    )
  );
}

export async function claimTelegramTaskDelivery(
  scope: AccessScope,
  taskId: string,
  phase: Phase,
  revision?: number
) {
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select({
        ...claimFields,
        partIndex: sql<number>`case when ${routes.phase} = 'ack' then cardinality(${routes.ackMessageIds}) else cardinality(${routes.resultMessageIds}) end`,
      })
      .from(routes)
      .innerJoin(tasks, joined)
      .where(
        and(
          eq(routes.taskId, taskId),
          owned(scope),
          eq(routes.phase, phase),
          eq(routes.state, "pending"),
          lte(routes.availableAt, now),
          phase === "ack" || revision === undefined
            ? undefined
            : eq(routes.revision, revision),
          validDestination(),
          deliverable()
        )
      )
      .for("update", { of: routes });
    if (!target) return null;
    const claimId = randomUUID();
    await tx
      .update(routes)
      .set({ state: "sending", claimId, availableAt: now })
      .where(eq(routes.taskId, taskId));
    return { ...target, claimId };
  });
}
type Claim = NonNullable<Awaited<ReturnType<typeof claimTelegramTaskDelivery>>>;
function sameClaim(claim: Claim) {
  return and(
    eq(routes.taskId, claim.taskId),
    claim.phase === "result" ? eq(routes.revision, claim.revision) : undefined,
    eq(routes.phase, claim.phase),
    eq(routes.state, "sending"),
    eq(routes.claimId, claim.claimId)
  );
}

// Formatting can change during a deployment. Freeze each phase's physical
// message boundaries before its first network request and reuse them on retries.
export async function telegramTaskDeliveryParts(claim: Claim, parts: string[]) {
  if (!parts.length || parts.some((p) => !p.length))
    throw new Error("Empty Telegram research delivery.");
  const [row] = await db
    .update(routes)
    .set({
      parts: sql`coalesce(${routes.parts}, ${sql.param(parts, routes.parts)})`,
    })
    .where(
      and(
        sameClaim(claim),
        sql`exists (select 1 from ${tasks} where ${joined} and ${validDestination()} and ${deliverable()})`
      )
    )
    .returning({ parts: routes.parts });
  return row?.parts ?? null;
}

export async function confirmTelegramTaskDelivery(
  claim: Claim,
  telegramMessageId: number,
  lastPart: boolean
) {
  if (!Number.isSafeInteger(telegramMessageId) || telegramMessageId <= 0)
    throw new Error("Invalid Telegram message receipt.");
  const ack = claim.phase === "ack";
  const receipts = ack ? routes.ackMessageIds : routes.resultMessageIds;
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(routes)
      .set({
        ...(ack
          ? {
              ackMessageIds: sql`array_append(${receipts}, ${telegramMessageId}::bigint)`,
            }
          : {
              resultMessageIds: sql`array_append(${receipts}, ${telegramMessageId}::bigint)`,
            }),
        phase: ack && lastPart ? "result" : claim.phase,
        state: !ack && lastPart ? "confirmed" : "pending",
        parts: ack && lastPart ? null : sql`${routes.parts}`,
        claimId: null,
        availableAt: now,
      })
      .where(
        and(
          sameClaim(claim),
          sql`cardinality(${receipts}) = ${claim.partIndex}`,
          sql`cardinality(${routes.parts}) > ${claim.partIndex}`,
          sql`(cardinality(${routes.parts}) = ${claim.partIndex + 1}) = ${lastPart}`
        )
      )
      .returning({
        firstResultId: sql<number>`(${routes.resultMessageIds})[1]`.mapWith(
          Number
        ),
      });
    if (!row) return false;
    if (
      !ack &&
      lastPart &&
      claim.status === "completed" &&
      claim.comparisonImageId &&
      claim.workerSessionId
    ) {
      await stageTelegramComparison(
        claim.scope,
        claim.workerSessionId,
        { id: claim.comparisonImageId },
        {
          topicId: claim.topicId,
          replyMessageId: row.firstResultId,
          conversationStart: claim.conversationStart,
          taskId: claim.taskId,
          revision: claim.revision,
        },
        tx
      );
    }
    await tx
      .insert(telegramMessageAnchors)
      .values({
        ...claim.scope,
        topicId: claim.topicId,
        conversationStart: claim.conversationStart ?? 0,
        messageId: telegramMessageId,
        sessionId: claim.chatSessionId,
        taskId: claim.taskId,
        chartId:
          claim.phase === "result" && claim.partIndex === 0
            ? claim.chartId
            : null,
      })
      .onConflictDoNothing();
    return true;
  });
}

async function failUnacknowledgedTask(
  tx: Transaction,
  taskId: string,
  revision: number
) {
  await tx
    .update(tasks)
    .set({
      status: "failed",
      finishedAt: now,
      result: "The Telegram research acknowledgement could not be confirmed.",
    })
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.revision, revision),
        eq(tasks.status, "running")
      )
    );
}

export async function failTelegramTaskDelivery(
  claim: Claim,
  disposition: "retry" | "uncertain" | "suppressed",
  retryAt?: Date
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(routes)
      .set({
        state: disposition === "retry" ? "pending" : disposition,
        claimId: null,
        availableAt: retryAt ?? now,
      })
      .where(sameClaim(claim))
      .returning({ revision: routes.revision });
    if (row && claim.phase === "ack" && disposition !== "retry")
      await failUnacknowledgedTask(tx, claim.taskId, row.revision);
    return !!row;
  });
}

// A process can die after Telegram accepted a POST but before its receipt was
// committed. Expiring that operation may quarantine it, never reissue its POST.
async function settleAbandoned(limit: number) {
  await db.transaction(async (tx) => {
    const abandoned = sql`${routes.state} = 'sending' and ${routes.availableAt} < now() - interval '10 minutes'`;
    const stale = and(
      eq(routes.state, "pending"),
      or(
        sql`not (${validDestination()})`,
        and(eq(tasks.status, "cancelled"), eq(routes.phase, "ack"))
      )
    );
    const rows = await tx
      .select({
        taskId: routes.taskId,
        state: routes.state,
      })
      .from(routes)
      .innerJoin(tasks, joined)
      .where(or(abandoned, stale))
      .orderBy(asc(routes.availableAt))
      .limit(limit)
      .for("update", { of: routes, skipLocked: true });
    if (!rows.length) return;
    const taskIds = rows.map((row) => row.taskId);
    await tx
      .update(routes)
      .set({
        state: sql`case when ${routes.state} = 'sending' then 'uncertain' else 'suppressed' end`,
        claimId: null,
      })
      .where(inArray(routes.taskId, taskIds));
    await tx
      .update(tasks)
      .set({
        status: "failed",
        finishedAt: now,
        result: "The original Telegram conversation is unavailable.",
      })
      .where(
        and(
          inArray(tasks.id, taskIds),
          eq(tasks.status, "running"),
          sql`exists (select 1 from ${routes} where ${joined} and ${matchesRevision})`
        )
      );
  });
}

export async function listPendingTelegramTaskDeliveries(limit = 30) {
  await settleAbandoned(limit);
  return db
    .select({
      taskId: routes.taskId,
      revision: routes.revision,
      phase: routes.phase,
      scope: claimFields.scope,
    })
    .from(routes)
    .innerJoin(tasks, joined)
    .where(
      and(
        eq(routes.state, "pending"),
        lte(routes.availableAt, now),
        validDestination(),
        deliverable()
      )
    )
    .orderBy(asc(routes.availableAt), asc(routes.taskId))
    .limit(limit);
}

// The worker may run while its acknowledgement is queued, sending, or rate-limited.
// Terminal transport states stop further work. The separate delivery phase
// advances to "result" only after the last acknowledgement part is confirmed.
function executionAllowed() {
  return inArray(routes.state, ["pending", "sending"]);
}
export async function getTelegramTaskAcknowledgementState(
  scope: AccessScope,
  taskId: string,
  revision: number
): Promise<"delivered" | "pending" | "suppressed" | "uncertain"> {
  const [row] = await db
    .select({
      phase: routes.phase,
      state: routes.state,
      taskStatus: tasks.status,
    })
    .from(routes)
    .innerJoin(tasks, joined)
    .where(
      and(
        owned(scope),
        eq(routes.taskId, taskId),
        gte(routes.revision, revision),
        validDestination()
      )
    );
  if (!row) return "suppressed";
  if (row.phase === "result") return "delivered";
  if (row.state === "uncertain") return "uncertain";
  if (row.state === "suppressed" || row.taskStatus === "cancelled")
    return "suppressed";
  return "pending";
}
function pendingDispatches(taskId?: string, revision?: number) {
  // The ACK's availability tracks Telegram retries independently of worker admission.
  const registeredAt =
    sql<Date>`case when ${routes.dispatch}->>'steer' = 'true' then coalesce((${routes.dispatch}->>'revisedAt')::timestamptz, ${routes.availableAt}) else ${tasks.createdAt} end`.mapWith(
      tasks.createdAt
    );
  return db
    .select({
      taskId: routes.taskId,
      revision: routes.revision,
      chatSessionId: tasks.chatSessionId,
      scope: claimFields.scope,
      registeredAt,
      dispatch: routes.dispatch,
    })
    .from(routes)
    .innerJoin(tasks, joined)
    .where(
      and(
        taskId ? eq(routes.taskId, taskId) : undefined,
        revision === undefined ? undefined : eq(routes.revision, revision),
        executionAllowed(),
        validDestination(),
        eq(tasks.status, "running"),
        isNull(tasks.workerSessionId)
      )
    )
    .orderBy(asc(registeredAt), asc(routes.taskId));
}
export function listPendingTelegramTaskDispatches(limit = 30) {
  return pendingDispatches().limit(limit);
}
export async function getPendingTelegramTaskDispatch(
  taskId: string,
  revision: number
) {
  const [row] = await pendingDispatches(taskId, revision).limit(1);
  return row ?? null;
}
export async function isTelegramTaskWorkerActive(
  scope: AccessScope,
  taskId: string,
  revision: number,
  workerSessionId: string
) {
  if (!workerSessionId) return false;
  const conditions = and(
    eq(tasks.id, taskId),
    eq(tasks.revision, revision),
    owned(scope),
    eq(tasks.status, "running"),
    sql`not exists (select 1 from ${agentSessions} where ${agentSessions.sessionId} = ${workerSessionId} and (${agentSessions.workspaceId} <> ${scope.workspaceId} or ${agentSessions.createdByUserId} <> ${scope.userId}))`,
    sql`exists (select 1 from ${routes} where ${joined} and ${executionAllowed()} and ${validDestination()})`
  );
  const [binding] = await db
    .select({ worker: tasks.workerSessionId })
    .from(tasks)
    .where(conditions);
  if (binding?.worker !== null) return binding?.worker === workerSessionId;
  // The worker can reach its first step before the dispatching tool has bound
  // its session. Only that worker or its idempotent replay can win the bind.
  const [bound] = await db
    .update(tasks)
    .set({ workerSessionId })
    .where(
      and(
        conditions,
        or(
          isNull(tasks.workerSessionId),
          eq(tasks.workerSessionId, workerSessionId)
        )
      )
    )
    .returning({ id: tasks.id });
  return !!bound;
}

export async function recentConfirmedTelegramResearch(
  scope: AccessScope,
  chatSessionId: string,
  options?: { replyMessageId?: number }
) {
  const reply = options?.replyMessageId;
  const rows = await db
    .select({
      taskId: tasks.id,
      revision: tasks.revision,
      title: tasks.title,
      originText: tasks.originText,
      result: tasks.result,
      followUp: tasks.followUp,
      chartId: tasks.chartId,
    })
    .from(routes)
    .innerJoin(tasks, joined)
    .where(
      and(
        owned(scope),
        eq(tasks.chatSessionId, chatSessionId),
        validDestination(),
        eq(routes.phase, "result"),
        eq(routes.state, "confirmed"),
        eq(tasks.status, "completed"),
        reply === undefined
          ? undefined
          : or(
              eq(routes.messageId, reply),
              sql`${reply}::bigint = any(${routes.resultMessageIds})`,
              sql`${reply}::bigint = any(${routes.ackMessageIds})`
            )
      )
    )
    .orderBy(desc(tasks.finishedAt), desc(tasks.id))
    .limit(reply === undefined ? 3 : 1);
  return rows.flatMap((row) =>
    row.result ? [{ ...row, result: row.result }] : []
  );
}

// A steer is a new revision of the original task, not a new recipient. Persist
// its new assignment and worker lease in the same transaction before dispatch.
export function reviseTelegramTask(
  scope: AccessScope,
  sessionId: string,
  taskId: string,
  revision: number,
  dispatch: TelegramTaskRoute["dispatch"],
  memoryHandoff: typeof tasks.$inferInsert.memoryHandoff
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ title: tasks.title, revision: tasks.revision })
      .from(tasks)
      .innerJoin(routes, joined)
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.chatSessionId, sessionId),
          owned(scope),
          eq(tasks.status, "running"),
          or(
            eq(routes.state, "pending"),
            and(eq(routes.phase, "ack"), eq(routes.state, "sending"))
          ),
          validDestination(),
          lte(tasks.revision, revision)
        )
      )
      .for("update", { of: [tasks, routes] })
      .limit(1);
    if (!row || row.revision === revision) return row;
    await tx
      .update(tasks)
      .set({
        revision,
        workerSessionId: null,
        memoryHandoff: memoryHandoff ?? null,
      })
      .where(eq(tasks.id, taskId));
    await tx
      .update(routes)
      .set({
        revision,
        dispatch: {
          ...dispatch,
          steer: true,
          revisedAt: new Date().toISOString(),
        },
      })
      .where(eq(routes.taskId, taskId));
    return { ...row, revision };
  });
}

export async function telegramTaskResultConfirmed(
  scope: AccessScope,
  sessionId: string,
  taskId: string
) {
  const [report] = await db
    .select({ id: routes.taskId })
    .from(routes)
    .innerJoin(tasks, joined)
    .where(
      and(
        owned(scope),
        eq(tasks.chatSessionId, sessionId),
        eq(routes.taskId, taskId),
        eq(routes.phase, "result"),
        eq(routes.state, "confirmed"),
        validDestination()
      )
    );
  return !!report;
}
