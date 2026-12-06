import { reviewedDelivery } from "./delivered-turn-retention";
import { createHash } from "node:crypto";
import { reviewChannel, telegramReviewEnabled } from "./webchat-pilot";
import {
  and,
  asc,
  not,
  desc,
  eq,
  gt,
  gte,
  exists,
  inArray,
  isNotNull,
  or,
  notExists,
  lte,
  sql,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  agentSessions,
  chats,
  chartCloseWatches,
  webChatChartPublications as chartPublications,
  chatTasks as tasks,
  personalDreamInsights as dreams,
  personalNotes as notes,
  personalReviewRuns as runs,
  webChatDeliveredTurns as delivered,
  webChatFindings as findings,
} from "@db";
import {
  chartFindingIdPrefix,
  reviewFindingIdPrefix,
} from "@shared/chat/finding-id";
import { retainedReviewPublications } from "./retained-review-publications";
import type { AccessScope } from "@shared/identity/access-scope";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import type { PersonalReviewContext } from "@shared/personal-memory/review";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";

interface Owner {
  namespace: string;
  scope: AccessScope;
  scopeKey: string;
}

function member(
  table:
    | typeof delivered
    | typeof findings
    | typeof notes
    | typeof dreams
    | typeof runs,
  { scope, scopeKey }: Owner
) {
  return and(
    eq(table.workspaceId, scope.workspaceId),
    eq(table.userId, scope.userId),
    eq(table.scopeKey, scopeKey)
  );
}

type ReviewEvidence = Pick<
  PersonalReviewContext,
  "turns" | "notes" | "dreams" | "findings"
>;

export function reviewEvidenceRefs(context: ReviewEvidence) {
  return {
    turns: context.turns.map(({ sessionId, turnId, originMessageIds }) => ({
      sessionId,
      turnId,
      sourceIds: originMessageIds,
    })),
    notes: context.notes.map(({ id, revision }) => ({ id, revision })),
    dreams: context.dreams.map(({ id, revision }) => ({ id, revision })),
    deliveries: context.findings.map(({ id }) => id),
  };
}

function retainsReviewEvidence(
  context: ReviewEvidence,
  evidence: typeof runs.$inferSelect.evidenceRefs
) {
  return (
    evidence.turns.every((p) =>
      context.turns.some(
        (t) =>
          t.turnId === p.turnId &&
          t.sessionId === p.sessionId &&
          p.sourceIds.every((id) => t.originMessageIds.includes(id))
      )
    ) &&
    evidence.notes.every((n) =>
      context.notes.some(
        (current) => current.id === n.id && current.revision === n.revision
      )
    ) &&
    evidence.dreams.every((d) =>
      context.dreams.some(
        (current) => current.id === d.id && current.revision === d.revision
      )
    ) &&
    evidence.deliveries.every((id) => context.findings.some((m) => m.id === id))
  );
}

type Receipt = Pick<
  typeof delivered.$inferSelect,
  | "sessionId"
  | "turnId"
  | "originMessageIds"
  | "relatedNoteIds"
  | "question"
  | "answers"
  | "deliveredAt"
>;

type ReviewReceiptId = Pick<Receipt, "sessionId" | "turnId">;

function ownedReviewSession(tx: PersonalMemoryTransaction, scope: AccessScope) {
  return exists(
    tx
      .select({ id: agentSessions.sessionId })
      .from(agentSessions)
      .innerJoin(
        chats,
        and(
          eq(chats.sessionId, agentSessions.sessionId),
          eq(chats.workspaceId, scope.workspaceId),
          eq(chats.channel, reviewChannel(scope))
        )
      )
      .where(
        and(
          eq(agentSessions.sessionId, delivered.sessionId),
          eq(agentSessions.workspaceId, scope.workspaceId),
          eq(agentSessions.createdByUserId, scope.userId)
        )
      )
  );
}

function reviewReceiptIds(receipts: readonly ReviewReceiptId[]) {
  if (!receipts.length) return sql`false`;
  return or(
    ...Object.entries(Object.groupBy(receipts, (row) => row.sessionId)).map(
      ([sessionId, rows]) =>
        and(
          eq(delivered.sessionId, sessionId),
          inArray(
            delivered.turnId,
            (rows ?? []).map((row) => row.turnId)
          )
        )
    )
  );
}

