import { boundResearchTask, type ResearchTaskReader } from "./chat-task-memory";
import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";
import { agentSessions, chatTasks, db, personalNotes } from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  findPersonalNotesSchema,
  firstNoteQuestion,
  forgetPersonalNoteSchema,
  savePersonalNoteSchema,
  type PersonalNoteContent,
  type PersonalNoteSource,
} from "@shared/personal-memory/schema";
import { eraseWebChatDeliveredForNote } from "./webchat-delivered";
import { ensureScope } from "./scope";
import { syncProfileReceipts } from "./personal-profile-receipts";
import { invalidatePersonalDreams } from "./personal-dreams";
import { relatedPersonalNotes } from "./related-personal-notes";
import {
  fenceMemoryCaptures,
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";

function owner(scope: AccessScope, scopeKey: string) {
  return and(
    eq(personalNotes.workspaceId, scope.workspaceId),
    eq(personalNotes.userId, scope.userId),
    eq(personalNotes.scopeKey, scopeKey)
  );
}

function summaries(
  scope: AccessScope,
  scopeKey: string,
  {
    query = "",
    researchOnly = false,
  }: { query?: string; researchOnly?: boolean }
) {
  const pattern = `%${query.replace(/[\\%_]/gu, "\\$&")}%`;
  return db
    .select({
      id: personalNotes.id,
      title: sql<string>`${personalNotes.content}->>'title'`,
      revision: personalNotes.revision,
    })
    .from(personalNotes)
    .where(
      and(
        owner(scope, scopeKey),
        isNotNull(personalNotes.content),
        researchOnly
          ? sql`${personalNotes.content}->>'kind' IS DISTINCT FROM 'profile'`
          : undefined,
        query
          ? or(
              sql`(${personalNotes.content}->>'title') ILIKE ${pattern}`,
              sql`(${personalNotes.content}->>'body') ILIKE ${pattern}`
            )
          : undefined
      )
    )
    .orderBy(desc(personalNotes.updatedAt), personalNotes.id);
}

export async function recallPersonalNotes(
  scope: AccessScope,
  scopeKey: string,
  currentQuestion = ""
) {
  const [recent, related] = await Promise.all([
    summaries(scope, scopeKey, { researchOnly: true }).limit(9),
    relatedPersonalNotes(scope, scopeKey, currentQuestion),
  ]);
  const matched = new Set(related.map((note) => note.id));
  const ordered = [
    ...related,
    ...recent.filter((note) => !matched.has(note.id)),
  ];
  return {
    items: ordered.slice(0, 8),
    hasMore: ordered.length > 8,
    relatedCount: related.length,
  };
}

// The profile is a projection of live, user-sourced notes. Revisions and
// withdrawals affect it immediately, even when a later session reads it.
export async function readPersonalProfile(
  scope: AccessScope,
  scopeKey: string,
  reader?: ResearchTaskReader
) {
  const rows = await db
    .select({
      id: personalNotes.id,
      revision: personalNotes.revision,
      title: sql<string>`${personalNotes.content}->>'title'`,
      statement: sql<string>`${personalNotes.content}->'sources'->0->>'text'`,
    })
    .from(personalNotes)
    .where(
      and(
        owner(scope, scopeKey),
        reader &&
          exists(
            db
              .select({ id: chatTasks.id })
              .from(chatTasks)
              .where(boundResearchTask(scope, scopeKey, reader))
          ),
        sql`${personalNotes.content}->>'kind' = 'profile'`
      )
    )
    .orderBy(desc(personalNotes.updatedAt), personalNotes.id)
    .limit(9);
  return { items: rows.slice(0, 8), hasMore: rows.length > 8 };
}

export async function listPersonalMemoryCandidates(
  scope: AccessScope,
  scopeKey: string,
  currentQuestion = "",
  session?: {
    id: string;
    reviewOnly: boolean;
    sourceIds: string[];
  }
) {
  // A short follow-up may not name the issuer. Give notes citing this
  // conversation priority even after unrelated notes have pushed them out
  // of the recent index. Rank notes sharing these exact messages first.
  const sessionNotes = session
    ? db
        .select({ id: personalNotes.id })
        .from(personalNotes)
        .where(
          and(
            owner(scope, scopeKey),
            isNotNull(personalNotes.content),
            sql`${personalNotes.content}->>'kind' IS DISTINCT FROM 'profile'`,
            or(
              sql`${personalNotes.questionOrigin}->>'sessionId' = ${session.id}`,
              sql`${personalNotes.content}->'sources' @> ${JSON.stringify([
                { kind: "user_message", sessionId: session.id },
              ])}::jsonb`
            )
          )
        )
        .orderBy(
          desc(sql`(select count(*) from jsonb_array_elements(${personalNotes.content}->'sources') as s
                    where s->>'kind' = 'user_message' and s->>'sessionId' = ${session.id}
                    and ${JSON.stringify(session.sourceIds)}::jsonb ? (s->>'sourceId'))`),
          desc(personalNotes.updatedAt),
          personalNotes.id
        )
        .limit(8)
    : [];
  // Recall shows eight recent statements to the chat agent. A retrospective
  // correction can concern a much older one. Rank all scoped profile sentences
  // against the user's words and also include recent statements for paraphrases.
  const profileCandidates = session?.reviewOnly
    ? db
        .select({ id: personalNotes.id })
        .from(personalNotes)
        .where(
          and(
            owner(scope, scopeKey),
            sql`${personalNotes.content}->>'kind' = 'profile'`
          )
        )
        .orderBy(
          desc(sql`(select count(*) from regexp_split_to_table(lower(${personalNotes.content}->'sources'->0->>'text'), '[[:space:][:punct:]]+') term
             where length(term) > 1 and strpos(lower(${currentQuestion}), left(term, 4)) > 0)`),
          desc(personalNotes.updatedAt),
          personalNotes.id
        )
        .limit(64)
    : [];
  const [sessionItems, research, profile, correctionCandidates] =
    await Promise.all([
      sessionNotes,
      session?.reviewOnly
        ? null
        : recallPersonalNotes(scope, scopeKey, currentQuestion),
      session?.reviewOnly ? null : readPersonalProfile(scope, scopeKey),
      profileCandidates,
    ]);
  const ids = [
    ...new Set(
      [
        ...sessionItems,
        ...(research?.items ?? []),
        ...(profile?.items ?? []),
        ...correctionCandidates,
      ].map(({ id }) => id)
    ),
  ];
  if (!ids.length) return [];
  const rows = await db
    .select({
      id: personalNotes.id,
      revision: personalNotes.revision,
      content: personalNotes.content,
    })
    .from(personalNotes)
    .where(
      and(
        owner(scope, scopeKey),
        inArray(personalNotes.id, ids),
        isNotNull(personalNotes.content)
      )
    );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row?.content
      ? [
          {
            id,
            revision: row.revision,
            ...row.content,
            kind: row.content.kind ?? ("research" as const),
          },
        ]
      : [];
  });
}

