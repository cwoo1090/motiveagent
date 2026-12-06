import { reviewChannel, telegramReviewEnabled } from "./webchat-pilot";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, gte, lt, lte, sql } from "drizzle-orm";
import {
  agentSessions,
  chats,
  db,
  personalReviewRuns as runs,
  personalReviewScopes as scopes,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  personalReviewDecisionSchema,
  type PersonalReviewDecision,
} from "@shared/personal-memory/review";
import {
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import {
  loadPersonalReviewContext,
  reviewEvidenceRefs,
} from "./personal-review-context";
import { admitPersonalReviewResearch } from "./personal-review-research";

const minute = 60_000;
const quietMs = 30 * minute;
const dayMs = 24 * 60 * minute;
const leaseMs = 5 * minute;
const after = (date: Date, ms: number) => new Date(date.getTime() + ms);

function owner(
  table: typeof scopes | typeof runs,
  scope: AccessScope,
  scopeKey: string
) {
  return and(
    eq(table.workspaceId, scope.workspaceId),
    eq(table.userId, scope.userId),
    eq(table.scopeKey, scopeKey)
  );
}

// Registration may be replayed by the channel. Only a genuinely new delivery
// or pending user turn should reset a previously scheduled review.
export async function registerPersonalReviewScope(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  now = new Date()
) {
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, scope);
    const [session] = await tx
      .select({ id: agentSessions.sessionId })
      .from(agentSessions)
      .innerJoin(
        chats,
        and(
          eq(chats.sessionId, agentSessions.sessionId),
          eq(chats.workspaceId, agentSessions.workspaceId)
        )
      )
      .where(
        and(
          eq(agentSessions.sessionId, sessionId),
          eq(agentSessions.workspaceId, scope.workspaceId),
          eq(agentSessions.createdByUserId, scope.userId),
          eq(chats.channel, reviewChannel(scope))
        )
      )
      .limit(1);
    if (!session) return;
    const dueAt = after(now, quietMs);
    await tx
      .insert(scopes)
      .values({
        ...scope,
        namespace,
        scopeKey,
        lastActivityAt: now,
        dueAt,
        availableAt: dueAt,
        reason: "quiet",
      })
      .onConflictDoNothing();
  });
}

export async function touchPersonalReview(
  tx: PersonalMemoryTransaction,
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  activityAt: Date
) {
  // A delayed receipt can arrive after this day's review was completed. Its
  // scheduled instant must be later than that completed run's identity.
  const dueAt = sql`greatest(${after(activityAt, quietMs).toISOString()}::timestamptz, ${scopes.lastReviewedAt} + interval '30 minutes')`;
  await tx
    .update(scopes)
    .set({
      lastActivityAt: activityAt,
      dueAt,
      availableAt: dueAt,
      reason: "quiet",
      leaseToken: null,
      attempts: 0,
    })
    .where(
      and(
        owner(scopes, scope, scopeKey),
        eq(scopes.namespace, namespace),
        lt(scopes.lastActivityAt, activityAt)
      )
    );
}

// Previous decisions may themselves have informed later decisions. Scrub the
// scope's derived history under the same lock as the underlying withdrawal.
export async function erasePersonalReviewHistory(
  tx: PersonalMemoryTransaction,
  scope: AccessScope,
  scopeKey: string
) {
  await tx.delete(runs).where(owner(runs, scope, scopeKey));
  const dueAt = after(new Date(), quietMs);
  await tx
    .update(scopes)
    .set({
      leaseToken: null,
      attempts: 0,
      dueAt,
      availableAt: dueAt,
      reason: "quiet",
    })
    .where(owner(scopes, scope, scopeKey));
}