// Both periodic selection and an admitted investigation use the same closure
// boundary. A legacy close without a named question cannot cancel a sibling.
function closingReview(
  tx: PersonalMemoryTransaction,
  job: Owner,
  origin: SQL,
  question: SQL,
  reviewedAt: Date | SQL
) {
  const closing = alias(runs, "closing_review");
  const sibling = alias(runs, "sibling_review");
  const otherQuestion = tx
    .select({ id: sibling.id })
    .from(sibling)
    .where(
      and(
        eq(sibling.namespace, job.namespace),
        eq(sibling.workspaceId, job.scope.workspaceId),
        eq(sibling.userId, job.scope.userId),
        eq(sibling.scopeKey, job.scopeKey),
        lte(sibling.reviewedAt, closing.reviewedAt),
        sql`${sibling.decision}->>'action' = 'investigate' and ${sibling.decision}->'origin' = ${origin} and ${sibling.decision}->>'question' <> ${question}`
      )
    );
  const named = sql`${closing.decision}->>'question' = ${question}`;
  return tx
    .select({ id: closing.id })
    .from(closing)
    .where(
      and(
        eq(closing.namespace, job.namespace),
        eq(closing.workspaceId, job.scope.workspaceId),
        eq(closing.userId, job.scope.userId),
        eq(closing.scopeKey, job.scopeKey),
        gte(closing.reviewedAt, reviewedAt),
        sql`${closing.decision}->'origin' = ${origin}`,
        or(
          and(
            sql`${closing.decision}->>'action' = 'close'`,
            or(
              named,
              and(
                sql`${closing.decision}->>'question' is null`,
                notExists(otherQuestion)
              )
            )
          ),
          and(sql`${closing.contactDecision}->>'action' = 'close'`, named)
        )
      )
    );
}

export async function discoveryReceipts(
  tx: PersonalMemoryTransaction,
  job: Owner,
  limit: number,
  periodic = false
) {
  // With no new input, the daily check can revisit a retained question which
  // actually has a prior proposal or wait. A generic wait creates no new origin.
  const unresolved = tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        member(runs, job),
        eq(runs.namespace, job.namespace),
        sql`${runs.decision}->>'action' in ('investigate','wait')
      and ${runs.decision}->'origin'->>'sessionId' = ${delivered.sessionId}
      and ${runs.decision}->'origin'->>'turnId' = ${delivered.turnId}
      and coalesce(${runs.researchState}, '') not in ('superseded','duplicate')
      and coalesce(${runs.contactDecision}->>'action','') <> 'close'`,
        notExists(
          closingReview(
            tx,
            job,
            sql`${runs.decision}->'origin'`,
            sql`${runs.decision}->>'question'`,
            sql`${runs.reviewedAt}`
          )
        )
      )
    );
  return tx
    .select({ sessionId: delivered.sessionId, turnId: delivered.turnId })
    .from(delivered)
    .where(
      and(
        member(delivered, job),
        eq(delivered.namespace, job.namespace),
        ownedReviewSession(tx, job.scope),
        periodic ? exists(unresolved) : not(reviewedDelivery(tx)),
        telegramReviewEnabled(
          job.namespace,
          delivered.userId,
          delivered.workspaceId,
          delivered.deliveredAt
        )
      )
    )
    .orderBy(
      periodic ? desc(delivered.deliveredAt) : asc(delivered.deliveredAt),
      delivered.sessionId,
      delivered.turnId
    )
    .limit(limit);
}