export async function findPersonalNotes(
  scope: AccessScope,
  scopeKey: string,
  input: z.input<typeof findPersonalNotesSchema>
) {
  const { query, offset } = findPersonalNotesSchema.parse(input);
  const rows = await summaries(scope, scopeKey, { query })
    .limit(21)
    .offset(offset);
  return {
    items: rows.slice(0, 20),
    nextOffset: rows.length > 20 ? offset + 20 : null,
  };
}

export async function readPersonalNote(
  scope: AccessScope,
  scopeKey: string,
  id: string
) {
  const [row] = await db
    .select()
    .from(personalNotes)
    .where(
      and(
        owner(scope, scopeKey),
        eq(personalNotes.id, id),
        isNotNull(personalNotes.content)
      )
    )
    .limit(1);
  return row?.content
    ? {
        id: row.id,
        ...row.content,
        kind: row.content.kind ?? "research",
        revision: row.revision,
        updatedAt: row.updatedAt.toISOString(),
      }
    : null;
}

export async function savePersonalNote(
  scope: AccessScope,
  scopeKey: string,
  input: z.input<typeof savePersonalNoteSchema>,
  operationId: string
) {
  const { id, expectedRevision, ...changes } =
    savePersonalNoteSchema.parse(input);
  return writePersonalNote(
    scope,
    scopeKey,
    id,
    expectedRevision,
    operationId,
    changes
  );
}

export async function forgetPersonalNote(
  scope: AccessScope,
  scopeKey: string,
  input: z.input<typeof forgetPersonalNoteSchema>,
  operationId: string
) {
  const { id, expectedRevision } = forgetPersonalNoteSchema.parse(input);
  return writePersonalNote(
    scope,
    scopeKey,
    id,
    expectedRevision,
    operationId,
    null
  );
}

type NoteChanges = Omit<
  z.infer<typeof savePersonalNoteSchema>,
  "id" | "expectedRevision" | "sources"
> & { sources: PersonalNoteSource[] };

function mergeSources(
  current: PersonalNoteContent | null | undefined,
  changes: NoteChanges
) {
  const indexes = changes.retainedSourceIndexes ?? [];
  if (new Set(indexes).size !== indexes.length)
    throw new Error("Retained source indexes must be unique.");
  const sources = indexes.map((index) => {
    const source = current?.sources[index];
    if (!source)
      throw new Error(
        "Read the current note and select an existing source index."
      );
    return source;
  });
  const unique = new Map<string, PersonalNoteSource>();
  for (const source of [...sources, ...changes.sources]) {
    const key = JSON.stringify([
      source.kind,
      source.kind === "public_filing" ? source.receiptId : source.sessionId,
      source.kind === "public_filing" ? source.section : source.sourceId,
      source.text,
    ]);
    unique.set(key, source);
  }
  if (unique.size < 1 || unique.size > 8)
    throw new Error("A note must include 1 to 8 verified sources.");
  return [...unique.values()];
}

