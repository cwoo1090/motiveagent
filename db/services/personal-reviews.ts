import { reviewChannel, telegramReviewEnabled } from "./webchat-pilot";
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, gt, gte, lte, sql } from "drizzle-orm";
import {
  agentSessions,
  chats,
  db,
  personalReviewRuns as runs,
  personalReviewScopes as scopes,
  personalReviewedTurns,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  personalReviewDecisionSchema,
  personalReviewPrompt,
  personalReviewPromptLimit,
  type PersonalReviewContext,
  type PersonalReviewDecision,
} from "@shared/personal-memory/review";
import {
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import {
  loadPersonalReviewContext,
  reviewEvidenceRefs,
  discoveryReceipts,
} from "./personal-review-context";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import { pruneReviewedDeliveries } from "./delivered-turn-retention";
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
  const latest = sql`greatest(${scopes.lastActivityAt}, ${activityAt.toISOString()}::timestamptz)`;
  const dueAt = sql`greatest(${latest}, ${scopes.lastReviewedAt}) + interval '30 minutes'`;
  await tx
    .update(scopes)
    .set({
      lastActivityAt: latest,
      dueAt,
      availableAt: dueAt,
      reason: "quiet",
      leaseToken: null,
      attempts: 0,
    })
    .where(
      and(owner(scopes, scope, scopeKey), eq(scopes.namespace, namespace))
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

function fitsReview(context: PersonalReviewContext, now: Date) {
  const prompt = personalReviewPrompt(context, now);
  return (
    prompt.length <= personalReviewPromptLimit && mayRetainWebChatText(prompt)
  );
}

async function discoveryBatch(
  tx: PersonalMemoryTransaction,
  job: Job,
  now: Date,
  maxReceipts = Infinity
) {
  // This is database read-ahead. A full probe grows until all unread exchanges
  // have been included or their assembled reviewer prompt exceeds the budget.
  let size = Math.min(32, maxReceipts);
  let unread = await discoveryReceipts(tx, job, size + 1);
  if (!unread.length) {
    const prior =
      job.reason === "periodic"
        ? await discoveryReceipts(tx, job, 8, true)
        : [];
    const context = prior.length
      ? await loadPersonalReviewContext(tx, job, now, { batch: prior })
      : null;
    return {
      receipts: unread,
      context: context?.turns.length ? context : null,
      deferred: Boolean(prior.length && !context),
      overBudget: false,
    };
  }

  let fitting:
    | { receipts: typeof unread; context: PersonalReviewContext }
    | undefined;
  let tooLarge: number | undefined;
  for (;;) {
    const receipts = unread.slice(0, size);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Only the complete context tells us whether to grow or shrink this prefix.
    const context = await loadPersonalReviewContext(tx, job, now, {
      batch: receipts,
    });
    if (!context)
      return { receipts, context: null, deferred: true, overBudget: false };
    if (context.turns.length && fitsReview(context, now)) {
      fitting = { receipts, context };
      if (tooLarge === undefined) {
        if (receipts.length === unread.length || size === maxReceipts)
          return { ...fitting, deferred: false, overBudget: false };
        size = Math.min(size * 2, maxReceipts);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Fetch more keys only after the previous prefix fit.
        unread = await discoveryReceipts(tx, job, size + 1);
        continue;
      }
    } else if (receipts.length === 1) {
      // Discard whole supplementary records before excluding an indivisible turn.
      for (const group of [
        context.research ?? [],
        context.previous,
        context.dreams,
        context.notes,
        context.findings,
      ]) {
        while (context.turns.length && group.length) {
          group.pop();
          if (fitsReview(context, now))
            return { receipts, context, deferred: false, overBudget: false };
        }
      }
      return {
        receipts,
        context: null,
        deferred: false,
        overBudget:
          context.turns.length > 0 &&
          personalReviewPrompt(context, now).length > personalReviewPromptLimit,
      };
    } else {
      tooLarge = receipts.length;
    }

    const lower = fitting?.receipts.length ?? 0;
    // At this point a larger prefix has failed. Probe between the two sizes
    // without invoking the model or acknowledging any of the trial inputs.
    if (fitting && tooLarge - lower <= 1)
      return { ...fitting, deferred: false, overBudget: false };
    size = Math.max(1, Math.floor((lower + tooLarge) / 2));
  }
}

function fingerprint(value: Awaited<ReturnType<typeof discoveryBatch>>) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function preparePersonalReview(
  job: Job,
  now = new Date(),
  maxReceipts?: number
) {
  if (
    maxReceipts !== undefined &&
    (!Number.isSafeInteger(maxReceipts) || maxReceipts < 1)
  )
    throw new Error("Invalid review receipt limit.");
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const [slot] = await tx
      .select({ key: scopes.scopeKey })
      .from(scopes)
      .where(leased(job, now))
      .limit(1);
    const page = slot
      ? await discoveryBatch(tx, job, now, maxReceipts)
      : { receipts: [], context: null, deferred: true, overBudget: false };
    return {
      context: page.context,
      fingerprint: fingerprint(page),
      maxReceipts,
      receiptCount: page.receipts.length,
    };
  });
}