export async function loadPersonalReviewContext(
  tx: PersonalMemoryTransaction,
  job: Owner,
  now: Date,
  window?: Date | { batch: readonly ReviewReceiptId[] }
): Promise<PersonalReviewContext | null> {
  const since = window instanceof Date ? window : undefined;
  const batch = window && !(window instanceof Date) ? window.batch : undefined;
  const ineligible = batch
    ? { turns: [], findings: [], notes: [], dreams: [], previous: [] }
    : null;
  const { scope, namespace } = job;
  const owned = and(member(delivered, job), eq(delivered.namespace, namespace));
  const [pending] = await tx
    .select({ id: delivered.turnId })
    .from(delivered)
    .where(
      and(
        owned,
        sql`${delivered.turnId} like 'pending:%'`,
        gt(delivered.deliveredAt, new Date(now.getTime() - 15 * 60_000))
      )
    )
    .limit(1);
  if (pending) return null;

  // A later opaque exchange may have withdrawn any earlier question. Apply the
  // barrier across the whole owner even when discovery is paging older receipts.
  const [opaque] = batch
    ? await tx
        .select({ deliveredAt: delivered.deliveredAt })
        .from(delivered)
        .where(
          and(
            owned,
            ownedReviewSession(tx, scope),
            or(
              eq(delivered.question, ""),
              sql`cardinality(${delivered.originMessageIds})=0`,
              sql`jsonb_array_length(${delivered.answers})=0 and ${delivered.turnId} not like 'task:%'`
            )
          )
        )
        .orderBy(desc(delivered.deliveredAt))
        .limit(1)
    : [];
  const history = tx
    .select({
      sessionId: delivered.sessionId,
      turnId: delivered.turnId,
      originMessageIds: delivered.originMessageIds,
      relatedNoteIds: delivered.relatedNoteIds,
      question: delivered.question,
      answers: delivered.answers,
      deliveredAt: delivered.deliveredAt,
    })
    .from(delivered)
    .where(
      and(
        owned,
        telegramReviewEnabled(
          namespace,
          delivered.userId,
          delivered.workspaceId,
          delivered.deliveredAt
        ),
        ownedReviewSession(tx, scope),
        since && gte(delivered.deliveredAt, since),
        batch && reviewReceiptIds(batch),
        opaque && gt(delivered.deliveredAt, opaque.deliveredAt)
      )
    )
    .orderBy(
      desc(delivered.deliveredAt),
      delivered.sessionId,
      delivered.turnId
    );
  const latest = await (window ? history : history.limit(8));
  // An opaque answer may contain a correction or a withdrawal. Only later,
  // independently attributable exchanges can start a new review.
  const barrier = latest.find(
    (r) =>
      !mayRetainWebChatText(r.question) ||
      !r.originMessageIds.length ||
      !r.originMessageIds.every((id) => /^message:.+/u.test(id)) ||
      (!r.answers.length && !r.turnId.startsWith("task:")) ||
      !r.answers.every(mayRetainWebChatText)
  );
  let usable = latest.filter(
    (r) => !barrier || r.deliveredAt > barrier.deliveredAt
  );
  if (!usable.length) return ineligible;

  const sessions = [...new Set(usable.map((r) => r.sessionId))];
  const taskOwner = and(
    eq(tasks.workspaceId, scope.workspaceId),
    eq(tasks.createdByUserId, scope.userId),
    inArray(tasks.chatSessionId, sessions)
  );
  const [running] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(taskOwner, eq(tasks.status, "running")))
    .limit(1);
  if (running) return null;

  // Only consult a task's answer if its original message is still retained in
  // this exact namespace. A forgotten conversation can leave a visible task
  // on the UI, but that does not authorize bringing it back into memory.
  const taskSource = sql<string>`coalesce(${tasks.groupOriginMessageId}, ${tasks.originMessageId})`;
  const related = (receipts: Receipt[]) =>
    or(
      ...Object.entries(Object.groupBy(receipts, (r) => r.sessionId)).map(
        ([sessionId, group]) =>
          and(
            eq(tasks.chatSessionId, sessionId),
            inArray(
              taskSource,
              (group ?? []).flatMap((r) =>
                r.originMessageIds.map((id) => id.slice(8) + ":user")
              )
            )
          )
      )
    );
  const taskReceipt = alias(delivered, "retained_task_origin");
  // Other pages may own the receipt for a later task in the same thread.
  const outsideReview = batch
    ? notExists(
        tx
          .select({ id: taskReceipt.turnId })
          .from(taskReceipt)
          .where(
            and(
              eq(taskReceipt.namespace, namespace),
              eq(taskReceipt.workspaceId, scope.workspaceId),
              eq(taskReceipt.userId, scope.userId),
              eq(taskReceipt.scopeKey, job.scopeKey),
              eq(taskReceipt.sessionId, tasks.chatSessionId),
              sql`${taskReceipt.question} <> '' and right(${taskSource}, 5) = ':user' and ('message:' || left(${taskSource}, -5)) = any(${taskReceipt.originMessageIds})`,
              opaque && gt(taskReceipt.deliveredAt, opaque.deliveredAt)
            )
          )
      )
    : sql`not (${related(usable)})`;
  const [unretained] = await tx
    .select({ at: tasks.finishedAt })
    .from(tasks)
    .where(
      and(
        taskOwner,
        eq(tasks.status, "completed"),
        isNotNull(tasks.finishedAt),
        outsideReview
      )
    )
    .orderBy(desc(tasks.finishedAt), tasks.id)
    .limit(1);
  if (unretained?.at) {
    const at = unretained.at;
    usable = usable.filter((r) => r.deliveredAt > at);
    if (!usable.length) return ineligible;
  }
  const completedQuery = tx
    .select({
      id: tasks.id,
      revision: tasks.revision,
      sessionId: tasks.chatSessionId,
      result: tasks.result,
      followUp: tasks.followUp,
      at: tasks.finishedAt,
    })
    .from(tasks)
    .where(
      and(
        taskOwner,
        related(usable),
        eq(tasks.status, "completed"),
        isNotNull(tasks.finishedAt)
      )
    )
    .orderBy(desc(tasks.finishedAt), tasks.id);
  const completed = await (since || batch
    ? completedQuery
    : completedQuery.limit(9));
  if (
    (!window && completed.length > 8) ||
    completed.some(
      (t) =>
        !t.result ||
        !t.at ||
        t.result.length > 24_000 ||
        !mayRetainWebChatText(t.result) ||
        (t.followUp && !mayRetainWebChatText(t.followUp))
    )
  )
    return ineligible;

  const taskReplies: PersonalReviewContext["findings"] = completed.flatMap(
    (t) =>
      t.at && t.result
        ? [
            {
              id: `task:${t.id}:${String(t.revision)}`,
              sessionId: t.sessionId,
              deliveredAt: t.at.toISOString(),
              text: [t.result, t.followUp].filter(Boolean).join("\n\n"),
            },
          ]
        : []
  );
  // The privacy barrier above is evaluated newest first. Present a discovery
  // batch in delivery order; the history query already breaks timestamp ties.
  if (batch)
    usable.sort((a, b) => a.deliveredAt.getTime() - b.deliveredAt.getTime());
  const turns: PersonalReviewContext["turns"] = [];
  for (const { relatedNoteIds: _, deliveredAt, ...r } of usable) {
    const answer = r.turnId.startsWith("task:")
      ? taskReplies.find(
          (t) => t.id === r.turnId && t.sessionId === r.sessionId
        )
      : undefined;
    if (!r.answers.length && !answer) return ineligible;
    // A finished worker may have both a direct-turn and a task receipt for the
    // same user message. Keep the authentic conversational origin if available.
    if (
      !since &&
      answer &&
      usable.some(
        (other) =>
          other.answers.length &&
          other.sessionId === r.sessionId &&
          other.originMessageIds.some((id) => r.originMessageIds.includes(id))
      )
    )
      continue;
    turns.push({
      ...r,
      answers: answer ? [answer.text] : r.answers,
      deliveredAt: deliveredAt.toISOString(),
    });
  }
  if (!turns.length) return ineligible;
  const filingPublications = tx
    .select({
      id: findings.id,
      sessionId: findings.sessionId,
      text: findings.text,
      at: findings.createdAt,
    })
    .from(findings)
    .innerJoin(
      notes,
      and(
        member(notes, job),
        eq(notes.id, findings.noteId),
        isNotNull(notes.content)
      )
    )
    .where(
      and(
        member(findings, job),
        eq(findings.namespace, namespace),
        since
          ? gte(findings.createdAt, since)
          : or(
              ...usable.map((r) =>
                and(
                  eq(findings.sessionId, r.sessionId),
                  or(
                    inArray(
                      findings.originMessageId,
                      r.originMessageIds.map((id) => id.slice(8) + ":user")
                    ),
                    r.relatedNoteIds.length
                      ? inArray(findings.noteId, r.relatedNoteIds)
                      : undefined,
                    gt(findings.createdAt, r.deliveredAt)
                  )
                )
              )
            )
      )
    )
    .orderBy(desc(findings.createdAt), findings.id);
  const reviews = retainedReviewPublications(
    tx,
    namespace,
    scope,
    job.scopeKey
  );
  const reviewPublications = tx
    .select({
      id: sql<string>`${reviewFindingIdPrefix}::text || ${reviews.id}::text`,
      sessionId: reviews.sessionId,
      text: reviews.text,
      at: reviews.createdAt,
    })
    .from(reviews)
    .where(
      since
        ? gte(reviews.createdAt, since)
        : or(
            ...usable.map((r) =>
              and(
                eq(reviews.sessionId, r.sessionId),
                or(
                  inArray(
                    reviews.originMessageId,
                    r.originMessageIds.map((id) => id.slice(8) + ":user")
                  ),
                  gt(reviews.createdAt, r.deliveredAt)
                )
              )
            )
          )
    )
    .orderBy(desc(reviews.createdAt), reviews.id);
  // A delivered chart is already part of the investor's knowledge. Its
  // private source lasts only as long as the retained exchange and enrollment.
  const chartReplies = tx
    .select({
      id: sql<string>`${chartFindingIdPrefix}::text || ${chartPublications.id}::text`,
      sessionId: chartPublications.sessionId,
      text: chartPublications.text,
      at: chartPublications.createdAt,
    })
    .from(chartPublications)
    .innerJoin(
      chartCloseWatches,
      eq(chartCloseWatches.id, chartPublications.id)
    )
    .where(
      and(
        eq(chartPublications.namespace, namespace),
        eq(chartPublications.workspaceId, scope.workspaceId),
        eq(chartPublications.userId, scope.userId),
        eq(chartPublications.scopeKey, job.scopeKey),
        since
          ? gte(chartPublications.createdAt, since)
          : or(
              ...usable.map((r) =>
                and(
                  eq(chartPublications.sessionId, r.sessionId),
                  or(
                    eq(chartPublications.originTurnId, r.turnId),
                    gt(chartPublications.createdAt, r.deliveredAt)
                  )
                )
              )
            )
      )
    )
    .orderBy(desc(chartPublications.createdAt), chartPublications.id);
  const [filingRows, reviewRows, chartRows] = await Promise.all([
    window ? filingPublications : filingPublications.limit(9),
    window ? reviewPublications : reviewPublications.limit(9),
    window ? chartReplies : chartReplies.limit(9),
  ]);
  const published = [...filingRows, ...reviewRows, ...chartRows];
  if (
    (!window && published.length > 8) ||
    published.some((r) => !mayRetainWebChatText(r.text))
  )
    return ineligible;
  const publications = [
    ...taskReplies,
    ...published.map((r) => ({
      id: "finding:" + r.id,
      sessionId: r.sessionId,
      text: r.text,
      deliveredAt: r.at.toISOString(),
    })),
  ].toSorted(
    (a, b) =>
      b.deliveredAt.localeCompare(a.deliveredAt) || a.id.localeCompare(b.id)
  );

  if (since)
    return {
      turns,
      findings: publications,
      notes: [],
      dreams: [],
      previous: [],
    };
  const contextNotes = await reviewNotes(tx, job, usable);
  const noteVersions = new Map(contextNotes.map((n) => [n.id, n.revision]));
  const insights = contextNotes.length
    ? await tx
        .select({
          id: dreams.id,
          revision: dreams.revision,
          content: dreams.content,
        })
        .from(dreams)
        .where(
          and(
            member(dreams, job),
            eq(dreams.dismissed, false),
            sql`${dreams.content}->>'openQuestion' is not null and ${dreams.premiseIds} <@ array[${sql.join(
              contextNotes.map((n) => sql`${n.id}::uuid`),
              sql`,`
            )}]::uuid[]`
          )
        )
        .orderBy(desc(dreams.updatedAt), dreams.id)
        .limit(4)
    : [];
  const contextDreams = insights
    .flatMap((d) =>
      d.content?.openQuestion &&
      mayRetainWebChatText(d.content.openQuestion) &&
      d.content.citations.every(
        (c) => noteVersions.get(c.noteId) === c.noteRevision
      )
        ? [
            {
              id: d.id,
              revision: d.revision,
              openQuestion: d.content.openQuestion,
            },
          ]
        : []
    )
    .slice(0, 2);

  const recent = (action?: "investigate" | "close", finished = false) =>
    tx
      .select({
        id: runs.id,
        at: runs.reviewedAt,
        decision: runs.decision,
        evidence: runs.evidenceRefs,
        result: finished
          ? runs.researchResult
          : sql<typeof runs.$inferSelect.researchResult>`null`,
      })
      .from(runs)
      .where(
        and(
          member(runs, job),
          eq(runs.namespace, namespace),
          sql`(${runs.researchState} is null or ${runs.researchState} not in ('superseded', 'duplicate'))`,
          finished ? isNotNull(runs.researchResult) : undefined,
          action
            ? and(
                sql`${runs.decision}->>'action' = ${action}`,
                or(
                  ...turns.map(
                    (t) =>
                      sql`${runs.decision}->'origin'->>'sessionId' = ${t.sessionId} and ${runs.decision}->'origin'->>'turnId' = ${t.turnId}`
                  )
                )
              )
            : undefined
        )
      )
      .orderBy(desc(runs.reviewedAt), runs.id)
      .limit(8);
  const [last, proposed, closed, researched] = await Promise.all([
    recent(),
    recent("investigate"),
    recent("close"),
    recent("investigate", true),
  ]);
  const evidenceContext = {
    turns,
    notes: contextNotes,
    dreams: contextDreams,
    findings: publications,
  };
  const stillCurrent = ({ evidence }: (typeof last)[number]) =>
    retainsReviewEvidence(evidenceContext, evidence);
  // Daily waits must not evict the still-open proposed method or reopen a
  // recently closed question solely because time passed.
  const retained = new Map<string, (typeof last)[number]>();
  for (const p of [
    proposed.find(stillCurrent),
    closed.find(stillCurrent),
    ...last.filter(stillCurrent),
  ]) {
    if (p && retained.size < 4) retained.set(p.id, p);
  }
  const previous = [...retained.values()]
    .toSorted(
      (a, b) => b.at.getTime() - a.at.getTime() || a.id.localeCompare(b.id)
    )
    .map((p) => p.decision);
  const research = researched
    .filter(stillCurrent)
    .flatMap(({ decision, result }) =>
      decision.action === "investigate" && result
        ? [
            {
              origin: decision.origin,
              question: decision.question,
              method: decision.method,
              checkPlan: decision.checkPlan,
              result,
            },
          ]
        : []
    )
    .slice(0, 4);
  return {
    turns,
    notes: contextNotes,
    dreams: contextDreams,
    findings: publications,
    previous,
    research,
  };
}

