import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { chats, chatTasks, comparisonImages, db, priceCharts } from "@db";
import type { TelegramTaskRoute } from "../schema/telegram-task-deliveries";
import { registerTelegramTaskRoute } from "./telegram-task-delivery";
import { env } from "@shared/environment";
import {
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import { retainFinishedTaskDelivery } from "./webchat-delivered";
import type { AccessScope } from "@shared/identity/access-scope";
import type { ChatTaskMemoryHandoff } from "@shared/personal-memory/schema";

function inChat(scope: AccessScope, chatSessionId: string) {
  return and(
    eq(chatTasks.workspaceId, scope.workspaceId),
    eq(chatTasks.createdByUserId, scope.userId),
    eq(chatTasks.chatSessionId, chatSessionId)
  );
}

export const chatTaskChannel = "channel:chat-task";
const sourceMessageId = sql<string>`coalesce(${chatTasks.groupOriginMessageId}, ${chatTasks.originMessageId})`;

// The channel finalizes the task before its terminal accounting hook writes the
// worker snapshot. Poll through that interval and withhold its previous price.
const workerUsagePending = sql<boolean>`${chatTasks.finishedAt} is null or ${chats.updatedAt} is null or ${chats.updatedAt} < ${chatTasks.finishedAt}`;
const workerUsage = {
  inputTokens: chats.inputTokens,
  outputTokens: chats.outputTokens,
  costUsd: sql<
    number | null
  >`case when ${workerUsagePending} then null else ${chats.costUsd} end`.mapWith(
    chats.costUsd
  ),
};
const workerSession = and(
  eq(chats.sessionId, chatTasks.workerSessionId),
  eq(chats.workspaceId, chatTasks.workspaceId),
  eq(chats.channel, chatTaskChannel)
);

export function listChatTaskUsages(scope: AccessScope) {
  return db
    .select({ chatSessionId: chatTasks.chatSessionId, usage: workerUsage })
    .from(chatTasks)
    .leftJoin(chats, workerSession)
    .where(
      and(
        eq(chatTasks.workspaceId, scope.workspaceId),
        eq(chatTasks.createdByUserId, scope.userId)
      )
    );
}

export async function listChatTasks(scope: AccessScope, chatSessionId: string) {
  const tasks = await db
    .select({
      id: chatTasks.id,
      originMessageId: sourceMessageId,
      taskKey: chatTasks.taskKey,
      originText: chatTasks.originText,
      title: chatTasks.title,
      status: chatTasks.status,
      workerUsage,
      workerUsagePending,
      result: chatTasks.result,
      chartId: chatTasks.chartId,
      comparisonImageId: chatTasks.comparisonImageId,
      followUp: chatTasks.followUp,
      createdAt: chatTasks.createdAt,
      finishedAt: chatTasks.finishedAt,
    })
    .from(chatTasks)
    .leftJoin(chats, workerSession)
    .where(inChat(scope, chatSessionId))
    .orderBy(asc(chatTasks.createdAt));
  return tasks.map((task) => ({
    id: task.id,
    originMessageId: task.originMessageId,
    taskKey: task.taskKey,
    originText: task.originText,
    title: task.title,
    status: task.status,
    workerUsage: task.workerUsage,
    workerUsagePending: task.workerUsagePending,
    result: task.result,
    chartId: task.chartId,
    comparisonImageId: task.comparisonImageId ?? undefined,
    followUp: task.followUp,
    createdAt: task.createdAt.toISOString(),
    finishedAt: task.finishedAt?.toISOString() ?? null,
  }));
}

const chatTaskContextFields = {
  taskId: chatTasks.id,
  originMessageId: sourceMessageId,
  title: chatTasks.title,
  status: chatTasks.status,
  result: chatTasks.result,
  chartId: chatTasks.chartId,
  followUp: chatTasks.followUp,
  finishedAt: chatTasks.finishedAt,
};

export async function hasCompletedChatTaskChart(
  scope: AccessScope,
  chatSessionId: string,
  chartId: string
) {
  const [task] = await db
    .select({ id: chatTasks.id })
    .from(chatTasks)
    .where(
      and(
        inChat(scope, chatSessionId),
        eq(chatTasks.status, "completed"),
        eq(chatTasks.chartId, chartId)
      )
    )
    .limit(1);
  return task !== undefined;
}

export async function getChatTaskContext(
  scope: AccessScope,
  chatSessionId: string,
  taskId: string
) {
  const [task] = await db
    .select(chatTaskContextFields)
    .from(chatTasks)
    .where(and(inChat(scope, chatSessionId), eq(chatTasks.id, taskId)));
  return task;
}

export function recentChatTaskContext(
  scope: AccessScope,
  chatSessionId: string
) {
  const scopeFilter = inChat(scope, chatSessionId);
  // Keep all active tasks available for steering alongside the recent completions.
  const recentFinishedIds = db
    .select({ id: chatTasks.id })
    .from(chatTasks)
    .where(and(scopeFilter, isNotNull(chatTasks.finishedAt)))
    .orderBy(desc(chatTasks.finishedAt), desc(chatTasks.id))
    .limit(6);
  return db
    .select(chatTaskContextFields)
    .from(chatTasks)
    .where(
      and(
        scopeFilter,
        or(
          isNull(chatTasks.finishedAt),
          inArray(chatTasks.id, recentFinishedIds)
        )
      )
    )
    .orderBy(
      desc(sql`coalesce(${chatTasks.finishedAt}, ${chatTasks.createdAt})`),
      desc(chatTasks.id)
    );
}

export async function createChatTask(
  scope: AccessScope,
  input: Pick<
    typeof chatTasks.$inferInsert,
    | "chatSessionId"
    | "originMessageId"
    | "taskKey"
    | "originText"
    | "title"
    | "revision"
    | "memoryHandoff"
  >,
  telegram?: TelegramTaskRoute
) {
  async function register(connection: Pick<typeof db, "insert" | "select">) {
    const taskKey = input.taskKey ?? "primary";
    const keyed = taskKey !== "primary";
    // Keep the old two-column conflict target usable by the previous app version.
    // Eve message IDs end in ":user"; a serialized pair cannot be a message ID.
    const registrationKey = keyed
      ? JSON.stringify([input.originMessageId, taskKey])
      : input.originMessageId;
    const [created] = await connection
      .insert(chatTasks)
      .values({
        ...input,
        originMessageId: registrationKey,
        groupOriginMessageId: keyed ? input.originMessageId : null,
        taskKey,
        workspaceId: scope.workspaceId,
        createdByUserId: scope.userId,
      })
      .onConflictDoNothing({
        target: [chatTasks.chatSessionId, chatTasks.originMessageId],
      })
      .returning();
    if (created) return { ...created, originMessageId: input.originMessageId };
    const [existing] = await connection
      .select()
      .from(chatTasks)
      .where(
        and(
          inChat(scope, input.chatSessionId),
          eq(chatTasks.originMessageId, registrationKey)
        )
      )
      .limit(1);
    if (!existing) throw new Error("The task could not be registered.");
    return { ...existing, originMessageId: input.originMessageId };
  }
  if (!telegram) return register(db);
  return db.transaction(async (tx) => {
    const task = await register(tx);
    if (task.revision !== input.revision)
      throw new Error("The research revision changed.");
    await registerTelegramTaskRoute(tx, scope, task, telegram);
    return task;
  });
}

export async function hasDispatchedChatTask(
  scope: AccessScope,
  chatSessionId: string,
  originMessageId: string,
  revision: number
) {
  const [task] = await db
    .select({ id: chatTasks.id })
    .from(chatTasks)
    .where(
      and(
        inChat(scope, chatSessionId),
        eq(sourceMessageId, originMessageId),
        eq(chatTasks.revision, revision),
        isNotNull(chatTasks.workerSessionId),
        inArray(chatTasks.status, ["running", "completed"])
      )
    )
    .limit(1);
  return task !== undefined;
}

export async function reviseChatTask(
  scope: AccessScope,
  chatSessionId: string,
  taskId: string,
  revision: number,
  handoff: ChatTaskMemoryHandoff | null = null
) {
  const newMemory = handoff
    ? sql`jsonb_set(${JSON.stringify(handoff)}::jsonb, '{query}', to_jsonb(concat(${chatTasks.title}, E'\\n', ${handoff.query}::text)))`
    : null;
  const [task] = await db
    .update(chatTasks)
    .set({
      revision,
      // One steering delivery may be replayed after its worker already selected notes.
      memoryHandoff: sql`case when ${chatTasks.revision} = ${revision} then ${chatTasks.memoryHandoff} else ${newMemory} end`,
    })
    .where(
      and(
        inChat(scope, chatSessionId),
        eq(chatTasks.id, taskId),
        eq(chatTasks.status, "running"),
        lte(chatTasks.revision, revision)
      )
    )
    .returning();
  return task;
}

export async function cancelChatTask(
  scope: AccessScope,
  taskId: string,
  chatSessionId?: string,
  connection: Pick<typeof db, "update"> = db
) {
  const [task] = await connection
    .update(chatTasks)
    .set({
      status: "cancelled",
      memoryHandoff: null,
      finishedAt: sql`coalesce(${chatTasks.finishedAt}, now())`,
    })
    .where(
      and(
        eq(chatTasks.id, taskId),
        eq(chatTasks.workspaceId, scope.workspaceId),
        eq(chatTasks.createdByUserId, scope.userId),
        chatSessionId === undefined
          ? undefined
          : eq(chatTasks.chatSessionId, chatSessionId),
        inArray(chatTasks.status, ["running", "cancelled"])
      )
    )
    .returning({ id: chatTasks.id });
  return task?.id;
}

export async function setChatTaskSession(
  taskId: string,
  workerSessionId: string,
  attempt?: { previousId?: string; revision: number }
) {
  const [task] = await db
    .update(chatTasks)
    .set({ workerSessionId })
    .where(
      and(
        eq(chatTasks.id, taskId),
        attempt && eq(chatTasks.revision, attempt.revision),
        or(
          isNull(chatTasks.workerSessionId),
          eq(chatTasks.workerSessionId, workerSessionId),
          attempt?.previousId
            ? eq(chatTasks.workerSessionId, attempt.previousId)
            : undefined
        )
      )
    )
    .returning({ status: chatTasks.status });
  return task?.status;
}

function runningRevision(taskId: string, revision: number) {
  return and(
    eq(chatTasks.id, taskId),
    eq(chatTasks.revision, revision),
    eq(chatTasks.status, "running")
  );
}

export async function failChatTaskDispatch(taskId: string, revision: number) {
  await db
    .update(chatTasks)
    .set({ status: "failed", finishedAt: new Date(), memoryHandoff: null })
    .where(
      and(runningRevision(taskId, revision), isNull(chatTasks.workerSessionId))
    );
}

export async function finishChatTask(
  taskId: string,
  revision: number,
  status: Exclude<typeof chatTasks.$inferSelect.status, "running">,
  result: string | null,
  followUp: string | null = null,
  worker?: {
    scope: AccessScope;
    sessionId: string;
    chartId?: string;
    comparisonImageId?: string;
    comparisonCallId?: string;
    completedSources?: ChatTaskMemoryHandoff["completedSources"];
  }
) {
  // A fast worker can finish before its dispatching tool binds the new session.
  const evidence = worker?.completedSources;
  const memoryHandoff =
    status === "completed" && evidence?.length
      ? sql`case when jsonb_array_length(${chatTasks.memoryHandoff} #> '{selection,notes}') > 0
          then ${chatTasks.memoryHandoff} || ${JSON.stringify({ completedSources: evidence })}::jsonb end`
      : null;
  const chartId = status === "completed" ? worker?.chartId : undefined;
  const winning = and(
    runningRevision(taskId, revision),
    chartId
      ? exists(
          db
            .select({ id: priceCharts.id })
            .from(priceCharts)
            .where(
              and(
                eq(priceCharts.id, chartId),
                eq(priceCharts.workspaceId, chatTasks.workspaceId),
                eq(priceCharts.createdByUserId, chatTasks.createdByUserId)
              )
            )
        )
      : undefined,
    worker && eq(chatTasks.workspaceId, worker.scope.workspaceId),
    worker && eq(chatTasks.createdByUserId, worker.scope.userId),
    worker &&
      or(
        isNull(chatTasks.workerSessionId),
        eq(chatTasks.workerSessionId, worker.sessionId)
      )
  );
  const finishedAt = new Date();
  const update = (query: Pick<PersonalMemoryTransaction, "update">) =>
    query
      .update(chatTasks)
      .set({
        status,
        result,
        followUp,
        chartId,
        comparisonImageId:
          status === "completed" &&
          worker &&
          (worker.comparisonImageId || worker.comparisonCallId)
            ? sql`(select ${comparisonImages.id} from ${comparisonImages}
               where ${worker.comparisonImageId ? eq(comparisonImages.id, worker.comparisonImageId) : eq(comparisonImages.callId, worker.comparisonCallId ?? "")}
                 and ${comparisonImages.userId} = ${worker.scope.userId}
                 and ${comparisonImages.workspaceId} = ${worker.scope.workspaceId}
                 and ${comparisonImages.sessionId} = ${worker.sessionId})`
            : null,
        finishedAt,
        memoryHandoff,
        ...(worker && { workerSessionId: worker.sessionId }),
      })
      .where(winning);
  if (
    (env.MOTIVE_DART_RESEARCH !== "1" && env.MOTIVE_PROACTIVE_REVIEW !== "1") ||
    status !== "completed" ||
    !result ||
    !worker ||
    worker.scope.userId.startsWith("telegram:")
  ) {
    await update(db);
    return;
  }
  await db.transaction(async (tx) => {
    // Serialize the visible task completion with a finding's last baseline
    // check so a new answer cannot appear in the middle of publication.
    await lockMemoryOwner(tx, worker.scope);
    const [prior] = await tx
      .select({
        sessionId: chatTasks.chatSessionId,
        handoff: chatTasks.memoryHandoff,
      })
      .from(chatTasks)
      .where(winning)
      .for("update")
      .limit(1);
    if (!prior) return;
    await update(tx);
    if (
      prior.handoff?.selection &&
      (prior.handoff.selection.notes.length > 0 ||
        env.MOTIVE_PROACTIVE_REVIEW === "1")
    ) {
      const handoff = prior.handoff;
      try {
        // Preserve a brief link, including when a completed worker cited no
        // new public material. The original answer already lives on chat_tasks.
        await tx.transaction((savepoint) =>
          retainFinishedTaskDelivery(
            savepoint,
            worker.scope,
            prior.sessionId,
            taskId,
            revision,
            finishedAt,
            handoff,
            [result, followUp].filter(Boolean).join("\n\n"),
            chartId
          )
        );
      } catch {
        console.warn(
          "[webchat] completed research delivery baseline unavailable"
        );
      }
    }
  });
}
