import { randomUUID } from "node:crypto";
import { confirmedChatTaskResult } from "./confirmed-research";
import {
  and,
  asc,
  eq,
  gt,
  isNotNull,
  inArray,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import {
  agentSessions,
  chatTasks,
  db,
  personalMemoryCaptures as captures,
  personalMemoryWatermarks as watermarks,
  workspaceMemberships,
} from "@db";
import {
  memorySkipReasonSchema,
  type MemorySkipReason,
} from "@shared/personal-memory/skip-reason";
import type { AccessScope } from "@shared/identity/access-scope";
import type { MemoryTranscriptTurn } from "@shared/personal-memory/transcript";
import { getPriorMemoryTurns } from "./personal-transcript-reviews";
import {
  savePersonalNoteSchema,
  type SessionNoteSource,
} from "@shared/personal-memory/schema";
import {
  captureOwner,
  fenceMemoryCaptures,
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import {
  recordProfileReaffirmations,
  resolveAutomaticProfile,
} from "./personal-profile-receipts";
import { writePersonalNoteInTransaction } from "./personal-notes";

const maxAttempts = 3;
const leaseMs = 5 * 60_000;

type TurnCapture = {
  sessionId: string;
  turnId: string;
  turnSequence: number;
} & (
  | { sources: SessionNoteSource[]; suppress?: false }
  | { sources: []; suppress: true; observedAt: string }
);

async function isSuperseded(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string,
  turn: {
    sessionId: string;
    turnSequence: number;
    observedAt: Date;
    research?: typeof captures.$inferSelect.research;
  }
) {
  const [watermark] = await tx
    .select()
    .from(watermarks)
    .where(
      and(
        eq(watermarks.workspaceId, scope.workspaceId),
        eq(watermarks.userId, scope.userId),
        eq(watermarks.scopeKey, scopeKey)
      )
    );
  if (
    watermark?.explicitThrough &&
    turn.observedAt <= watermark.explicitThrough
  )
    return true;
  // A long-running investigation can finish after unrelated WebChat turns.
  // Its own selected note revision and explicit user corrections fence it.
  if (turn.research) return false;
  if (
    watermark?.processedThrough &&
    turn.observedAt < watermark.processedThrough
  )
    return true;
  const [newer] = await tx
    .select({ id: captures.id })
    .from(captures)
    .where(
      and(
        captureOwner(scope, scopeKey),
        eq(captures.sessionId, turn.sessionId),
        gt(captures.turnSequence, turn.turnSequence),
        or(
          eq(captures.disposition, "applied"),
          eq(captures.disposition, "skipped")
        )
      )
    )
    .limit(1);
  return !!newer;
}

function completedTask(
  scope: AccessScope,
  taskId: string,
  revision: number,
  workerSessionId: string
) {
  return and(
    eq(chatTasks.id, taskId),
    eq(chatTasks.workspaceId, scope.workspaceId),
    eq(chatTasks.createdByUserId, scope.userId),
    eq(chatTasks.workerSessionId, workerSessionId),
    eq(chatTasks.revision, revision),
    eq(chatTasks.status, "completed"),
    confirmedChatTaskResult()
  );
}

export async function materializeResearchCapture(
  scope: AccessScope,
  input: { taskId: string; taskRevision: number; workerSessionId: string }
): Promise<PersonalMemoryCaptureTarget | undefined> {
  const origin = {
    sessionId: input.workerSessionId,
    turnId: `worker-result:${input.taskId}:${String(input.taskRevision)}`,
  };
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    const [task] = await tx
      .select({
        id: chatTasks.id,
        chatSessionId: chatTasks.chatSessionId,
        handoff: chatTasks.memoryHandoff,
      })
      .from(chatTasks)
      .where(
        and(
          completedTask(
            scope,
            input.taskId,
            input.taskRevision,
            input.workerSessionId
          ),
          isNotNull(chatTasks.result)
        )
      )
      .for("update");
    if (!task) return undefined;
    if (!task.handoff) {
      // Recovery can win the staging transaction before the completion hook
      // reaches it. Wake the same pending job; its lease prevents a second run.
      const [queued] = await tx
        .select({ scopeKey: captures.scopeKey })
        .from(captures)
        .where(
          and(
            eq(captures.workspaceId, scope.workspaceId),
            eq(captures.userId, scope.userId),
            eq(captures.sessionId, origin.sessionId),
            eq(captures.turnId, origin.turnId),
            eq(captures.disposition, "pending")
          )
        )
        .limit(1);
      return queued && { scope, scopeKey: queued.scopeKey, ...origin };
    }
    let target: PersonalMemoryCaptureTarget | undefined;
    const { selection, userSource, completedSources = [] } = task.handoff;
    const batch = savePersonalNoteSchema.shape.sources.safeParse([
      userSource,
      ...completedSources,
    ]);
    if (
      selection?.notes.length &&
      batch.success &&
      completedSources.length &&
      batch.data[0]?.kind === "user_message" &&
      userSource.sessionId === task.chatSessionId &&
      batch.data
        .slice(1)
        .every(
          (s) =>
            s.kind === "tool_result" &&
            (s.toolName === "web_fetch" ||
              ((s.toolName === "read_filing" ||
                s.toolName === "search_filings") &&
                /^https:\/\/dart\.fss\.or\.kr\/dsaf001\/main\.do\?rcpNo=\d{14}$/u.test(
                  s.url
                ))) &&
            s.sessionId === input.workerSessionId
        ) &&
      batch.data.reduce((sum, s) => sum + s.text.length, 0) <= 8_000
    ) {
      const owned = await tx
        .select({ id: agentSessions.sessionId })
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.workspaceId, scope.workspaceId),
            eq(agentSessions.createdByUserId, scope.userId),
            inArray(agentSessions.sessionId, [
              task.chatSessionId,
              input.workerSessionId,
            ])
          )
        );
      if (owned.length === 2) {
        const researchTurn = {
          ...origin,
          turnSequence: input.taskRevision,
          observedAt: new Date(userSource.observedAt),
          research: {
            taskId: task.id,
            taskRevision: input.taskRevision,
            notes: selection.notes,
          },
        };
        const stale = await isSuperseded(
          tx,
          scope,
          selection.scopeKey,
          researchTurn
        );
        await tx
          .insert(captures)
          .values({
            ...scope,
            scopeKey: selection.scopeKey,
            ...researchTurn,
            disposition: stale ? "superseded" : "pending",
            sources: stale ? null : batch.data,
          })
          .onConflictDoNothing();
        if (!stale) target = { scope, scopeKey: selection.scopeKey, ...origin };
      }
    }
    // Clear the staging copy atomically with queue insertion, including empty
    // or no-longer-owned handoffs so these cannot block other investigators.
    await tx
      .update(chatTasks)
      .set({ memoryHandoff: null })
      .where(eq(chatTasks.id, task.id));
    return target;
  });
}