export function reviewOriginBasis(
  turn: PersonalReviewContext["turns"][number]
) {
  return (
    "origin:" +
    createHash("sha256")
      .update(
        JSON.stringify([
          turn.sessionId,
          turn.turnId,
          turn.deliveredAt,
          turn.originMessageIds,
          turn.question,
          turn.answers,
        ])
      )
      .digest("hex")
  );
}

// An admitted question is anchored in its retained delivery. Rebuild subsequent
// conversation independently of the discovery window (including across threads).
export async function readOpenReview(
  tx: PersonalMemoryTransaction,
  row: typeof runs.$inferSelect,
  now: Date
) {
  if (row.decision.action !== "investigate" || !row.decision.checkPlan)
    return { status: "superseded" as const };
  const decision = { ...row.decision, checkPlan: row.decision.checkPlan };
  const { origin, checkPlan } = decision;
  const job = {
    namespace: row.namespace,
    scopeKey: row.scopeKey,
    scope: { workspaceId: row.workspaceId, userId: row.userId },
  };
  const [receipt] = await tx
    .select({ at: delivered.deliveredAt, sources: delivered.originMessageIds })
    .from(delivered)
    .where(
      and(
        member(delivered, job),
        eq(delivered.namespace, row.namespace),
        eq(delivered.sessionId, origin.sessionId),
        eq(delivered.turnId, origin.turnId)
      )
    )
    .limit(1);
  const ref = row.evidenceRefs.turns.find(
    (t) => t.sessionId === origin.sessionId && t.turnId === origin.turnId
  );
  if (
    !receipt ||
    !ref ||
    !ref.sourceIds.every((id) => receipt.sources.includes(id))
  )
    return { status: "superseded" as const };

  const [closed] = await closingReview(
    tx,
    job,
    sql`${JSON.stringify(origin)}::jsonb`,
    sql`${decision.question}::text`,
    row.reviewedAt
  ).limit(1);
  if (closed) return { status: "superseded" as const };

  // A saved note or interpretation can be corrected without its delivery moving.
  const [noteRows, dreamRows] = await Promise.all([
    row.evidenceRefs.notes.length
      ? tx
          .select({ id: notes.id, revision: notes.revision })
          .from(notes)
          .where(
            and(
              member(notes, job),
              isNotNull(notes.content),
              inArray(
                notes.id,
                row.evidenceRefs.notes.map((n) => n.id)
              )
            )
          )
      : [],
    row.evidenceRefs.dreams.length
      ? tx
          .select({ id: dreams.id, revision: dreams.revision })
          .from(dreams)
          .where(
            and(
              member(dreams, job),
              eq(dreams.dismissed, false),
              isNotNull(dreams.content),
              inArray(
                dreams.id,
                row.evidenceRefs.dreams.map((d) => d.id)
              )
            )
          )
      : [],
  ]);
  if (
    !row.evidenceRefs.notes.every((n) =>
      noteRows.some((r) => r.id === n.id && r.revision === n.revision)
    ) ||
    !row.evidenceRefs.dreams.every((d) =>
      dreamRows.some((r) => r.id === d.id && r.revision === d.revision)
    )
  )
    return { status: "superseded" as const };
  const context = await loadPersonalReviewContext(tx, job, now, receipt.at);
  if (!context) return { status: "defer" as const };
  const turn = context.turns.find(
    (t) => t.turnId === origin.turnId && t.sessionId === origin.sessionId
  );
  if (
    !turn ||
    (row.researchBasis?.startsWith("origin:") &&
      row.researchBasis !== reviewOriginBasis(turn)) ||
    !turn.question.includes(checkPlan.userExcerpt) ||
    !turn.answers.some((a) => a.includes(checkPlan.answerExcerpt))
  )
    return { status: "superseded" as const };
  return { status: "ready" as const, context, turn, decision };
}

