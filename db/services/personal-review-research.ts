import type { ReviewContactDecision } from "@shared/personal-memory/review-contact";
import { telegramReviewEnabled } from "./webchat-pilot";
import { createHash, randomUUID } from "node:crypto";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  lte,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  db,
  personalReviewRuns as runs,
  personalReviewScopes as scopes,
  workspaceMemberships,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import type {
  PersonalReviewContext,
  PersonalReviewDecision,
} from "@shared/personal-memory/review";
import {
  cashBridgeFocus,
  hasReviewEvidence,
  reviewResearchResultSchema,
  type ReviewResearchResult,
} from "@shared/personal-memory/review-research";
import {
  lockMemoryOwner,
  type PersonalMemoryTransaction,
} from "./personal-memory-ordering";
import { readOpenReview, reviewOriginBasis } from "./personal-review-context";

interface Owner {
  namespace: string;
  scope: AccessScope;
  scopeKey: string;
}
const concurrent = alias(runs, "other_research");

function owns(owner: Owner) {
  return and(
    eq(runs.namespace, owner.namespace),
    eq(runs.workspaceId, owner.scope.workspaceId),
    eq(runs.userId, owner.scope.userId),
    eq(runs.scopeKey, owner.scopeKey)
  );
}

function digest(serialized: string) {
  return createHash("sha256").update(serialized).digest("hex");
}
function normalizedIdentity(value: string | null) {
  return value?.normalize("NFKC").toLowerCase().trim() ?? null;
}

export async function admitPersonalReviewResearch(
  tx: PersonalMemoryTransaction,
  owner: Owner,
  context: PersonalReviewContext,
  decision: PersonalReviewDecision,
  now: Date
) {
  if (decision.action !== "investigate" || !decision.checkPlan) return {};
  const plan = decision.checkPlan;
  const origin = context.turns.find(
    (t) =>
      t.sessionId === decision.origin.sessionId &&
      t.turnId === decision.origin.turnId
  );
  if (
    !origin?.question.includes(plan.userExcerpt) ||
    !origin.answers.some((answer) => answer.includes(plan.answerExcerpt))
  ) {
    throw new Error(
      "A staged comparison needs the original question and delivered answer."
    );
  }
  const basis = reviewOriginBasis(origin);
  const firstKeyFor = (admittedBasis: string) =>
    digest(
      JSON.stringify([
        decision.origin.sessionId,
        decision.origin.turnId,
        admittedBasis,
        plan.kind,
        plan.cashMeasure ?? null,
        normalizedIdentity(plan.pricingScope ?? null),
        plan.followUp?.kind ?? null,
        normalizedIdentity(plan.issuer),
        normalizedIdentity(plan.period),
        plan.kind === "other" ? normalizedIdentity(plan.firstComparison) : null,
      ])
    );
  const bridge = plan.followUp?.kind;
  const focusedCashCheck =
    bridge === "cash_bridge_if_conversion_falls" ||
    bridge === "cash_bridge_if_profit_rises_while_cash_falls";
  const accounts =
    plan.followUp && focusedCashCheck
      ? cashBridgeFocus(plan.followUp.check)
      : [];
  // Prefix groups the same first comparison, trigger, origin and evidence.
  // Account order and synonyms in the human-readable proposal do not affect it.
  const key = firstKeyFor(basis) + ":" + accounts.join("+");
  const prior = await tx
    .select({
      key: runs.researchKey,
      state: runs.researchState,
      basis: runs.researchBasis,
      reachedBridge: sql<boolean>`coalesce(${runs.researchResult}->'steps'->1->>'tool' = 'cash_flow_bridge',false)`,
    })
    .from(runs)
    .where(
      and(
        owns(owner),
        isNotNull(runs.researchKey),
        sql`${runs.decision}->'origin' = ${JSON.stringify(decision.origin)}::jsonb`
      )
    );
  // The first comparison must actually have opened the bridge and left it
  // unresolved before a new account can justify another read of this filing.
  const duplicate = prior.some((row) => {
    // Older rows hashed the entire discovery window. Compare the method using
    // their original hash so an upgrade cannot admit the same check twice.
    if (
      !row.key ||
      !row.basis ||
      (row.basis.startsWith("origin:") && row.basis !== basis)
    )
      return false;
    const prefix = firstKeyFor(row.basis) + ":";
    return (
      row.key.startsWith(prefix) &&
      (row.key === prefix + accounts.join("+") ||
        !accounts.length ||
        row.state !== "held" ||
        !row.reachedBridge)
    );
  });
  return duplicate
    ? { researchState: "duplicate" as const }
    : {
        researchState: "pending" as const,
        researchKey: key,
        researchBasis: basis,
        researchAvailableAt: now,
      };
}

function due(namespace: string, now: Date) {
  return and(
    eq(runs.namespace, namespace),
    telegramReviewEnabled(namespace, runs.userId, runs.workspaceId, runs.dueAt),
    inArray(runs.researchState, ["pending", "running"]),
    lte(runs.researchAvailableAt, now),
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
              new Date(now.getTime() - 30 * 24 * 60 * 60_000)
            )
          )
        )
    ),
    notExists(
      db
        .select({ id: concurrent.id })
        .from(concurrent)
        .where(
          and(
            eq(concurrent.namespace, runs.namespace),
            eq(concurrent.workspaceId, runs.workspaceId),
            eq(concurrent.userId, runs.userId),
            eq(concurrent.researchState, "running"),
            gt(concurrent.researchAvailableAt, now)
          )
        )
    )
  );
}

const invalidated = {
  researchState: "superseded" as const,
  researchKey: null,
  researchLeaseToken: null,
  researchAvailableAt: null,
};