export async function materializeCompletedResearchCaptures() {
  const staged = await db
    .select({
      taskId: chatTasks.id,
      taskRevision: chatTasks.revision,
      workerSessionId: chatTasks.workerSessionId,
      workspaceId: chatTasks.workspaceId,
      userId: chatTasks.createdByUserId,
    })
    .from(chatTasks)
    .where(
      and(
        eq(chatTasks.status, "completed"),
        confirmedChatTaskResult(),
        isNotNull(chatTasks.memoryHandoff),
        isNotNull(chatTasks.workerSessionId),
        isNotNull(chatTasks.result)
      )
    )
    .orderBy(asc(chatTasks.finishedAt), asc(chatTasks.id))
    .limit(8);
  const results = await Promise.allSettled(
    staged.flatMap((row) =>
      row.workerSessionId
        ? [
            materializeResearchCapture(
              { workspaceId: row.workspaceId, userId: row.userId },
              { ...row, workerSessionId: row.workerSessionId }
            ),
          ]
        : []
    )
  );
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
}

export async function enqueuePersonalMemoryCapture(
  scope: AccessScope,
  scopeKey: string,
  input: TurnCapture
) {
  if (!input.suppress && !input.sources.length) return undefined;
  const sources = savePersonalNoteSchema.shape.sources.parse(input.sources);
  if (
    sources.some((s) => s.sessionId !== input.sessionId) ||
    sources.reduce((n, s) => n + s.text.length, 0) > 8_000
  )
    throw new Error("Invalid personal memory evidence batch.");
  const userTimes = sources
    .filter((s) => s.kind === "user_message")
    .map((s) => Date.parse(s.observedAt));
  const observedAt = new Date(
    input.suppress ? Date.parse(input.observedAt) : Math.max(...userTimes)
  );
  if (
    !Number.isFinite(observedAt.getTime()) ||
    !Number.isSafeInteger(input.turnSequence) ||
    input.turnSequence < 0
  )
    throw new Error("Missing personal memory turn provenance.");
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    const [owned] = await tx
      .select({ id: agentSessions.sessionId })
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.workspaceId, scope.workspaceId),
          eq(agentSessions.createdByUserId, scope.userId),
          eq(agentSessions.sessionId, input.sessionId)
        )
      );
    if (!owned) throw new Error("Personal memory source session unavailable.");
    const stale = await isSuperseded(tx, scope, scopeKey, {
      ...input,
      observedAt,
    });
    const discard = !!input.suppress || stale;
    const [inserted] = await tx
      .insert(captures)
      .values({
        ...scope,
        scopeKey,
        sessionId: input.sessionId,
        turnId: input.turnId,
        turnSequence: input.turnSequence,
        observedAt,
        firstUserObservedAt: input.suppress
          ? observedAt
          : new Date(Math.min(...userTimes)),
        transcriptRestricted: sources.some(
          (s) => s.kind === "user_message" && !!s.findingReply
        ),
        disposition: input.suppress
          ? "skipped"
          : stale
            ? "superseded"
            : "pending",
        skipReason: input.suppress ? "code.retention_request" : null,
        sources: discard ? null : sources,
      })
      .onConflictDoNothing({
        target: [
          captures.workspaceId,
          captures.userId,
          captures.scopeKey,
          captures.sessionId,
          captures.turnId,
        ],
      })
      .returning({ id: captures.id });
    if (input.suppress) {
      await fenceMemoryCaptures(tx, scope, scopeKey, observedAt, input);
      if (inserted)
        return {
          captureId: inserted.id,
          sessionId: input.sessionId,
          turnId: input.turnId,
          reason: "code.retention_request" as const,
        };
    }
    return undefined;
  });
}

