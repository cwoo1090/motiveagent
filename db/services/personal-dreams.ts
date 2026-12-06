import { createHash, randomUUID } from "node:crypto";
import {
  and,
  arrayContains,
  arrayOverlaps,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notExists,
  ne,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import {
  agentSessions,
  personalMemoryCaptures as captures,
  workspaceMemberships as members,
  db,
  personalDreamInsights as insights,
  personalDreamScopes as scopes,
  personalNotes as notes,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  dreamChangeSchema,
  hasIndependentDreamEvidence,
  isOneOffDreamStatement,
  type DreamChange,
  type DreamCitation,
  type DreamConnection,
  type DreamNote,
  type DreamUserEvidence,
} from "@shared/personal-memory/dreaming";
import { loadPersonalDreamContext } from "./personal-dream-context";
import { erasePersonalReviewHistory } from "./personal-reviews";
import {
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";

const quietMs = 15 * 60_000;
const leaseMs = 5 * 60_000;
const retryMs = 5 * 60_000;
const parkMs = 6 * 60 * 60_000;
const batchSize = 4;
const attemptsBeforeParking = 3;

function belongs(
  table: typeof scopes | typeof insights | typeof notes,
  scope: AccessScope,
  key: string
) {
  return and(
    eq(table.workspaceId, scope.workspaceId),
    eq(table.userId, scope.userId),
    eq(table.scopeKey, key)
  );
}

export async function enrollPersonalDream(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  now = new Date()
) {
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    const [source] = await tx
      .select({ id: agentSessions.sessionId })
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.workspaceId, scope.workspaceId),
          eq(agentSessions.createdByUserId, scope.userId),
          eq(agentSessions.sessionId, sessionId)
        )
      )
      .limit(1);
    if (!source) return;
    await tx
      .insert(scopes)
      .values({
        ...scope,
        scopeKey,
        namespace,
        lastActivityAt: now,
        availableAt: now,
        researchCasesInitialized: true,
      })
      .onConflictDoUpdate({
        target: [scopes.workspaceId, scopes.userId, scopes.scopeKey],
        set: {
          lastActivityAt: sql`greatest(${scopes.lastActivityAt}, excluded.last_activity_at)`,
          leaseToken: null,
          attempts: 0,
          availableAt: now,
        },
        setWhere: and(
          eq(scopes.namespace, namespace),
          lt(scopes.lastActivityAt, now)
        ),
      });
  });
}

// Called under the same member lock and transaction as the note write. Remove
// the derived text synchronously, including quotes from a withdrawn premise.
export async function invalidatePersonalDreams(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  id: string,
  now: Date,
  { restartQuietPeriod }: { restartQuietPeriod: boolean }
) {
  await tx
    .update(scopes)
    .set({
      // Re-reading older turns can invalidate an inference, but the user has
      // already waited through this session's quiet period.
      lastActivityAt: restartQuietPeriod
        ? sql`greatest(${scopes.lastActivityAt}, ${now.toISOString()}::timestamptz)`
        : undefined,
      availableAt: now,
      leaseToken: null,
      attempts: 0,
    })
    .where(belongs(scopes, scope, scopeKey));
  const affected = await tx
    .update(insights)
    .set({
      content: null,
      revision: sql`${insights.revision}+1`,
      updatedAt: now,
    })
    .where(
      and(
        belongs(insights, scope, scopeKey),
        isNotNull(insights.content),
        arrayContains(insights.premiseIds, [id])
      )
    )
    .returning({ parents: insights.premiseIds });
  const others = [
    ...new Set(
      affected.flatMap((row) => row.parents).filter((parent) => parent !== id)
    ),
  ];
  if (others.length)
    await tx
      .update(notes)
      .set({ dreamedRevision: 0, dreamRetryAt: null })
      .where(
        and(
          belongs(notes, scope, scopeKey),
          inArray(notes.id, others),
          isNotNull(notes.content)
        )
      );
}