async function reviewNotes(
  tx: PersonalMemoryTransaction,
  job: Owner,
  receipts: Receipt[]
) {
  const selected = receipts.flatMap((r) => r.relatedNoteIds);
  const sourceMatches = receipts.map((r) =>
    and(
      sql`src->>'sessionId' = ${r.sessionId}`,
      inArray(sql<string>`src->>'sourceId'`, r.originMessageIds)
    )
  );
  const owned = and(member(notes, job), isNotNull(notes.content));
  const profile = sql`${notes.content}->>'kind' = 'profile'`;
  const read = (isProfile: boolean) =>
    tx
      .select({
        id: notes.id,
        revision: notes.revision,
        content: notes.content,
      })
      .from(notes)
      .where(
        and(
          owned,
          isProfile
            ? profile
            : and(
                sql`${notes.content}->>'kind' is distinct from 'profile'`,
                or(
                  selected.length ? inArray(notes.id, selected) : undefined,
                  sql`exists (select 1 from jsonb_array_elements(${notes.content}->'sources') src where src->>'kind'='user_message' and ${or(...sourceMatches)})`
                )
              )
        )
      )
      .orderBy(desc(notes.updatedAt), notes.id)
      .limit(isProfile ? 2 : 4);
  const [research, profiles] = await Promise.all([read(false), read(true)]);
  return [...research, ...profiles].flatMap((n) => {
    if (!n.content) return [];
    // The profile's authority comes from the investor's actual short statement.
    const kind = n.content.kind ?? "research";
    const body =
      kind === "profile" ? n.content.sources[0]?.text : n.content.body;
    return body &&
      mayRetainWebChatText(body) &&
      mayRetainWebChatText(n.content.title)
      ? [{ id: n.id, revision: n.revision, kind, title: n.content.title, body }]
      : [];
  });
}
