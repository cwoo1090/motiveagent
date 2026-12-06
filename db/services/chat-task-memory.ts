import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { chatTasks, db, personalNotes } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import { relatedPersonalNotes } from "./related-personal-notes";

export interface ResearchTaskReader {
  taskId: string;
  revision: number;
  sessionId: string;
  predecessorSessionId?: string;
}

function runningTask(scope: AccessScope, task: ResearchTaskReader) {
  return and(
    eq(chatTasks.workspaceId, scope.workspaceId),
    eq(chatTasks.createdByUserId, scope.userId),
    eq(chatTasks.id, task.taskId),
    eq(chatTasks.revision, task.revision),
    eq(chatTasks.status, "running"),
    or(
      isNull(chatTasks.workerSessionId),
      eq(chatTasks.workerSessionId, task.sessionId)
    )
  );
}

export function boundResearchTask(
  scope: AccessScope,
  scopeKey: string,
  task: ResearchTaskReader
) {
  return and(
    runningTask(scope, task),
    eq(chatTasks.workerSessionId, task.sessionId),
    sql`${chatTasks.memoryHandoff}->'selection'->>'scopeKey' = ${scopeKey}`
  );
}

function admittedNote(
  scope: AccessScope,
  scopeKey: string,
  task: ResearchTaskReader
) {
  return and(
    boundResearchTask(scope, scopeKey, task),
    eq(personalNotes.workspaceId, scope.workspaceId),
    eq(personalNotes.userId, scope.userId),
    eq(personalNotes.scopeKey, scopeKey),
    isNotNull(personalNotes.content),
    sql`${personalNotes.content}->>'kind' is distinct from 'profile'`,
    sql`exists (
      select 1 from jsonb_array_elements(${chatTasks.memoryHandoff}->'selection'->'notes') link
      where link->>'id' = ${personalNotes.id}::text
    )`
  );
}

// A worker can begin before the parent receives its admission receipt. Bind its
// session and selection together; retries retain that selection for this revision.
export async function recallResearchTaskNotes(
  scope: AccessScope,
  scopeKey: string,
  task: ResearchTaskReader
) {
  // Eve supplies the retired predecessor in a replacement session. Preserve its
  // pinned revision while fencing the old worker out of all subsequent reads.
  if (
    task.predecessorSessionId &&
    task.predecessorSessionId !== task.sessionId
  ) {
    await db
      .update(chatTasks)
      .set({ workerSessionId: task.sessionId })
      .where(
        and(
          runningTask(scope, { ...task, sessionId: task.predecessorSessionId }),
          eq(chatTasks.workerSessionId, task.predecessorSessionId),
          isNotNull(chatTasks.memoryHandoff),
          or(
            sql`${chatTasks.memoryHandoff}->'selection' is null`,
            sql`${chatTasks.memoryHandoff}->'selection'->>'scopeKey' = ${scopeKey}`
          )
        )
      );
  }
  const identity = runningTask(scope, task);
  const [row] = await db
    .select({ handoff: chatTasks.memoryHandoff })
    .from(chatTasks)
    .where(identity)
    .limit(1);
  const handoff = row?.handoff;
  if (
    !handoff ||
    (handoff.selection && handoff.selection.scopeKey !== scopeKey)
  )
    return [];
  if (!handoff.selection) {
    const candidates = await relatedPersonalNotes(
      scope,
      scopeKey,
      handoff.query,
      3
    );
    const selection = {
      scopeKey,
      notes: candidates.map(({ id, revision }) => ({ id, revision })),
    };
    await db
      .update(chatTasks)
      .set({
        workerSessionId: task.sessionId,
        memoryHandoff: sql`jsonb_set(${chatTasks.memoryHandoff}, '{selection}', ${JSON.stringify(selection)}::jsonb)`,
      })
      .where(
        and(
          identity,
          isNotNull(chatTasks.memoryHandoff),
          sql`${chatTasks.memoryHandoff}->'selection' is null`
        )
      );
  }
  return db
    .select({
      id: personalNotes.id,
      title: sql<string>`${personalNotes.content}->>'title'`,
      revision: personalNotes.revision,
    })
    .from(personalNotes)
    .innerJoin(chatTasks, admittedNote(scope, scopeKey, task))
    .orderBy(
      sql`(select link.ordinality from jsonb_array_elements(${chatTasks.memoryHandoff}->'selection'->'notes') with ordinality link(obj, ordinality) where link.obj->>'id' = ${personalNotes.id}::text)`
    );
}

export async function readResearchTaskNote(
  scope: AccessScope,
  scopeKey: string,
  task: ResearchTaskReader,
  noteId: string
) {
  const [row] = await db
    .select({
      id: personalNotes.id,
      revision: personalNotes.revision,
      content: personalNotes.content,
    })
    .from(personalNotes)
    .innerJoin(chatTasks, admittedNote(scope, scopeKey, task))
    .where(eq(personalNotes.id, noteId))
    .limit(1);
  return row?.content
    ? { id: row.id, revision: row.revision, ...row.content }
    : null;
}