export type PersonalMemoryCaptureTarget = Pick<
  TurnCapture,
  "sessionId" | "turnId"
> & {
  scope: AccessScope;
  scopeKey: string;
};

export async function claimPersonalMemoryCapture(
  now = new Date(),
  target?: PersonalMemoryCaptureTarget
) {
  return db.transaction(async (tx) => {
    // The recovery worker retires exhausted leases. A delivery callback only
    // attempts its own capture and leaves all queue maintenance to recovery.
    if (!target)
      await tx
        .update(captures)
        .set({ disposition: "failed", sources: null, leaseToken: null })
        .where(
          and(
            eq(captures.disposition, "pending"),
            eq(captures.attempts, maxAttempts),
            lte(captures.availableAt, now)
          )
        );
    const earlier = alias(captures, "other_pending");
    const ready = and(
      target &&
        and(
          captureOwner(target.scope, target.scopeKey),
          eq(captures.sessionId, target.sessionId),
          eq(captures.turnId, target.turnId)
        ),
      eq(captures.disposition, "pending"),
      lte(captures.availableAt, now),
      lt(captures.attempts, maxAttempts),
      notExists(
        tx
          .select({ id: earlier.id })
          .from(earlier)
          .where(
            and(
              eq(earlier.workspaceId, captures.workspaceId),
              eq(earlier.userId, captures.userId),
              eq(earlier.scopeKey, captures.scopeKey),
              ne(earlier.id, captures.id),
              eq(earlier.disposition, "pending"),
              or(
                and(
                  isNotNull(earlier.leaseToken),
                  gt(earlier.availableAt, now)
                ),
                lt(earlier.observedAt, captures.observedAt),
                and(
                  eq(earlier.observedAt, captures.observedAt),
                  lt(earlier.ordinal, captures.ordinal)
                )
              )
            )
          )
      )
    );
    const [row] = await tx
      .select({
        id: captures.id,
        workspaceId: captures.workspaceId,
        userId: captures.userId,
        scopeKey: captures.scopeKey,
        sessionId: captures.sessionId,
        turnId: captures.turnId,
        attempts: captures.attempts,
        sources: captures.sources,
        research: captures.research,
      })
      .from(captures)
      .innerJoin(
        workspaceMemberships,
        and(
          eq(workspaceMemberships.workspaceId, captures.workspaceId),
          eq(workspaceMemberships.userId, captures.userId)
        )
      )
      .where(ready)
      .orderBy(asc(captures.availableAt), asc(captures.ordinal))
      .limit(1)
      .for("update", { of: workspaceMemberships, skipLocked: true });
    if (!row?.sources) return null;
    const leaseToken = randomUUID();
    const [leased] = await tx
      .update(captures)
      .set({
        leaseToken,
        attempts: row.attempts + 1,
        availableAt: new Date(now.getTime() + leaseMs),
      })
      .where(and(eq(captures.id, row.id), ready))
      .returning({ id: captures.id });
    if (!leased) return null;
    return {
      id: row.id,
      scope: { workspaceId: row.workspaceId, userId: row.userId },
      scopeKey: row.scopeKey,
      sessionId: row.sessionId,
      turnId: row.turnId,
      sources: row.sources,
      research: row.research,
      leaseToken,
    };
  });
}