export async function finishPersonalReview(
  job: Job,
  prepared: Awaited<ReturnType<typeof preparePersonalReview>>,
  decisions: readonly PersonalReviewDecision[] | null,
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
    const page = await discoveryBatch(tx, job, now, prepared.maxReceipts);
    const { context } = page;
    if (page.deferred || fingerprint(page) !== prepared.fingerprint) {
      const nextCheck = after(now, quietMs);
      await tx
        .update(scopes)
        .set({
          availableAt: nextCheck,
          dueAt: nextCheck,
          reason: page.receipts.length ? "quiet" : job.reason,
          leaseToken: null,
          attempts: 0,
        })
        .where(leased(job, now));
      return false;
    }
    if (context && decisions?.length) {
      const refs = reviewEvidenceRefs(context);
      // Each admission can see the earlier candidates inserted in this transaction.
      for (const [candidateIndex, decision] of decisions.entries()) {
        const validated = personalReviewDecisionSchema.parse(decision);
        if (
          validated.origin &&
          !refs.turns.some(
            (turn) =>
              turn.sessionId === validated.origin?.sessionId &&
              turn.turnId === validated.origin.turnId
          )
        )
          throw new Error("Review origin must refer to an owned input turn.");
        const memory =
          validated.action === "investigate"
            ? validated.supportingMemory
            : undefined;
        const evidence =
          validated.action === "investigate"
            ? {
                turns: refs.turns.filter(
                  (t) =>
                    t.sessionId === validated.origin.sessionId &&
                    t.turnId === validated.origin.turnId
                ),
                notes: refs.notes.filter((n) => memory?.notes.includes(n.id)),
                dreams: refs.dreams.filter((d) =>
                  memory?.dreams.includes(d.id)
                ),
                deliveries: [],
              }
            : refs;
        if (
          memory &&
          (evidence.notes.length !== memory.notes.length ||
            evidence.dreams.length !== memory.dreams.length)
        )
          throw new Error(
            "Research memory must belong to the reviewed context."
          );
        if (validated.action === "investigate")
          delete validated.supportingMemory;
        // oxlint-disable-next-line eslint/no-await-in-loop -- Candidate deduplication reads earlier writes in this transaction.
        await tx.insert(runs).values({
          ...job.scope,
          scopeKey: job.scopeKey,
          namespace: job.namespace,
          reason: job.reason,
          candidateIndex,
          dueAt: job.dueAt,
          reviewedAt: now,
          decision: validated,
          evidenceRefs: evidence,
          // oxlint-disable-next-line eslint/no-await-in-loop -- Evaluate in the selected priority order.
          ...(await admitPersonalReviewResearch(
            tx,
            job,
            context,
            validated,
            now
          )),
        });
      }
    } else if (context || decisions) {
      throw new Error("Review evidence and decision must match.");
    }
    if (page.receipts.length) {
      await tx
        .insert(personalReviewedTurns)
        .values(
          page.receipts.map(({ sessionId, turnId }) => ({
            ...job.scope,
            namespace: job.namespace,
            scopeKey: job.scopeKey,
            sessionId,
            turnId,
            outcome: page.overBudget
              ? ("over_budget" as const)
              : context?.turns.some(
                    (t) => t.sessionId === sessionId && t.turnId === turnId
                  ) ||
                  context?.findings.some(
                    (f) => f.sessionId === sessionId && f.id === turnId
                  )
                ? ("reviewed" as const)
                : ("ineligible" as const),
            reviewedAt: now,
          }))
        )
        .onConflictDoNothing();
    }
    for (const sessionId of new Set(page.receipts.map((r) => r.sessionId))) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Retention runs in the same owner-locked transaction as the acknowledgements.
      await pruneReviewedDeliveries(
        tx,
        job.namespace,
        job.scope,
        job.scopeKey,
        sessionId
      );
    }
    const remaining = await discoveryReceipts(tx, job, 1);
    // dueAt is the unique identity of a check; even back-to-back batches need distinct instants.
    const dueAt = remaining.length
      ? new Date(Math.max(now.getTime(), job.dueAt.getTime() + 1))
      : after(now, dayMs);
    await tx
      .update(scopes)
      .set({
        availableAt: dueAt,
        dueAt,
        lastReviewedAt: now,
        reason: remaining.length ? "quiet" : "periodic",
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