// Always lock the member before the run, including on claim. The same order
// is used by delivery, corrections and erasure. The second due lookup under
// this lock also serializes two workers targeting different runs of one member.
export async function claimPersonalReviewResearch(
  namespace: string,
  now = new Date()
) {
  return db.transaction(async (tx) => {
    const [owner] = await tx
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
      .orderBy(asc(runs.researchAvailableAt), asc(runs.candidateIndex), runs.id)
      .limit(1)
      .for("update", { of: workspaceMemberships, skipLocked: true });
    if (!owner) return null;
    const [row] = await tx
      .select()
      .from(runs)
      .where(
        and(
          due(namespace, now),
          eq(runs.workspaceId, owner.workspaceId),
          eq(runs.userId, owner.userId)
        )
      )
      .orderBy(asc(runs.researchAvailableAt), asc(runs.candidateIndex), runs.id)
      .limit(1)
      .for("update");
    if (!row) return null;
    const scope = { namespace, scope: owner, scopeKey: row.scopeKey };
    const input = await readOpenReview(tx, row, now);
    if (input.status !== "ready") {
      await tx
        .update(runs)
        .set(
          input.status === "defer"
            ? {
                researchState: "pending",
                researchLeaseToken: null,
                researchAvailableAt: new Date(now.getTime() + 60_000),
              }
            : invalidated
        )
        .where(eq(runs.id, row.id));
      return null;
    }
    const leaseToken = randomUUID();
    await tx
      .update(runs)
      .set({
        researchState: "running",
        researchLeaseToken: leaseToken,
        researchAttempts: sql`${runs.researchAttempts}+1`,
        researchAvailableAt: new Date(now.getTime() + 5 * 60_000),
      })
      .where(eq(runs.id, row.id));
    return {
      ...scope,
      context: input.context,
      turn: input.turn,
      decision: input.decision,
      runId: row.id,
      leaseToken,
      reviewedAt: row.reviewedAt,
    };
  });
}

type Job = NonNullable<Awaited<ReturnType<typeof claimPersonalReviewResearch>>>;

export async function isPersonalReviewWorkerLeaseActive(
  namespace: string,
  scope: AccessScope,
  runId: string,
  leaseToken: string,
  now = new Date()
) {
  const [active] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.namespace, namespace),
        eq(runs.workspaceId, scope.workspaceId),
        eq(runs.userId, scope.userId),
        eq(runs.researchState, "running"),
        eq(runs.researchLeaseToken, leaseToken),
        gt(runs.researchAvailableAt, now),
        telegramReviewEnabled(
          namespace,
          runs.userId,
          runs.workspaceId,
          runs.dueAt
        )
      )
    )
    .limit(1);
  return Boolean(active);
}

function leased(job: Job, now: Date) {
  return and(
    owns(job),
    eq(runs.id, job.runId),
    eq(runs.researchState, "running"),
    eq(runs.researchLeaseToken, job.leaseToken),
    gt(runs.researchAvailableAt, now)
  );
}

export async function finishPersonalReviewResearch(
  job: Job,
  result: ReviewResearchResult | (ReviewContactDecision & { action: "close" }),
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
    const input = await readOpenReview(tx, row, now);
    if (input.status !== "ready") {
      await tx
        .update(runs)
        .set(
          input.status === "defer"
            ? {
                researchState: "pending",
                researchLeaseToken: null,
                researchAvailableAt: new Date(now.getTime() + 60_000),
              }
            : invalidated
        )
        .where(leased(job, now));
      return false;
    }
    if ("action" in result) {
      if (
        JSON.stringify(input.context.turns) !==
          JSON.stringify(job.context.turns) ||
        JSON.stringify(input.context.findings) !==
          JSON.stringify(job.context.findings)
      ) {
        await tx
          .update(runs)
          .set({
            researchState: "pending",
            researchLeaseToken: null,
            researchAvailableAt: now,
          })
          .where(leased(job, now));
        return false;
      }
      await tx
        .update(runs)
        .set({
          ...invalidated,
          researchKey: row.researchKey,
          contactState: "decided",
          contactDecision: result,
          contactDecidedAt: now,
        })
        .where(leased(job, now));
      return true;
    }
    const verified = reviewResearchResultSchema.parse(result);
    const { baseline } = verified;
    if (
      baseline.sessionId !== input.turn.sessionId ||
      baseline.turnId !== input.turn.turnId ||
      baseline.answerExcerpt !== input.decision.checkPlan.answerExcerpt ||
      !input.turn.answers.some((answer) =>
        answer.includes(baseline.answerExcerpt)
      )
    )
      throw new Error(
        "The private research result requires its actual delivered answer."
      );
    await tx
      .update(runs)
      .set({
        researchState: verified.status,
        researchResult: verified,
        researchFinishedAt: now,
        ...(verified.steps.some(hasReviewEvidence) && {
          contactState: "pending" as const,
          contactAvailableAt: now,
        }),
        researchLeaseToken: null,
        researchAvailableAt: null,
      })
      .where(leased(job, now));
    return true;
  });
}

export async function failPersonalReviewResearch(job: Job, now = new Date()) {
  // Transport failures retry the same frozen check with a capped cooldown;
  // an evidence-based hold is a completed decision with a recorded limitation.
  await db
    .update(runs)
    .set({
      researchState: "pending",
      researchLeaseToken: null,
      researchAvailableAt: sql`${now.toISOString()}::timestamptz + case when ${runs.researchAttempts} = 1 then interval '5 minutes' when ${runs.researchAttempts} = 2 then interval '30 minutes' else interval '1 day' end`,
    })
    .where(leased(job, now));
}