type Claimed = NonNullable<
  Awaited<ReturnType<typeof claimPersonalMemoryCapture>>
>;
type ProposedChange = Omit<z.input<typeof savePersonalNoteSchema>, "id"> & {
  id?: string;
};

function verifiedSelection(
  source: SessionNoteSource,
  candidate: SessionNoteSource
) {
  if (
    source.sessionId !== candidate.sessionId ||
    source.sourceId !== candidate.sourceId ||
    source.observedAt !== candidate.observedAt ||
    !candidate.text.trim() ||
    !source.text.includes(candidate.text)
  )
    return false;
  if (source.kind === "user_message")
    return (
      candidate.kind === "user_message" &&
      source.findingReply?.findingId === candidate.findingReply?.findingId &&
      source.findingReply?.noteId === candidate.findingReply?.noteId &&
      source.findingReply?.noteRevision === candidate.findingReply?.noteRevision
    );
  return (
    candidate.kind === "tool_result" &&
    candidate.url === source.url &&
    candidate.toolName === source.toolName &&
    candidate.requestedUrl === source.requestedUrl
  );
}

export async function completePersonalMemoryCapture(
  job: Claimed,
  decision:
    | ProposedChange
    | { action: "suppress" }
    | { action: "skip"; reason: MemorySkipReason }
    | null,
  transcript: readonly MemoryTranscriptTurn[] = []
) {
  // Skip follows the same ordering, evidence-erasure and reaffirmation path as
  // the original no-change decision. A stale lease never reports a reason.
  const { change, requestedReason } =
    decision && "action" in decision && decision.action === "skip"
      ? { change: null, requestedReason: decision.reason }
      : { change: decision, requestedReason: "code.no_change" as const };
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const [row] = await tx
      .select()
      .from(captures)
      .where(
        and(
          eq(captures.id, job.id),
          captureOwner(job.scope, job.scopeKey),
          eq(captures.leaseToken, job.leaseToken),
          eq(captures.disposition, "pending")
        )
      )
      .for("update");
    if (!row?.sources || row.availableAt <= new Date()) return undefined;
    let disposition: "skipped" | "applied" | "superseded" = "skipped";
    let reason: MemorySkipReason = requestedReason;
    const findingReply = row.sources.find(
      (source) => source.kind === "user_message" && source.findingReply
    );
    if (
      findingReply?.kind === "user_message" &&
      findingReply.findingReply &&
      change &&
      !("action" in change)
    ) {
      const anchor = findingReply.findingReply;
      if (
        change.kind !== "research" ||
        change.id !== anchor.noteId ||
        change.expectedRevision !== anchor.noteRevision ||
        !change.sources.some(
          (source) =>
            source.kind === "user_message" &&
            source.findingReply?.findingId === anchor.findingId
        )
      )
        throw new Error(
          "A finding reply may update only its original research note using the user's clarification."
        );
    }
    if (
      row.research &&
      change &&
      ("action" in change ||
        change.kind !== "research" ||
        !row.research.notes.some(
          (note) =>
            note.id === change.id && note.revision === change.expectedRevision
        ) ||
        !change.sources.some(
          (source) =>
            source.kind === "tool_result" && source.sessionId === row.sessionId
        ))
    ) {
      throw new Error(
        "Research result is outside its selected note or verified sources."
      );
    }
    const currentTask = row.research
      ? await tx
          .select({ id: chatTasks.id })
          .from(chatTasks)
          .where(
            completedTask(
              job.scope,
              row.research.taskId,
              row.research.taskRevision,
              row.sessionId
            )
          )
          .for("share")
      : undefined;
    // The user may have corrected or forgotten a note while the model was
    // reading an older exchange. Recheck its eligibility under the owner lock.
    const eligible =
      transcript.length && change
        ? await getPriorMemoryTurns(
            job.scope,
            job.scopeKey,
            job.sessionId,
            job.turnId,
            tx
          )
        : [];
    const contextChanged =
      change &&
      transcript.some(
        (turn) =>
          !eligible.some(
            (ref) =>
              ref.turnId === turn.turnId &&
              ref.turnSequence === turn.turnSequence
          )
      );
    if (contextChanged || (currentTask && !currentTask.length)) {
      disposition = "superseded";
    } else if (change && "action" in change) {
      reason = "code.retention_request";
      await fenceMemoryCaptures(
        tx,
        job.scope,
        job.scopeKey,
        row.observedAt,
        row
      );
    } else if (await isSuperseded(tx, job.scope, job.scopeKey, row)) {
      disposition = "superseded";
    } else {
      if (!row.research && !findingReply)
        await recordProfileReaffirmations(
          tx,
          job.scope,
          job.scopeKey,
          row.sources
        );
      if (change) {
        if ((change.id === undefined) !== (change.expectedRevision === 0))
          throw new Error("Personal memory capture target revision mismatch.");
        const snapshots =
          change.kind === "research" && !row.research && !findingReply
            ? [...row.sources, ...transcript.flatMap((turn) => turn.users)]
            : row.sources;
        const { id, expectedRevision, ...content } =
          savePersonalNoteSchema.parse({ ...change, id: change.id ?? row.id });
        if (
          !content.sources.length ||
          (transcript.length > 0 &&
            !content.sources.some((candidate) =>
              row.sources?.some((source) =>
                verifiedSelection(source, candidate)
              )
            )) ||
          content.sources.some(
            (candidate) =>
              !snapshots.some((s) => verifiedSelection(s, candidate))
          )
        )
          throw new Error(
            "Personal memory capture contains unverified evidence."
          );
        const resolved =
          content.kind === "profile"
            ? await resolveAutomaticProfile(
                tx,
                job.scope,
                job.scopeKey,
                change,
                row.sources,
                id
              )
            : { status: "write" as const, id, expectedRevision, content };
        if (resolved.status === "write") {
          const result = await writePersonalNoteInTransaction(
            tx,
            job.scope,
            job.scopeKey,
            resolved.id,
            resolved.expectedRevision,
            `capture:${row.id}`,
            resolved.content,
            "post-delivery"
          );
          disposition = result.status === "saved" ? "applied" : "superseded";
        } else {
          disposition = resolved.status;
          if (resolved.status === "skipped") reason = "code.duplicate";
        }
      }
    }
    const skipReason =
      disposition === "skipped" ? memorySkipReasonSchema.parse(reason) : null;
    await tx
      .update(captures)
      .set({ disposition, skipReason, sources: null, leaseToken: null })
      .where(eq(captures.id, row.id));
    if (!row.research)
      await tx
        .insert(watermarks)
        .values({
          ...job.scope,
          scopeKey: job.scopeKey,
          processedThrough: row.observedAt,
        })
        .onConflictDoUpdate({
          target: [
            watermarks.workspaceId,
            watermarks.userId,
            watermarks.scopeKey,
          ],
          set: {
            processedThrough: sql`greatest(${watermarks.processedThrough},excluded.processed_through)`,
          },
        });
    if (skipReason)
      return {
        captureId: row.id,
        sessionId: row.sessionId,
        turnId: row.turnId,
        reason: skipReason,
      };
    return undefined;
  });
}

export async function failPersonalMemoryCapture(
  job: Claimed,
  now = new Date()
) {
  // The lease token fences a late failure after another process takes over.
  const lastAttempt = sql`${captures.attempts} >= ${maxAttempts}`;
  await db
    .update(captures)
    .set({
      disposition: sql`case when ${lastAttempt} then 'failed' else 'pending' end`,
      sources: sql`case when ${lastAttempt} then null else ${captures.sources} end`,
      availableAt: new Date(now.getTime() + 30_000),
      leaseToken: null,
    })
    .where(
      and(
        captureOwner(job.scope, job.scopeKey),
        eq(captures.id, job.id),
        eq(captures.leaseToken, job.leaseToken),
        eq(captures.disposition, "pending")
      )
    );
}