function needsReview(now: Date) {
  return and(
    isNotNull(notes.content),
    lt(notes.dreamedRevision, notes.revision),
    or(isNull(notes.dreamRetryAt), lte(notes.dreamRetryAt, now))
  );
}

const activeResearchNote = and(
  isNotNull(notes.content),
  sql`${notes.content}->>'kind' is distinct from 'profile'`
);

async function parkBatch(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  ids: string[],
  now: Date
) {
  if (ids.length)
    await tx
      .update(notes)
      .set({ dreamRetryAt: new Date(now.getTime() + parkMs) })
      .where(and(belongs(notes, scope, scopeKey), inArray(notes.id, ids)));
  await tx
    .update(scopes)
    .set({ attempts: 0, leaseToken: null, availableAt: now })
    .where(belongs(scopes, scope, scopeKey));
}

function pendingCapture(
  scope: {
    workspaceId: string | typeof scopes.workspaceId;
    userId: string | typeof scopes.userId;
  },
  scopeKey: string | typeof scopes.scopeKey
) {
  return and(
    eq(captures.workspaceId, scope.workspaceId),
    eq(captures.userId, scope.userId),
    eq(captures.scopeKey, scopeKey),
    eq(captures.disposition, "pending")
  );
}

export async function claimPersonalDream(namespace: string, now = new Date()) {
  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({
        workspaceId: scopes.workspaceId,
        userId: scopes.userId,
        scopeKey: scopes.scopeKey,
      })
      .from(scopes)
      .innerJoin(
        members,
        and(
          eq(members.workspaceId, scopes.workspaceId),
          eq(members.userId, scopes.userId)
        )
      )
      .where(
        and(
          eq(scopes.namespace, namespace),
          notExists(
            tx
              .select({ id: captures.id })
              .from(captures)
              .where(pendingCapture(scopes, scopes.scopeKey))
          ),
          lte(scopes.lastActivityAt, new Date(now.getTime() - quietMs)),
          lte(scopes.availableAt, now),
          exists(
            tx
              .select({ id: notes.id })
              .from(notes)
              .where(
                and(
                  eq(notes.workspaceId, scopes.workspaceId),
                  eq(notes.userId, scopes.userId),
                  eq(notes.scopeKey, scopes.scopeKey),
                  or(
                    needsReview(now),
                    and(
                      sql`${scopes.userId} like 'telegram:%'`,
                      eq(scopes.researchCasesInitialized, false),
                      activeResearchNote
                    )
                  )
                )
              )
          )
        )
      )
      .orderBy(
        asc(scopes.availableAt),
        asc(scopes.lastActivityAt),
        asc(scopes.scopeKey)
      )
      .limit(1)
      .for("update", { of: members, skipLocked: true });
    if (!candidate) return null;
    const { scopeKey } = candidate;
    const scope = {
      workspaceId: candidate.workspaceId,
      userId: candidate.userId,
    };
    // Recheck after acquiring the same member lock as note writers.
    const [slot] = await tx
      .select()
      .from(scopes)
      .where(
        and(
          belongs(scopes, scope, scopeKey),
          eq(scopes.namespace, namespace),
          lte(scopes.lastActivityAt, new Date(now.getTime() - quietMs)),
          lte(scopes.availableAt, now),
          notExists(
            tx
              .select({ id: captures.id })
              .from(captures)
              .where(pendingCapture(scope, scopeKey))
          )
        )
      )
      .limit(1);
    if (!slot) return null;
    const initializeCases =
      scope.userId.startsWith("telegram:") && !slot.researchCasesInitialized;
    if (initializeCases) {
      // Revisit notes already checkpointed by the older cross-session rule.
      await tx
        .update(notes)
        .set({ dreamedRevision: 0, dreamRetryAt: null })
        .where(and(belongs(notes, scope, scopeKey), activeResearchNote));
      await tx
        .update(scopes)
        .set({ researchCasesInitialized: true, attempts: 0 })
        .where(belongs(scopes, scope, scopeKey));
    }
    const attempts = initializeCases ? 0 : slot.attempts;
    const changed = await tx
      .select({ id: notes.id, revision: notes.revision })
      .from(notes)
      .where(and(belongs(notes, scope, scopeKey), needsReview(now)))
      .orderBy(asc(notes.updatedAt), asc(notes.id))
      .limit(batchSize);
    const changedNoteIds = changed.map((n) => n.id);
    if (attempts >= attemptsBeforeParking) {
      await parkBatch(tx, scope, scopeKey, changedNoteIds, now);
      return null;
    }
    const leaseToken = randomUUID();
    await tx
      .update(scopes)
      .set({
        leaseToken,
        attempts: attempts + 1,
        availableAt: new Date(now.getTime() + leaseMs),
      })
      .where(belongs(scopes, scope, scopeKey));
    const previous = await tx
      .select({ ids: insights.premiseIds })
      .from(insights)
      .where(
        and(
          belongs(insights, scope, scopeKey),
          eq(insights.dismissed, false),
          arrayOverlaps(insights.premiseIds, changedNoteIds)
        )
      )
      .orderBy(desc(insights.updatedAt), asc(insights.id))
      .limit(8);
    const linked = [...new Set(previous.flatMap((row) => row.ids))];
    const inputs = await loadPersonalDreamContext(
      tx,
      scope,
      scopeKey,
      changedNoteIds,
      linked
    );
    const ids = inputs.map((n) => n.id);
    const rows = ids.length
      ? await tx
          .select({
            id: insights.id,
            revision: insights.revision,
            content: insights.content,
          })
          .from(insights)
          .where(
            and(
              belongs(insights, scope, scopeKey),
              isNotNull(insights.content),
              arrayOverlaps(insights.premiseIds, ids)
            )
          )
          .orderBy(desc(insights.updatedAt), asc(insights.id))
          .limit(8)
      : [];
    const connections: DreamConnection[] = rows.flatMap((r) =>
      r.content ? [{ id: r.id, revision: r.revision, ...r.content }] : []
    );
    return {
      namespace,
      scope,
      scopeKey,
      leaseToken,
      changedNoteIds,
      changed,
      notes: inputs,
      connections,
    };
  });
}