async function writePersonalNote(
  scope: AccessScope,
  scopeKey: string,
  id: string,
  expectedRevision: number,
  operationId: string,
  changes: NoteChanges | null
) {
  await ensureScope(scope);
  return db.transaction(async (transaction) => {
    await lockMemoryOwner(transaction, scope);
    return writePersonalNoteInTransaction(
      transaction,
      scope,
      scopeKey,
      id,
      expectedRevision,
      operationId,
      changes,
      "foreground"
    );
  });
}

// The caller holds the member lock for the whole note + capture transaction.
export async function writePersonalNoteInTransaction(
  transaction: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  id: string,
  expectedRevision: number,
  operationId: string,
  changes: NoteChanges | null,
  origin: "foreground" | "post-delivery" | "public-filing" | "transcript-review"
) {
  const identity = and(owner(scope, scopeKey), eq(personalNotes.id, id));
  const [current] = await transaction
    .select()
    .from(personalNotes)
    .where(identity)
    .limit(1);
  if (current?.lastOperationId === operationId) {
    return {
      id,
      revision: current.revision,
      status: current.content ? ("saved" as const) : ("forgotten" as const),
    };
  }
  if (current?.content === null) {
    return {
      id,
      revision: current.revision,
      status: changes ? ("conflict" as const) : ("forgotten" as const),
    };
  }
  if (!current && expectedRevision !== 0)
    return { id, status: "not_found" as const };
  if (current && expectedRevision !== current.revision)
    return { id, revision: current.revision, status: "conflict" as const };

  let content: PersonalNoteContent | null = null;
  if (origin === "public-filing" && !changes)
    throw new Error("Filing reviews cannot remove a note.");
  if (changes) {
    // Retained indexes refer to already verified snapshots in this exact revision.
    const filingWrite = origin === "public-filing";
    if (
      changes.sources.some(
        (source) => (source.kind === "public_filing") !== filingWrite
      ) ||
      (filingWrite &&
        (!current?.content ||
          current.content.kind === "profile" ||
          changes.kind !== "research" ||
          changes.sources.length === 0))
    ) {
      throw new Error(
        "Public filings may update an existing research note only through a verified filing review."
      );
    }
    const sources = mergeSources(current?.content, changes);
    const sessionIds = [
      ...new Set(
        changes.sources.flatMap((source) =>
          source.kind === "public_filing" ? [] : [source.sessionId]
        )
      ),
    ];
    if (origin === "foreground" && sessionIds.length > 0) {
      const owned = await transaction
        .select({ id: agentSessions.sessionId })
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.workspaceId, scope.workspaceId),
            eq(agentSessions.createdByUserId, scope.userId),
            inArray(agentSessions.sessionId, sessionIds)
          )
        );
      if (owned.length !== sessionIds.length)
        throw new Error("A selected source session is unavailable.");
    }
    const kind = changes.kind ?? current?.content?.kind ?? "research";
    if (
      kind === "profile" &&
      (sources.length !== 1 ||
        sources[0]?.kind !== "user_message" ||
        sources[0].text.length > 320)
    ) {
      throw new Error(
        "A profile statement needs exactly one short, verified quote from the user (up to 320 characters)."
      );
    }
    content = { kind, title: changes.title, body: changes.body, sources };
  }
  // Retain only the first verified message locator even when later sessions
  // revise a question. Legacy notes recover it once from the prior evidence.
  const priorOrigin =
    current?.questionOrigin ??
    firstNoteQuestion(current?.content?.sources ?? []);
  const questionOrigin = content
    ? (priorOrigin ?? firstNoteQuestion(content.sources))
    : null;
  if (!content && current?.content) {
    const sources = current.content.sources.filter(
      (s) => s.kind === "user_message"
    );
    await eraseWebChatDeliveredForNote(
      transaction,
      scope,
      scopeKey,
      id,
      priorOrigin ? [...sources, priorOrigin] : sources
    );
  }
  const revision = expectedRevision + 1;
  const values = {
    content,
    questionOrigin,
    revision,
    updatedAt: new Date(),
    lastOperationId: operationId,
    dreamRetryAt: null,
  };
  if (current) {
    await transaction.update(personalNotes).set(values).where(identity);
  } else {
    await transaction
      .insert(personalNotes)
      .values({ ...scope, scopeKey, id, ...values });
  }
  await syncProfileReceipts(
    transaction,
    scope,
    scopeKey,
    id,
    current?.content,
    content
  );
  await invalidatePersonalDreams(
    transaction,
    scope,
    scopeKey,
    id,
    values.updatedAt,
    { restartQuietPeriod: origin !== "transcript-review" }
  );
  if (origin === "foreground")
    await fenceMemoryCaptures(transaction, scope, scopeKey, values.updatedAt);
  return {
    id,
    revision,
    status: changes ? ("saved" as const) : ("forgotten" as const),
  };
}