export async function claimPersonalReview(namespace: string, now = new Date()) {
  return db.transaction(async (tx) => {
    const [slot] = await tx
      .select()
      .from(scopes)
      .where(
        and(
          eq(scopes.namespace, namespace),
          telegramReviewEnabled(
            namespace,
            scopes.userId,
            scopes.workspaceId,
            scopes.lastActivityAt
          ),
          lte(scopes.availableAt, now),
          gte(scopes.lastActivityAt, after(now, -30 * dayMs))
        )
      )
      .orderBy(
        asc(scopes.availableAt),
        asc(scopes.workspaceId),
        asc(scopes.userId),
        asc(scopes.scopeKey)
      )
      .limit(1)
      .for("update", { skipLocked: true });
    if (!slot) return null;
    const scope = { workspaceId: slot.workspaceId, userId: slot.userId };
    const leaseToken = randomUUID();
    await tx
      .update(scopes)
      .set({
        leaseToken,
        availableAt: after(now, leaseMs),
        attempts: sql`${scopes.attempts}+1`,
      })
      .where(
        and(
          owner(scopes, scope, slot.scopeKey),
          eq(scopes.namespace, namespace)
        )
      );
    return {
      namespace,
      scope,
      scopeKey: slot.scopeKey,
      leaseToken,
      reason: slot.reason,
      dueAt: slot.dueAt,
    };
  });
}

type Job = NonNullable<Awaited<ReturnType<typeof claimPersonalReview>>>;

function leased(job: Job, now: Date) {
  return and(
    owner(scopes, job.scope, job.scopeKey),
    eq(scopes.namespace, job.namespace),
    eq(scopes.leaseToken, job.leaseToken),
    gt(scopes.availableAt, now)
  );
}

function fingerprint(
  value: Awaited<ReturnType<typeof loadPersonalReviewContext>>
) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function preparePersonalReview(job: Job, now = new Date()) {
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const [slot] = await tx
      .select({ key: scopes.scopeKey })
      .from(scopes)
      .where(leased(job, now))
      .limit(1);
    const context = slot ? await loadPersonalReviewContext(tx, job, now) : null;
    return { context, fingerprint: fingerprint(context) };
  });
}

export async function finishPersonalReview(
  job: Job,
  prepared: Awaited<ReturnType<typeof preparePersonalReview>>,
  decision: PersonalReviewDecision | null,
  now = new Date()
) {
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const [slot] = await tx
      .select({ key: scopes.scopeKey })
      .from(scopes)
      .where(leased(job, now))
      .limit(1)
      .for("update");
    if (!slot) return false;
    const context = await loadPersonalReviewContext(tx, job, now);
    if (fingerprint(context) !== prepared.fingerprint) {
      const nextCheck = after(now, quietMs);
      await tx
        .update(scopes)
        .set({
          availableAt: nextCheck,
          dueAt: nextCheck,
          reason: "quiet",
          leaseToken: null,
          attempts: 0,
        })
        .where(leased(job, now));
      return false;
    }
    if (context && decision) {
      const validated = personalReviewDecisionSchema.parse(decision);
      const refs = reviewEvidenceRefs(context);
      if (
        validated.origin &&
        !refs.turns.some(
          (turn) =>
            turn.sessionId === validated.origin?.sessionId &&
            turn.turnId === validated.origin.turnId
        )
      )
        throw new Error("Review origin must refer to an owned input turn.");
      await tx.insert(runs).values({
        ...job.scope,
        scopeKey: job.scopeKey,
        namespace: job.namespace,
        reason: job.reason,
        dueAt: job.dueAt,
        reviewedAt: now,
        decision: validated,
        evidenceRefs: refs,
        ...(await admitPersonalReviewResearch(
          tx,
          job,
          context,
          validated,
          now
        )),
      });
    } else if (context || decision) {
      throw new Error("Review evidence and decision must match.");
    }
    const dueAt = after(now, dayMs);
    await tx
      .update(scopes)
      .set({
        availableAt: dueAt,
        dueAt,
        lastReviewedAt: now,
        reason: "periodic",
        leaseToken: null,
        attempts: 0,
      })
      .where(leased(job, now));
    return true;
  });
}

export async function failPersonalReview(job: Job, now = new Date()) {
  // Expired jobs can be reclaimed. A stale worker must never bump its
  // successor's lease. Persistent failures keep the recurring review alive.
  await db
    .update(scopes)
    .set({
      leaseToken: null,
      availableAt: sql`${now.toISOString()}::timestamptz + case when ${scopes.attempts} = 1 then interval '5 minutes' when ${scopes.attempts} = 2 then interval '30 minutes' else interval '1 day' end`,
    })
    .where(leased(job, now));
}