type Job = NonNullable<Awaited<ReturnType<typeof claimPersonalDream>>>;
function claimed(job: Job) {
  return and(
    belongs(scopes, job.scope, job.scopeKey),
    eq(scopes.namespace, job.namespace),
    eq(scopes.leaseToken, job.leaseToken)
  );
}

// Editing a title or rephrasing an interpretation does not introduce evidence
// for restoring a dismissed connection. Only its sourced investor evidence does.
function validateCitations(
  change: Exclude<DreamChange, null>,
  data: DreamNote[],
  job: Job
) {
  const citations = change.citations;
  if (!citations.some((c) => job.changedNoteIds.includes(c.noteId)))
    throw new Error("A dream must address a changed note.");
  const distinct = new Set<string>();
  const users: (DreamUserEvidence & { role: DreamCitation["role"] })[] = [];
  for (const c of citations) {
    const note = data.find(
      (candidate) =>
        candidate.id === c.noteId && candidate.revision === c.noteRevision
    );
    const s = note?.sources[c.sourceIndex];
    if (!note || !s || !s.text.includes(c.excerpt))
      throw new Error("Dream citation does not match the current source.");
    const key = JSON.stringify([c.noteId, c.sourceIndex]);
    if (distinct.has(key)) throw new Error("Duplicate dream citation.");
    distinct.add(key);
    if (
      change.action === "write" &&
      s.kind === "user_message" &&
      c.role === "support" &&
      isOneOffDreamStatement(s.text, c.excerpt)
    )
      throw new Error(
        "A one-off user request may limit a connection but cannot support a lasting interpretation."
      );
    if (s.kind === "user_message")
      users.push({
        note,
        source: s,
        role: c.role,
      });
  }
  const target = change.target;
  const old = target
    ? job.connections.find(
        (c) => c.id === target.id && c.revision === target.revision
      )
    : undefined;
  if (target && !old)
    throw new Error("Dream target was not supplied for review.");
  if (change.action === "write") {
    const support = users.filter((c) => c.role === "support");
    if (!hasIndependentDreamEvidence(job.scope.userId, support))
      throw new Error(
        "A connection needs two independently sourced user cases."
      );
    if (
      old &&
      !old.citations.some((c) => citations.some((p) => p.noteId === c.noteId))
    )
      throw new Error("A dream cannot overwrite an unrelated connection.");
  } else {
    const oldEvidence =
      old?.citations.map(
        (c) =>
          data.find((n) => n.id === c.noteId && n.revision === c.noteRevision)
            ?.sources[c.sourceIndex]
      ) ?? [];
    if (!oldEvidence.length || oldEvidence.some((s) => !s))
      throw new Error("Retirement requires the original connection evidence.");
    const latest = Math.max(
      ...oldEvidence.map((s) => Date.parse(s?.observedAt ?? ""))
    );
    if (
      !users.some(
        (u) =>
          u.role === "limit" &&
          job.changedNoteIds.includes(u.note.id) &&
          Date.parse(u.source.observedAt) >= latest &&
          !oldEvidence.some(
            (s) =>
              s?.kind === "user_message" &&
              s.sessionId === u.source.sessionId &&
              s.sourceId === u.source.sourceId
          )
      )
    )
      throw new Error(
        "Retirement requires new user evidence limiting the connection."
      );
  }
  const sourceIds = users
    .filter((u) => u.role === "support")
    .map((u) => JSON.stringify([u.source.sessionId, u.source.sourceId]));
  return createHash("sha256")
    .update(JSON.stringify([...new Set(sourceIds)].toSorted()))
    .digest("hex");
}

