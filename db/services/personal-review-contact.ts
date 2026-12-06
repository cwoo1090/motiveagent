import { telegramReviewEnabled } from "./webchat-pilot";
import { randomUUID } from "node:crypto";
import { and, asc, eq, exists, gt, gte, inArray, lte, sql } from "drizzle-orm";
import {
  db,
  personalReviewRuns as runs,
  personalReviewScopes as scopes,
  workspaceMemberships,
} from "@db";
import {
  reviewContactDecisionSchema,
  type ReviewContactDecision,
} from "@shared/personal-memory/review-contact";
import type { PersonalReviewContext } from "@shared/personal-memory/review";
import {
  hasReviewEvidence,
  reviewEvidencePassages,
} from "@shared/personal-memory/review-research";
import {
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import { readOpenReview } from "./personal-review-context";
import { publishReviewContact } from "./review-publications";

const minute = 60_000;
const superseded = {
  contactState: "superseded" as const,
  contactLeaseToken: null,
  contactAvailableAt: null,
};

function due(namespace: string, now: Date) {
  return and(
    eq(runs.namespace, namespace),
    telegramReviewEnabled(namespace, runs.userId, runs.workspaceId, runs.dueAt),
    inArray(runs.contactState, ["pending", "running"]),
    lte(runs.contactAvailableAt, now),
    exists(
      db
        .select({ scopeKey: scopes.scopeKey })
        .from(scopes)
        .where(
          and(
            eq(scopes.namespace, runs.namespace),
            eq(scopes.workspaceId, runs.workspaceId),
            eq(scopes.userId, runs.userId),
            eq(scopes.scopeKey, runs.scopeKey),
            gte(
              scopes.lastActivityAt,
              new Date(now.getTime() - 30 * 24 * 60 * minute)
            )
          )
        )
    )
  );
}

async function readInput(
  tx: PersonalMemoryTransaction,
  row: typeof runs.$inferSelect,
  now: Date
) {
  const researchResult = row.researchResult;
  if (
    !researchResult ||
    !row.researchFinishedAt ||
    row.decision.action !== "investigate" ||
    !row.decision.checkPlan
  )
    return { status: "superseded" as const };
  const input = await readOpenReview(tx, row, now);
  if (input.status !== "ready") return input;
  if (
    researchResult.baseline.sessionId !== input.turn.sessionId ||
    researchResult.baseline.turnId !== input.turn.turnId ||
    researchResult.baseline.answerExcerpt !==
      input.decision.checkPlan.answerExcerpt
  )
    return { status: "superseded" as const };
  return {
    ...input,
    researchResult,
    researchFinishedAt: row.researchFinishedAt,
    reviewedAt: row.reviewedAt,
  };
}

function defer(now: Date, attempts: number) {
  const delay = attempts < 2 ? 5 : attempts === 2 ? 30 : 24 * 60;
  return {
    contactState: "pending" as const,
    contactLeaseToken: null,
    contactAvailableAt: new Date(now.getTime() + delay * minute),
  };
}

export async function claimPersonalReviewContact(
  namespace: string,
  now = new Date()
) {
  return db.transaction(async (tx) => {
    // Use the same member-before-run lock order as a correction or erasure.
    const [scope] = await tx
      .select({ workspaceId: runs.workspaceId, userId: runs.userId })
      .from(runs)
      .innerJoin(
        workspaceMemberships,
        and(
          eq(workspaceMemberships.workspaceId, runs.workspaceId),
          eq(workspaceMemberships.userId, runs.userId)
        )
      )
      .where(due(namespace, now))
      .orderBy(asc(runs.contactAvailableAt), runs.id)
      .limit(1)
      .for("update", { of: workspaceMemberships, skipLocked: true });
    if (!scope) return null;
    const [row] = await tx
      .select()
      .from(runs)
      .where(
        and(
          due(namespace, now),
          eq(runs.workspaceId, scope.workspaceId),
          eq(runs.userId, scope.userId)
        )
      )
      .orderBy(asc(runs.contactAvailableAt), runs.id)
      .limit(1)
      .for("update");
    if (!row) return null;
    const input = await readInput(tx, row, now);
    if (input.status !== "ready") {
      const attempts = row.contactAttempts + 1;
      await tx
        .update(runs)
        .set(
          input.status === "defer"
            ? { ...defer(now, attempts), contactAttempts: attempts }
            : superseded
        )
        .where(eq(runs.id, row.id));
      return null;
    }
    const leaseToken = randomUUID();
    await tx
      .update(runs)
      .set({
        contactLeaseToken: leaseToken,
        contactState: "running",
        contactAttempts: row.contactAttempts + 1,
        contactAvailableAt: new Date(now.getTime() + 5 * minute),
      })
      .where(eq(runs.id, row.id));
    return {
      namespace,
      scope,
      scopeKey: row.scopeKey,
      runId: row.id,
      leaseToken,
      ...input,
    };
  });
}

type Job = NonNullable<Awaited<ReturnType<typeof claimPersonalReviewContact>>>;

function leased(job: Job, now: Date) {
  return and(
    eq(runs.namespace, job.namespace),
    eq(runs.workspaceId, job.scope.workspaceId),
    eq(runs.userId, job.scope.userId),
    eq(runs.scopeKey, job.scopeKey),
    eq(runs.id, job.runId),
    eq(runs.contactState, "running"),
    eq(runs.contactLeaseToken, job.leaseToken),
    gt(runs.contactAvailableAt, now)
  );
}

// Only retained conversation evidence is exposed to the contact model; other
// private worker completions or proposals are not newly delivered messages.
function contactBasis({
  turns,
  findings,
  notes,
  dreams,
}: PersonalReviewContext) {
  return JSON.stringify({ turns, findings, notes, dreams });
}

export async function finishPersonalReviewContact(
  job: Job,
  decision: ReviewContactDecision,
  now = new Date()
) {
  return db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const [row] = await tx
      .select()
      .from(runs)
      .where(leased(job, now))
      .limit(1)
      .for("update");
    if (!row) return false;
    const input = await readInput(tx, row, now);
    if (
      input.status !== "ready" ||
      contactBasis(input.context) !== contactBasis(job.context)
    ) {
      await tx
        .update(runs)
        .set(
          input.status === "superseded"
            ? superseded
            : input.status === "defer"
              ? defer(now, row.contactAttempts)
              : {
                  contactState: "pending",
                  contactAvailableAt: now,
                  contactLeaseToken: null,
                }
        )
        .where(leased(job, now));
      return false;
    }
    const verified = reviewContactDecisionSchema.parse(decision);
    if (verified.action === "send_now") {
      const { draft, timing, evidence } = verified;
      const step = input.researchResult.steps[evidence.stepIndex];
      const supporting = input.context.turns.find(
        (t) => t.sessionId === timing.sessionId && t.turnId === timing.turnId
      );
      if (
        draft.sessionId !== input.turn.sessionId ||
        draft.turnId !== input.turn.turnId ||
        !supporting?.question.includes(timing.userQuote) ||
        !step?.source ||
        !hasReviewEvidence(step) ||
        !reviewEvidencePassages(step).some((s) => s.includes(evidence.quote)) ||
        draft.sourceUrls.length !== 1 ||
        draft.sourceUrls[0] !== step.source.url
      )
        throw new Error(
          "A private contact draft requires a current owned origin, timing quote and verified source."
        );
      await publishReviewContact(
        tx,
        {
          ...job,
          dueAt: row.dueAt,
          turn: input.turn,
          researchResult: input.researchResult,
        },
        verified,
        now
      );
    }
    await tx
      .update(runs)
      .set({
        contactState: "decided",
        contactDecision: verified,
        contactDecidedAt: now,
        contactLeaseToken: null,
        contactAvailableAt: null,
      })
      .where(leased(job, now));
    return true;
  });
}

export async function failPersonalReviewContact(job: Job, now = new Date()) {
  await db
    .update(runs)
    .set({
      contactState: "pending",
      contactLeaseToken: null,
      contactAvailableAt: sql`${now.toISOString()}::timestamptz + case when ${runs.contactAttempts}=1 then interval '5 minutes' when ${runs.contactAttempts}=2 then interval '30 minutes' else interval '1 day' end`,
    })
    .where(leased(job, now));
}
