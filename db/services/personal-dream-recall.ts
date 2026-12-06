import { and, desc, eq, exists, isNotNull, or, sql } from "drizzle-orm";
import { chatTasks, db, personalDreamInsights, personalNotes } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import { findPersonalNotesSchema } from "@shared/personal-memory/schema";
import { boundResearchTask, type ResearchTaskReader } from "./chat-task-memory";
import { researchInterestTerms } from "./related-personal-notes";

const insights = personalDreamInsights;
const parents = personalNotes;

function liveConnection(
  scope: AccessScope,
  scopeKey: string,
  task?: ResearchTaskReader
) {
  // A racing revision, withdrawal, or cancelled worker invalidates the read in
  // this same database snapshot. Never return an inference based on a stale parent.
  return and(
    eq(insights.workspaceId, scope.workspaceId),
    eq(insights.userId, scope.userId),
    eq(insights.scopeKey, scopeKey),
    eq(insights.dismissed, false),
    isNotNull(insights.content),
    sql`not exists (
      select 1 from jsonb_array_elements(${insights.content}->'citations') citation
      where not exists (
        select 1 from ${parents}
        where ${parents.workspaceId} = ${insights.workspaceId}
          and ${parents.userId} = ${insights.userId}
          and ${parents.scopeKey} = ${insights.scopeKey}
          and ${parents.id} = (citation->>'noteId')::uuid
          and ${parents.revision} = (citation->>'noteRevision')::integer
          and ${parents.content} is not null
      )
    )`,
    task
      ? exists(
          db
            .select({ id: chatTasks.id })
            .from(chatTasks)
            .where(
              and(
                boundResearchTask(scope, scopeKey, task),
                sql`${insights.premiseIds} <@ array(
        select (link->>'id')::uuid from jsonb_array_elements(${chatTasks.memoryHandoff}->'selection'->'notes') link
      )`
              )
            )
        )
      : undefined
  );
}

const summary = {
  id: insights.id,
  revision: insights.revision,
  title: sql<string>`${insights.content}->>'title'`,
  applicationScope: sql<string>`${insights.content}->>'applicationScope'`,
  openQuestion: sql<string | null>`${insights.content}->>'openQuestion'`,
  hasLimitingEvidence: sql<boolean>`jsonb_path_exists(${insights.content}, '$.citations[*] ? (@.role == "limit")')`,
};

function relatedEvidence(matchedNoteIds: string[]) {
  const matched = sql`array[${sql.join(
    matchedNoteIds.map((id) => sql`${id}::uuid`),
    sql`,`
  )}]::uuid[]`;
  const linked = sql<boolean>`${insights.premiseIds} && ${matched}`;
  const supported = sql<boolean>`exists (
    select 1 from jsonb_array_elements(${insights.content}->'citations') citation
    where citation->>'role' = 'support'
      and (citation->>'noteId')::uuid = any(${matched})
  )`;
  return { linked, supported };
}

function scopeOverlap(terms: ReturnType<typeof researchInterestTerms>) {
  if (terms.length === 0) return sql<number>`0::integer`;
  return sql<number>`(
    select count(*)::int from (values
      ${sql.join(
        terms.map(({ pattern }) => sql`(${pattern}::text)`),
        sql`,`
      )}
    ) as interest(pattern)
    where (${summary.applicationScope}) ~* pattern
  )`;
}

export async function recallDreamConnectionHints(
  scope: AccessScope,
  scopeKey: string,
  question: string,
  matchedNoteIds: string[],
  task?: ResearchTaskReader
) {
  if (!matchedNoteIds.length) return [];
  if (
    !task &&
    (researchInterestTerms(question).length ||
      !/다시|이어서|이전.{0,12}(?:계속|이어)|\b(?:resume|revisit|again|continue)\b/iu.test(
        question
      ))
  )
    return [];
  const { supported } = relatedEvidence(matchedNoteIds);
  // A hint can surface an unresolved investigation. A worker must also have
  // every premise in its authorized handoff, as enforced by liveConnection.
  return db
    .select({
      ...summary,
      scopedInterpretation: sql<null>`null`,
    })
    .from(insights)
    .where(and(liveConnection(scope, scopeKey, task), supported))
    .orderBy(desc(insights.updatedAt), insights.id)
    .limit(2);
}

export async function listDreamConnectionCandidates(
  scope: AccessScope,
  scopeKey: string,
  question: string,
  matchedNoteIds: string[]
) {
  const { linked, supported } = relatedEvidence(matchedNoteIds);
  const terms = researchInterestTerms(question).slice(0, 12);
  return (
    db
      .select({
        id: insights.id,
        applicationScope: summary.applicationScope,
      })
      .from(insights)
      .where(
        // A matched counterexample alone must not activate its inference.
        and(
          liveConnection(scope, scopeKey),
          or(supported, sql`not (${linked})`)
        )
      )
      // Overlap prioritizes candidates without excluding a paraphrase.
      .orderBy(
        desc(supported),
        desc(scopeOverlap(terms)),
        desc(insights.updatedAt),
        insights.id
      )
      .limit(12)
  );
}

export async function findDreamConnections(
  scope: AccessScope,
  scopeKey: string,
  input: { query?: string; offset?: number }
) {
  const { query, offset } = findPersonalNotesSchema.parse(input);
  const pattern = `%${query.replace(/[\\%_]/gu, "\\$&")}%`;
  const rows = await db
    .select(summary)
    .from(insights)
    .where(
      and(
        liveConnection(scope, scopeKey),
        query
          ? sql`concat_ws(' ', ${summary.title}, ${summary.applicationScope}, ${insights.content}->>'interpretation', ${summary.openQuestion}) ilike ${pattern}`
          : undefined
      )
    )
    .orderBy(desc(insights.updatedAt), insights.id)
    .limit(11)
    .offset(offset);
  return {
    items: rows.slice(0, 10),
    nextOffset: rows.length > 10 ? offset + 10 : null,
  };
}

export async function readDreamConnection(
  scope: AccessScope,
  scopeKey: string,
  id: string,
  task?: ResearchTaskReader
) {
  const [row] = await db
    .select({
      id: insights.id,
      revision: insights.revision,
      content: insights.content,
    })
    .from(insights)
    .where(and(liveConnection(scope, scopeKey, task), eq(insights.id, id)))
    .limit(1);
  return row?.content
    ? { id: row.id, revision: row.revision, ...row.content }
    : null;
}