async function storeChange(
  tx: PersonalMemoryTransaction,
  job: Job,
  change: Exclude<DreamChange, null>,
  data: DreamNote[],
  now: Date
) {
  const mark = validateCitations(change, data, job);
  const basis = [...new Set(change.citations.map((c) => c.noteId))].toSorted();
  const target = change.target;
  const where = belongs(insights, job.scope, job.scopeKey);
  if (change.action === "retire") {
    await tx
      .update(insights)
      .set({
        content: null,
        premiseIds: [],
        dismissed: true,
        updatedAt: now,
        revision: change.target.revision + 1,
      })
      .where(
        and(
          where,
          eq(insights.id, change.target.id),
          eq(insights.revision, change.target.revision),
          isNotNull(insights.content)
        )
      );
    return;
  }
  // A copied note or an alternative quote from the same two user messages
  // cannot evade an explicit rejection of that evidence.
  const [duplicate] = await tx
    .select({ id: insights.id })
    .from(insights)
    .where(
      and(
        where,
        eq(insights.evidenceFingerprint, mark),
        or(
          eq(insights.dismissed, true),
          and(
            isNotNull(insights.content),
            target ? ne(insights.id, target.id) : undefined
          )
        )
      )
    )
    .limit(1);
  if (duplicate) return;
  const [existing] = await tx
    .select()
    .from(insights)
    .where(
      and(where, eq(insights.premiseIds, basis), eq(insights.dismissed, false))
    )
    .limit(1);

  if (existing && target && existing.id !== target.id) return;
  if (existing?.content && !target) return;
  const { title, interpretation, applicationScope, openQuestion, citations } =
    change;
  const values = {
    premiseIds: basis,
    evidenceFingerprint: mark,
    dismissed: false,
    updatedAt: now,
    content: {
      title,
      interpretation,
      applicationScope,
      openQuestion,
      citations,
    },
  };
  const prior = target ?? existing;
  if (prior) {
    await tx
      .update(insights)
      .set({ ...values, revision: prior.revision + 1 })
      .where(
        and(
          where,
          eq(insights.id, prior.id),
          eq(insights.revision, prior.revision)
        )
      );
  } else {
    await tx
      .insert(insights)
      .values({ ...job.scope, scopeKey: job.scopeKey, revision: 1, ...values });
  }
}

