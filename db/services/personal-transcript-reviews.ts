import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { z } from "zod";
import {
  agentSessions,
  chats,
  db,
  personalDreamScopes as scopes,
  personalMemoryCaptures as captures,
  personalMemoryWatermarks as marks,
  personalNotes as notes,
  personalTranscriptReviews as reviews,
  workspaceMemberships as members,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  savePersonalNoteSchema,
  type SessionNoteSource,
} from "@shared/personal-memory/schema";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import {
  captureOwner,
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import {
  recordProfileReaffirmations,
  resolveAutomaticProfile,
} from "./personal-profile-receipts";
import { writePersonalNoteInTransaction } from "./personal-notes";

const quietMs = 15 * 60_000;
const leaseMs = 5 * 60_000;

function matchesCaptureOwner(
  table: typeof scopes | typeof marks | typeof reviews
) {
  return and(
    eq(table.workspaceId, captures.workspaceId),
    eq(table.userId, captures.userId),
    eq(table.scopeKey, captures.scopeKey)
  );
}

// This is the same underlying user-owned interactive session, even when no
// delivery receipt was retained by the separate filing/review pilots.
function ownedCaptures(connection: typeof db | PersonalMemoryTransaction) {
  return connection
    .select({
      sessionId: captures.sessionId,
      turnId: captures.turnId,
      turnSequence: captures.turnSequence,
      ordinal: captures.ordinal,
    })
    .from(captures)
    .innerJoin(
      agentSessions,
      and(
        eq(agentSessions.sessionId, captures.sessionId),
        eq(agentSessions.workspaceId, captures.workspaceId),
        eq(agentSessions.createdByUserId, captures.userId)
      )
    )
    .innerJoin(
      chats,
      and(
        eq(chats.sessionId, captures.sessionId),
        eq(chats.workspaceId, captures.workspaceId),
        inArray(chats.channel, ["channel:eve", "channel:telegram"])
      )
    )
    .leftJoin(marks, matchesCaptureOwner(marks));
}

function admitted() {
  return and(
    isNull(captures.research),
    eq(captures.transcriptRestricted, false),
    // Legacy terminal rows erased their finding target with the payload. A
    // retained related-note receipt cannot safely distinguish a directed reply.
    sql`(${captures.firstUserObservedAt} is not null or not exists (
      select 1 from webchat_delivered_turns d
      where (d.workspace_id,d.user_id,d.scope_key,d.session_id,d.turn_id)
        = (${captures.workspaceId},${captures.userId},${captures.scopeKey},${captures.sessionId},${captures.turnId})
        and cardinality(d.related_note_ids) > 0))`,
    or(
      isNull(marks.explicitThrough),
      gt(captures.firstUserObservedAt, marks.explicitThrough)
    )
  );
}

function settled() {
  return and(
    admitted(),
    gt(captures.attempts, 0),
    inArray(captures.disposition, ["skipped", "applied"])
  );
}

export const personalTranscriptSearchPageSize = 48;

export function listRecentPersonalTranscriptTurns(
  scope: AccessScope,
  scopeKey: string,
  currentSessionId: string,
  before?: number
) {
  const telegram = scope.userId.startsWith("telegram:");
  return ownedCaptures(db)
    .where(
      and(
        captureOwner(scope, scopeKey),
        telegram
          ? eq(captures.sessionId, currentSessionId)
          : ne(captures.sessionId, currentSessionId),
        telegram && before !== undefined
          ? lt(captures.turnSequence, before)
          : undefined,
        settled()
      )
    )
    .orderBy(desc(telegram ? captures.turnSequence : captures.ordinal))
    .limit(personalTranscriptSearchPageSize);
}

export async function getPriorMemoryTurns(
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  turnId: string,
  connection: typeof db | PersonalMemoryTransaction = db
) {
  const source = and(
    captureOwner(scope, scopeKey),
    eq(captures.sessionId, sessionId)
  );
  const [current] = await ownedCaptures(connection)
    .where(
      and(
        source,
        eq(captures.turnId, turnId),
        admitted(),
        inArray(captures.disposition, ["pending", "applied", "skipped"]),
        or(eq(captures.disposition, "pending"), gt(captures.attempts, 0))
      )
    )
    .limit(1);
  if (!current) return [];
  const prior = await ownedCaptures(connection)
    .where(
      and(source, settled(), lt(captures.turnSequence, current.turnSequence))
    )
    .orderBy(desc(captures.turnSequence), desc(captures.ordinal))
    .limit(4);
  return prior
    .toReversed()
    .map((turn) => ({ turnId: turn.turnId, turnSequence: turn.turnSequence }));
}

function reviewOwner(scope: AccessScope, scopeKey: string, sessionId: string) {
  return and(
    eq(reviews.workspaceId, scope.workspaceId),
    eq(reviews.userId, scope.userId),
    eq(reviews.scopeKey, scopeKey),
    eq(reviews.sessionId, sessionId)
  );
}

async function loadWindow(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  throughOrdinal: number,
  endOrdinal?: number
) {
  const source = and(
    captureOwner(scope, scopeKey),
    eq(captures.sessionId, sessionId),
    settled()
  );
  const freshTurns = await ownedCaptures(tx)
    .where(
      and(
        source,
        gt(captures.ordinal, throughOrdinal),
        endOrdinal !== undefined ? lte(captures.ordinal, endOrdinal) : undefined
      )
    )
    .orderBy(asc(captures.ordinal))
    .limit(8);
  const first = freshTurns[0];
  const prior =
    throughOrdinal && first
      ? await ownedCaptures(tx)
          .where(
            and(
              source,
              lte(captures.ordinal, throughOrdinal),
              lt(captures.turnSequence, first.turnSequence)
            )
          )
          .orderBy(desc(captures.turnSequence), desc(captures.ordinal))
          .limit(4)
      : [];
  return {
    freshTurns,
    turns: [...prior, ...freshTurns].toSorted(
      (a, b) => a.turnSequence - b.turnSequence
    ),
  };
}

// Normal writes, explicit corrections and enrollment lock the same member.
// Check the complete scope again before committing a slow model result.
async function currentState(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  namespace: string
) {
  const [state] = await tx
    .select({
      activity: scopes.lastActivityAt,
      explicitThrough: marks.explicitThrough,
      latestOrdinal: sql<string>`(select coalesce(max(c.ordinal),0)::text from personal_memory_captures c where (c.workspace_id,c.user_id,c.scope_key)=(${scopes.workspaceId},${scopes.userId},${scopes.scopeKey}))`,
      pending: sql<boolean>`exists(select 1 from personal_memory_captures c where (c.workspace_id,c.user_id,c.scope_key)=(${scopes.workspaceId},${scopes.userId},${scopes.scopeKey}) and c.disposition='pending')`,
      noteVersion: sql<string>`(select coalesce(sum(n.revision),0)::text from personal_notes n where (n.workspace_id,n.user_id,n.scope_key)=(${scopes.workspaceId},${scopes.userId},${scopes.scopeKey}))`,
    })
    .from(scopes)
    .leftJoin(
      marks,
      and(
        eq(marks.workspaceId, scopes.workspaceId),
        eq(marks.userId, scopes.userId),
        eq(marks.scopeKey, scopes.scopeKey)
      )
    )
    .where(
      and(
        eq(scopes.workspaceId, scope.workspaceId),
        eq(scopes.userId, scope.userId),
        eq(scopes.scopeKey, scopeKey),
        eq(scopes.namespace, namespace)
      )
    );
  return state;
}

export async function claimPersonalTranscriptReview(
  namespace: string,
  now = new Date()
) {
  return db.transaction(async (tx) => {
    const quietBefore = new Date(now.getTime() - quietMs);
    const [candidate] = await tx
      .select({
        workspaceId: captures.workspaceId,
        userId: captures.userId,
        scopeKey: captures.scopeKey,
        sessionId: captures.sessionId,
        throughOrdinal: reviews.throughOrdinal,
        profileThroughOrdinal: reviews.profileThroughOrdinal,
        ordinal: captures.ordinal,
        attempts: reviews.attempts,
      })
      .from(captures)
      .innerJoin(scopes, matchesCaptureOwner(scopes))
      .innerJoin(
        members,
        and(
          eq(members.workspaceId, captures.workspaceId),
          eq(members.userId, captures.userId)
        )
      )
      .innerJoin(
        agentSessions,
        and(
          eq(agentSessions.sessionId, captures.sessionId),
          eq(agentSessions.workspaceId, captures.workspaceId),
          eq(agentSessions.createdByUserId, captures.userId)
        )
      )
      .innerJoin(
        chats,
        and(
          eq(chats.sessionId, captures.sessionId),
          eq(chats.workspaceId, captures.workspaceId),
          inArray(chats.channel, ["channel:eve", "channel:telegram"])
        )
      )
      .leftJoin(marks, matchesCaptureOwner(marks))
      .leftJoin(
        reviews,
        and(
          matchesCaptureOwner(reviews),
          eq(reviews.sessionId, captures.sessionId)
        )
      )
      .where(
        and(
          eq(scopes.namespace, namespace),
          lte(scopes.lastActivityAt, quietBefore),
          settled(),
          sql`${captures.ordinal}>coalesce(${reviews.profileThroughOrdinal},0)`,
          or(isNull(reviews.availableAt), lte(reviews.availableAt, now)),
          sql`not exists (select 1 from personal_memory_captures p where (p.workspace_id,p.user_id,p.scope_key)=(${captures.workspaceId},${captures.userId},${captures.scopeKey}) and p.disposition='pending')`
        )
      )
      .orderBy(asc(captures.ordinal))
      .limit(1)
      .for("update", { of: members, skipLocked: true });
    if (!candidate) return null;
    const { workspaceId, userId, scopeKey, sessionId } = candidate;
    const scope = { workspaceId, userId };
    const state = await currentState(tx, scope, scopeKey, namespace);
    if (!state || state.pending || state.activity > quietBefore) return null;
    const throughOrdinal = candidate.throughOrdinal ?? 0;
    const profileThroughOrdinal = candidate.profileThroughOrdinal ?? 0;
    // Previously deployed workers reviewed these turns for research alone.
    // Limit this batch to the old frontier; newer research still gets its own pass.
    const profilesOnly = candidate.ordinal <= throughOrdinal;
    const batch = await loadWindow(
      tx,
      scope,
      scopeKey,
      sessionId,
      profileThroughOrdinal,
      profilesOnly ? throughOrdinal : undefined
    );
    if (!batch.freshTurns.length) return null;
    const leaseToken = randomUUID();
    const lease = {
      leaseToken,
      attempts: (candidate.attempts ?? 0) + 1,
      availableAt: new Date(now.getTime() + leaseMs),
    };
    const [claimed] = await tx
      .insert(reviews)
      .values({ ...scope, scopeKey, sessionId, ...lease })
      .onConflictDoUpdate({
        target: [
          reviews.workspaceId,
          reviews.userId,
          reviews.scopeKey,
          reviews.sessionId,
        ],
        set: lease,
        setWhere: and(
          lte(reviews.availableAt, now),
          eq(reviews.throughOrdinal, throughOrdinal),
          eq(reviews.profileThroughOrdinal, profileThroughOrdinal)
        ),
      })
      .returning({ sessionId: reviews.sessionId });
    if (!claimed) return null;
    return {
      ...batch,
      scope,
      namespace,
      scopeKey,
      sessionId,
      throughOrdinal,
      profileThroughOrdinal,
      profilesOnly,
      leaseToken,
      state,
      explicitThrough: state.explicitThrough,
    };
  });
}

type Job = NonNullable<
  Awaited<ReturnType<typeof claimPersonalTranscriptReview>>
>;
type Change = Omit<z.input<typeof savePersonalNoteSchema>, "id"> & {
  id?: string;
};
interface Evidence {
  turnId: string;
  sources: readonly SessionNoteSource[];
}

function sameWindow(left: Job["turns"], right: Job["turns"]) {
  return (
    left.length === right.length &&
    left.every((turn, i) => turn.ordinal === right[i]?.ordinal)
  );
}

function verified(source: SessionNoteSource, candidate: SessionNoteSource) {
  return (
    source.kind === "user_message" &&
    candidate.kind === "user_message" &&
    !source.findingReply &&
    !candidate.findingReply &&
    source.sessionId === candidate.sessionId &&
    source.sourceId === candidate.sourceId &&
    source.observedAt === candidate.observedAt &&
    Boolean(candidate.text.trim()) &&
    source.text.includes(candidate.text)
  );
}

async function saveReview(
  tx: PersonalMemoryTransaction,
  job: Job,
  change: Change,
  evidence: readonly Evidence[],
  operationId: string
) {
  const { id, expectedRevision, ...content } = savePersonalNoteSchema.parse({
    ...change,
    id: change.id ?? randomUUID(),
  });
  const turnIds = new Set(job.turns.map((t) => t.turnId));
  const fresh = new Set(job.freshTurns.map((t) => t.turnId));
  const citedUsers = content.sources.filter((s) => s.kind === "user_message");
  const freshUserIds = citedUsers
    .filter((source) =>
      evidence.some(
        (turn) =>
          fresh.has(turn.turnId) &&
          turn.sources.some((original) => verified(original, source))
      )
    )
    .map((source) => source.sourceId);
  if (
    content.kind !== "research" ||
    !freshUserIds.length ||
    (change.id === undefined) !== (expectedRevision === 0) ||
    !mayRetainWebChatText(content.title) ||
    !mayRetainWebChatText(content.body) ||
    content.sources.some(
      (source) =>
        source.sessionId !== job.sessionId ||
        (job.explicitThrough !== null &&
          Date.parse(source.observedAt) <= job.explicitThrough.getTime()) ||
        !mayRetainWebChatText(source.text) ||
        !evidence.some(
          (turn) =>
            turnIds.has(turn.turnId) &&
            turn.sources.some((original) => verified(original, source))
        )
    )
  )
    throw new Error(
      "Transcript research must cite verified evidence including a newly reviewed user message."
    );

  const scopedNotes = and(
    eq(notes.workspaceId, job.scope.workspaceId),
    eq(notes.userId, job.scope.userId),
    eq(notes.scopeKey, job.scopeKey)
  );
  if (!change.id) {
    const overlaps = await tx
      .select({
        id: notes.id,
        revision: notes.revision,
        content: notes.content,
      })
      .from(notes)
      .where(
        and(
          scopedNotes,
          sql`${notes.content}->>'kind' is distinct from 'profile'`,
          sql`exists(select 1 from jsonb_array_elements(${notes.content}->'sources') src
        where src->>'kind'='user_message' and src->>'sessionId'=${job.sessionId}
        and ${inArray(
          sql<string>`src->>'sourceId'`,
          citedUsers.map((s) => s.sourceId)
        )})`
        )
      );
    // A renamed investigation can re-cite its premise and add a constraint.
    // Match the actual passage: independent questions inside one message can
    // cite different passages and remain separate.
    const matches = overlaps.flatMap((row) => {
      if (!row.content) return [];
      const previous = row.content.sources.filter(
        (s) => s.kind === "user_message"
      );
      const covered = citedUsers.map((s) =>
        previous.some((old) => verified(old, s))
      );
      const related = citedUsers.some((s) =>
        previous.some((old) => verified(old, s) || verified(s, old))
      );
      return related ? [{ ...row, content: row.content, covered }] : [];
    });
    if (matches.some((match) => match.covered.every(Boolean))) return;
    if (matches.length > 1)
      throw new Error(
        "Choose the existing research note for these overlapping passages."
      );
    const match = matches[0];
    if (match) {
      const added = citedUsers.filter((_, index) => !match.covered[index]);
      const previous = match.content;
      const body = previous.body.includes(content.body)
        ? previous.body
        : `${previous.body}\n\n${content.body}`;
      if (previous.sources.length + added.length > 8 || body.length > 12_000)
        throw new Error(
          "Consolidate the existing research note and select the evidence to retain."
        );
      await writePersonalNoteInTransaction(
        tx,
        job.scope,
        job.scopeKey,
        match.id,
        match.revision,
        operationId,
        {
          ...content,
          title: previous.title,
          body,
          sources: added,
          retainedSourceIndexes: previous.sources.map((_, index) => index),
        },
        "transcript-review"
      );
      return;
    }
  }
  if (change.id) {
    const [target] = await tx
      .select({ content: notes.content })
      .from(notes)
      .where(
        and(
          scopedNotes,
          eq(notes.id, change.id),
          eq(notes.revision, expectedRevision)
        )
      );
    if (!target?.content || target.content.kind === "profile") return;
  }
  await writePersonalNoteInTransaction(
    tx,
    job.scope,
    job.scopeKey,
    id,
    expectedRevision,
    operationId,
    content,
    "transcript-review"
  );
}

// Apply multiple independent statements alongside the research revision and its
// cursor. Process newer corrections first when a batch targets the same note.
async function saveReviewProfiles(
  tx: PersonalMemoryTransaction,
  job: Job,
  profiles: readonly Change[],
  evidence: readonly Evidence[]
) {
  const fresh = new Set(job.freshTurns.map((t) => t.turnId));
  const originals = evidence
    .filter((t) => fresh.has(t.turnId))
    .flatMap((t) =>
      t.sources.filter((source) => source.sessionId === job.sessionId)
    );
  await recordProfileReaffirmations(tx, job.scope, job.scopeKey, originals);
  const ordered = profiles.toSorted(
    (a, b) =>
      Date.parse(b.sources[0]?.observedAt ?? "") -
      Date.parse(a.sources[0]?.observedAt ?? "")
  );
  for (const proposal of ordered) {
    const parsed = savePersonalNoteSchema.parse({
      ...proposal,
      id: proposal.id ?? randomUUID(),
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Share one transaction and observe earlier profile writes and receipts.
    const resolved = await resolveAutomaticProfile(
      tx,
      job.scope,
      job.scopeKey,
      proposal,
      originals,
      parsed.id
    );
    if (resolved.status !== "write") continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each statement has its own target revision under the shared owner lock.
    const result = await writePersonalNoteInTransaction(
      tx,
      job.scope,
      job.scopeKey,
      resolved.id,
      resolved.expectedRevision,
      `transcript:${job.leaseToken}:${String(resolved.expectedRevision)}`,
      resolved.content,
      "transcript-review"
    );
    if (result.status !== "saved")
      throw new Error(
        "A transcript profile changed before it could be recorded."
      );
  }
}

export async function finishPersonalTranscriptReview(
  job: Job,
  changes: readonly Change[],
  evidence: readonly Evidence[],
  options: Date | { now?: Date; profiles?: readonly Change[] } = {}
) {
  const now = options instanceof Date ? options : (options.now ?? new Date());
  const profiles = options instanceof Date ? [] : (options.profiles ?? []);
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const identity = and(
      reviewOwner(job.scope, job.scopeKey, job.sessionId),
      eq(reviews.leaseToken, job.leaseToken),
      gt(reviews.availableAt, now)
    );
    const [slot] = await tx
      .select({
        throughOrdinal: reviews.throughOrdinal,
        profileThroughOrdinal: reviews.profileThroughOrdinal,
      })
      .from(reviews)
      .where(identity)
      .for("update");
    if (
      !slot ||
      slot.throughOrdinal !== job.throughOrdinal ||
      slot.profileThroughOrdinal !== job.profileThroughOrdinal
    )
      return;
    const state = await currentState(
      tx,
      job.scope,
      job.scopeKey,
      job.namespace
    );
    const window = await loadWindow(
      tx,
      job.scope,
      job.scopeKey,
      job.sessionId,
      job.profileThroughOrdinal,
      job.profilesOnly ? job.throughOrdinal : undefined
    );
    const current =
      state &&
      !state.pending &&
      state.latestOrdinal === job.state.latestOrdinal &&
      state.noteVersion === job.state.noteVersion &&
      state.activity.getTime() === job.state.activity.getTime() &&
      state.explicitThrough?.getTime() ===
        job.state.explicitThrough?.getTime() &&
      sameWindow(window.turns, job.turns);
    if (current) {
      if (!job.profilesOnly) {
        const targets = changes.flatMap(({ id }) => (id ? [id] : []));
        if (new Set(targets).size !== targets.length)
          throw new Error(
            "Combine updates to the same research note in one proposal."
          );
        // Write explicit updates first so a new proposal's overlap check sees the current revision.
        const ordered = changes.toSorted(
          (a, b) => Number(Boolean(b.id)) - Number(Boolean(a.id))
        );
        for (const [index, change] of ordered.entries()) {
          // oxlint-disable-next-line no-await-in-loop -- Each proposal must observe earlier writes in this transaction.
          await saveReview(
            tx,
            job,
            change,
            evidence,
            `transcript:${job.leaseToken}:research:${String(index)}`
          );
        }
      }
      await saveReviewProfiles(tx, job, profiles, evidence);
    }
    const endOrdinal = current
      ? Math.max(...window.freshTurns.map((t) => t.ordinal))
      : job.profileThroughOrdinal;
    await tx
      .update(reviews)
      .set({
        throughOrdinal: Math.max(job.throughOrdinal, endOrdinal),
        profileThroughOrdinal: endOrdinal,
        leaseToken: null,
        attempts: 0,
        availableAt: now,
      })
      .where(identity);
  });
}

export async function failPersonalTranscriptReview(job: Job, now = new Date()) {
  await db
    .update(reviews)
    .set({
      leaseToken: null,
      availableAt: sql`case when ${reviews.attempts} >= 3 then ${new Date(now.getTime() + 6 * 60 * 60_000).toISOString()}::timestamptz else ${new Date(now.getTime() + 60_000).toISOString()}::timestamptz end`,
    })
    .where(
      and(
        reviewOwner(job.scope, job.scopeKey, job.sessionId),
        eq(reviews.leaseToken, job.leaseToken)
      )
    );
}

// Give recent, already-reviewed captures a chance to reach Postgres before their
// Workflow expires. A deferred claim can be retried after a crash or provider outage.
export async function claimConversationArchiveBatch(namespace: string) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: captures.id,
        scope: { workspaceId: captures.workspaceId, userId: captures.userId },
        sessionId: captures.sessionId,
        turnId: captures.turnId,
        turnSequence: captures.turnSequence,
      })
      .from(captures)
      .innerJoin(
        scopes,
        and(matchesCaptureOwner(scopes), eq(scopes.namespace, namespace))
      )
      .leftJoin(marks, matchesCaptureOwner(marks))
      .where(
        and(
          settled(),
          lte(captures.archiveCheckAt, sql`now()`),
          gt(captures.observedAt, sql`now() - interval '7 days'`)
        )
      )
      .orderBy(asc(captures.archiveCheckAt), asc(captures.ordinal))
      .limit(24)
      .for("update", { of: captures, skipLocked: true });
    if (rows.length)
      await tx
        .update(captures)
        .set({ archiveCheckAt: sql`now() + interval '1 hour'` })
        .where(
          inArray(
            captures.id,
            rows.map((r) => r.id)
          )
        );
    return rows;
  });
}

export async function finishConversationArchiveBatch(ids: string[]) {
  if (ids.length)
    await db
      .update(captures)
      .set({ archiveCheckAt: null })
      .where(inArray(captures.id, ids));
}