export async function finishPersonalDream(
  job: Job,
  proposal: DreamChange,
  now = new Date()
) {
  const change = dreamChangeSchema.parse(proposal);
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const [slot] = await tx
      .select()
      .from(scopes)
      .where(claimed(job))
      .limit(1)
      .for("update");
    if (!slot || slot.availableAt <= now) return;
    const [pending] = await tx
      .select({ id: captures.id })
      .from(captures)
      .where(pendingCapture(job.scope, job.scopeKey))
      .limit(1);
    if (pending) {
      await tx
        .update(scopes)
        .set({
          leaseToken: null,
          attempts: 0,
          availableAt: new Date(now.getTime() + retryMs),
        })
        .where(claimed(job));
      return;
    }
    if (change) {
      const ids = job.notes.map((n) => n.id);
      const rows = ids.length
        ? await tx
            .select()
            .from(notes)
            .where(
              and(
                belongs(notes, job.scope, job.scopeKey),
                inArray(notes.id, ids),
                isNotNull(notes.content)
              )
            )
        : [];
      const current = rows.flatMap((r) =>
        r.content
          ? [
              {
                ...r.content,
                id: r.id,
                revision: r.revision,
                questionOrigin: r.questionOrigin,
              },
            ]
          : []
      );
      if (
        !job.notes.every((n) =>
          current.some((r) => n.id === r.id && n.revision === r.revision)
        )
      )
        throw new Error("Dream inputs were superseded.");
      await storeChange(tx, job, change, current, now);
    }
    // A pass yielding one action only covers its cited changes. A no-op has
    // assessed the full changed batch, including any notes without useful text.
    const evaluated = change
      ? job.changed.filter((n) =>
          change.citations.some((c) => c.noteId === n.id)
        )
      : job.changed;
    for (const n of evaluated) {
      // oxlint-disable-next-line no-await-in-loop -- Version-check this bounded batch in the committing transaction.
      await tx
        .update(notes)
        .set({ dreamedRevision: n.revision, dreamRetryAt: null })
        .where(
          and(
            belongs(notes, job.scope, job.scopeKey),
            eq(notes.id, n.id),
            eq(notes.revision, n.revision)
          )
        );
    }
    await tx
      .update(scopes)
      .set({ attempts: 0, leaseToken: null, availableAt: now })
      .where(claimed(job));
  });
}

export async function failPersonalDream(job: Job, now = new Date()) {
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const [slot] = await tx
      .select()
      .from(scopes)
      .where(claimed(job))
      .limit(1)
      .for("update");
    if (!slot || slot.availableAt <= now) return;
    if (slot.attempts >= attemptsBeforeParking) {
      await parkBatch(tx, job.scope, job.scopeKey, job.changedNoteIds, now);
    } else {
      await tx
        .update(scopes)
        .set({
          leaseToken: null,
          availableAt: new Date(now.getTime() + retryMs),
        })
        .where(claimed(job));
    }
  });
}

export async function forgetPersonalDream(
  scope: AccessScope,
  scopeKey: string,
  id: string,
  expectedRevision: number,
  now = new Date()
) {
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    const where = and(belongs(insights, scope, scopeKey), eq(insights.id, id));
    const [row] = await tx.select().from(insights).where(where).limit(1);
    if (!row) return { status: "not_found" as const };
    if (row.dismissed && !row.content) return { status: "forgotten" as const };
    if (row.content && row.revision !== expectedRevision)
      return { status: "conflict" as const, revision: row.revision };
    await tx
      .update(insights)
      .set({
        content: null,
        premiseIds: [],
        dismissed: true,
        updatedAt: now,
        revision: row.revision + 1,
      })
      .where(where);
    await erasePersonalReviewHistory(tx, scope, scopeKey);
    await tx
      .update(scopes)
      .set({
        leaseToken: null,
        attempts: 0,
        lastActivityAt: now,
        availableAt: now,
      })
      .where(belongs(scopes, scope, scopeKey));
    return { status: "forgotten" as const, revision: row.revision + 1 };
  });
}
