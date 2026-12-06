import { enqueueTelegramFinding } from "./telegram-finding-deliveries";
import { reviewChannel } from "./webchat-pilot";
import { createHash } from "node:crypto";
import {
  and,
  arrayContains,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  ne,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  agentSessions,
  chats,
  chatTasks,
  db,
  filingMemoryScopes,
  marketWatchAlerts,
  marketWatches,
  personalNotes,
  webChatDeliveredTurns,
  webChatFindings,
  webChatChartPublications as chartPublications,
  webChatReviewPublications as reviews,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import { marketWatchDocumentKinds } from "@shared/market-data/watch";
import {
  chartFindingIdPrefix,
  publishedFindingIdSchema,
  reviewFindingIdPrefix,
  watchFindingIdPrefix,
} from "@shared/chat/finding-id";
import {
  firstNoteQuestion,
  type PublicFilingSource,
} from "@shared/personal-memory/schema";
import type { claimFilingReview } from "./filing-reviews";
import type { PersonalMemoryTransaction } from "./personal-memory-ordering";
import {
  retainedReviewPublications,
  hasRetainedPublicationBasis,
} from "./retained-review-publications";
import { readWebChatDeliveredContext } from "./webchat-delivered";

type FilingClaim = NonNullable<Awaited<ReturnType<typeof claimFilingReview>>>;
export interface FilingDeliveryContext {
  sessionId: string;
  origin: { sourceId: string; text: string };
  messages: {
    id: string;
    text: string;
    question?: string;
    related: boolean;
    deliveredAt: string;
    filing?: { issuer: string; receiptId: string; passages: string[] };
  }[];
  fingerprint: string;
}
export interface FilingAnnouncement {
  question: string;
  finding: string;
  remaining: string | null;
  comparedToId: string;
  comparedToQuote: string;
}
export interface FilingDelivery {
  context: FilingDeliveryContext;
  announcement: FilingAnnouncement | null;
}

function inSession(
  namespace: string,
  scope: AccessScope,
  sessionId: string,
  table:
    | typeof webChatFindings
    | typeof reviews
    | typeof chartPublications = webChatFindings
) {
  return and(
    eq(table.namespace, namespace),
    eq(table.workspaceId, scope.workspaceId),
    eq(table.userId, scope.userId),
    eq(table.sessionId, sessionId),
    eq(agentSessions.workspaceId, table.workspaceId),
    eq(agentSessions.createdByUserId, table.userId)
  );
}
const visible = {
  id: webChatFindings.id,
  text: webChatFindings.text,
  createdAt: webChatFindings.createdAt,
  sourceUrl: sql<string>`${webChatFindings.sources}->0->>'url'`.as(
    "source_url"
  ),
  sourceLabel: webChatFindings.sourceLabel,
  originText: webChatFindings.originText,
  originMessageId: webChatFindings.originMessageId,
};
function withPublishedAt<T extends { createdAt: Date }>({
  createdAt,
  ...record
}: T) {
  return { ...record, createdAt: createdAt.toISOString() };
}

const publicReviewFields = {
  id: sql<string>`${reviewFindingIdPrefix}::text || ${reviews.id}::text`.as(
    "id"
  ),
  text: reviews.text,
  createdAt: reviews.createdAt,
  sourceUrl: reviews.sourceUrl,
  sourceLabel: reviews.sourceLabel,
  originText: reviews.originText,
  originMessageId: reviews.originMessageId,
};

const publicChartFields = {
  id: sql<string>`${chartFindingIdPrefix}::text || ${chartPublications.id}::text`.as(
    "id"
  ),
  text: chartPublications.text,
  createdAt: chartPublications.createdAt,
  sourceUrl:
    sql<string>`'/charts/' || ${chartPublications.originalChartId}::text`.as(
      "source_url"
    ),
  sourceLabel: sql<string>`'이전에 본 차트'::text`.as("source_label"),
  originText: chartPublications.originText,
  originMessageId: chartPublications.originMessageId,
};

const publicWatchFields = {
  id: sql<string>`${watchFindingIdPrefix}::text || ${marketWatchAlerts.id}::text`.as(
    "id"
  ),
  text: marketWatchAlerts.text,
  createdAt: marketWatchAlerts.createdAt,
  sourceUrl: sql<string>`${marketWatchAlerts.evidence}->>'url'`.as(
    "source_url"
  ),
  sourceLabel: sql<string>`${marketWatchAlerts.evidence}->>'source'`.as(
    "source_label"
  ),
  originText: sql<string>`''`.as("origin_text"),
  originMessageId: marketWatches.anchorId,
};

function publishedWatches(
  namespace: string,
  scope: AccessScope,
  sessionId: string
) {
  return and(
    eq(marketWatches.namespace, namespace),
    eq(marketWatches.workspaceId, scope.workspaceId),
    eq(marketWatches.userId, scope.userId),
    eq(marketWatches.sessionId, sessionId),
    eq(marketWatchAlerts.delivery, "sent")
  );
}

function threadPublications(
  reader: Pick<PersonalMemoryTransaction, "select">,
  namespace: string,
  scope: AccessScope,
  sessionId: string
) {
  const noChart = sql<string | null>`null::uuid`.as("chart_id");
  const filings = reader
    .select({
      ...visible,
      id: sql<string>`${webChatFindings.id}::text`.as("id"),
      scopeKey: webChatFindings.scopeKey,
      chartId: noChart,
    })
    .from(webChatFindings)
    .innerJoin(
      agentSessions,
      eq(agentSessions.sessionId, webChatFindings.sessionId)
    )
    .where(inSession(namespace, scope, sessionId));
  const general = reader
    .select({
      ...publicReviewFields,
      scopeKey: reviews.scopeKey,
      chartId: noChart,
    })
    .from(reviews)
    .innerJoin(agentSessions, eq(agentSessions.sessionId, reviews.sessionId))
    .where(inSession(namespace, scope, sessionId, reviews));
  const charts = reader
    .select({
      ...publicChartFields,
      scopeKey: chartPublications.scopeKey,
      chartId: chartPublications.chartId,
    })
    .from(chartPublications)
    .innerJoin(
      agentSessions,
      eq(agentSessions.sessionId, chartPublications.sessionId)
    )
    .where(inSession(namespace, scope, sessionId, chartPublications));
  const watches = reader
    .select({
      ...publicWatchFields,
      sourceUrl:
        sql<string>`case when ${inArray(sql<string>`${marketWatches.rule}->>'kind'`, marketWatchDocumentKinds)} then ${marketWatchAlerts.evidence}->>'url' else '' end`.as(
          "source_url"
        ),
      scopeKey: sql<string>`''`.as("scope_key"),
      chartId: noChart,
    })
    .from(marketWatchAlerts)
    .innerJoin(marketWatches, eq(marketWatches.id, marketWatchAlerts.watchId))
    .where(
      and(
        publishedWatches(namespace, scope, sessionId),
        eq(marketWatches.channel, "web")
      )
    );
  return filings
    .unionAll(general)
    .unionAll(charts)
    .unionAll(watches)
    .as("thread_publications");
}

export async function listChatFindings(
  namespace: string,
  scope: AccessScope,
  sessionId: string
) {
  const feed = threadPublications(db, namespace, scope, sessionId);
  const rows = await db
    .select({
      id: feed.id,
      text: feed.text,
      createdAt: feed.createdAt,
      sourceUrl: feed.sourceUrl,
      sourceLabel: feed.sourceLabel,
      originText: feed.originText,
      originMessageId: feed.originMessageId,
      chartId: feed.chartId,
    })
    .from(feed)
    .orderBy(asc(feed.createdAt), asc(feed.id));
  return rows.map(({ chartId, ...row }) =>
    Object.assign(withPublishedAt(row), chartId ? { chartId } : {})
  );
}

export async function hasPublishedChartFinding(
  namespace: string,
  scope: AccessScope,
  sessionId: string,
  chartId: string
) {
  const [row] = await db
    .select({ id: chartPublications.id })
    .from(chartPublications)
    .innerJoin(
      agentSessions,
      eq(agentSessions.sessionId, chartPublications.sessionId)
    )
    .where(
      and(
        inSession(namespace, scope, sessionId, chartPublications),
        eq(chartPublications.chartId, chartId)
      )
    )
    .limit(1);
  return Boolean(row);
}

export async function getChatFinding(
  namespace: string,
  scope: AccessScope,
  sessionId: string,
  id: string,
  reader: Pick<PersonalMemoryTransaction, "select"> = db
) {
  const [r] = await reader
    .select({
      ...visible,
      noteId: webChatFindings.noteId,
      scopeKey: webChatFindings.scopeKey,
      noteRevision: personalNotes.revision,
      title: webChatFindings.title,
    })
    .from(webChatFindings)
    .innerJoin(
      agentSessions,
      eq(agentSessions.sessionId, webChatFindings.sessionId)
    )
    .innerJoin(
      personalNotes,
      and(
        eq(personalNotes.workspaceId, webChatFindings.workspaceId),
        eq(personalNotes.userId, webChatFindings.userId),
        eq(personalNotes.scopeKey, webChatFindings.scopeKey),
        eq(personalNotes.id, webChatFindings.noteId),
        isNotNull(personalNotes.content),
        sql`${personalNotes.content}->>'kind' is distinct from 'profile'`
      )
    )
    .where(
      and(inSession(namespace, scope, sessionId), eq(webChatFindings.id, id))
    )
    .limit(1);
  return r ? withPublishedAt(r) : null;
}

// Quoted replies may reopen an older published message. A general publication
// remains in the owning thread's history when the user erases its memory.
// Only the transmitted message and its public link remain usable in that case.
export async function getPublishedChatFinding(
  namespace: string,
  scope: AccessScope,
  sessionId: string,
  id: string,
  reader: Pick<PersonalMemoryTransaction, "select"> = db
) {
  if (!publishedFindingIdSchema.safeParse(id).success) return null;
  if (id.startsWith(watchFindingIdPrefix)) {
    const [row] = await reader
      .select({ ...publicWatchFields, observation: marketWatchAlerts.evidence })
      .from(marketWatchAlerts)
      .innerJoin(marketWatches, eq(marketWatches.id, marketWatchAlerts.watchId))
      .where(
        and(
          publishedWatches(namespace, scope, sessionId),
          eq(marketWatchAlerts.id, id.slice(watchFindingIdPrefix.length))
        )
      )
      .limit(1);
    return row ? { kind: "watch" as const, ...withPublishedAt(row) } : null;
  }
  if (id.startsWith(chartFindingIdPrefix)) {
    const [row] = await reader
      .select({
        ...publicChartFields,
        chartId: chartPublications.chartId,
        observation: chartPublications.observation,
      })
      .from(chartPublications)
      .innerJoin(
        agentSessions,
        eq(agentSessions.sessionId, chartPublications.sessionId)
      )
      .where(
        and(
          inSession(namespace, scope, sessionId, chartPublications),
          eq(chartPublications.id, id.slice(chartFindingIdPrefix.length))
        )
      )
      .limit(1);
    return row ? { kind: "chart" as const, ...withPublishedAt(row) } : null;
  }
  if (!id.startsWith(reviewFindingIdPrefix)) {
    const finding = await getChatFinding(
      namespace,
      scope,
      sessionId,
      id,
      reader
    );
    return finding ? { kind: "filing" as const, ...finding } : null;
  }
  const [r] = await reader
    .select({
      ...publicReviewFields,
      scopeKey: reviews.scopeKey,
      evidence: sql<
        typeof reviews.$inferSelect.evidence | null
      >`case when ${hasRetainedPublicationBasis(reader)} then ${reviews.evidence} end`,
    })
    .from(reviews)
    .innerJoin(agentSessions, eq(agentSessions.sessionId, reviews.sessionId))
    .where(
      and(
        inSession(namespace, scope, sessionId, reviews),
        eq(reviews.id, id.slice(reviewFindingIdPrefix.length))
      )
    )
    .limit(1);
  return r ? { kind: "review" as const, ...withPublishedAt(r) } : null;
}

// An unquoted reply can target the last visible finding only while neither a
// direct answer nor a delegated result has moved the conversation on.
export async function getLatestChatFinding(
  namespace: string,
  scope: AccessScope,
  sessionId: string
) {
  return db.transaction(
    async (tx) => {
      const feed = threadPublications(tx, namespace, scope, sessionId);
      const [latest] = await tx
        .select({
          id: feed.id,
          createdAt: feed.createdAt,
          scopeKey: feed.scopeKey,
        })
        .from(feed)
        .orderBy(desc(feed.createdAt), desc(feed.id))
        .limit(1);
      if (!latest) return null;
      const [turn, task] = await Promise.all([
        tx
          .select({ id: webChatDeliveredTurns.turnId })
          .from(webChatDeliveredTurns)
          .where(
            and(
              eq(webChatDeliveredTurns.namespace, namespace),
              eq(webChatDeliveredTurns.workspaceId, scope.workspaceId),
              eq(webChatDeliveredTurns.userId, scope.userId),
              latest.scopeKey
                ? eq(webChatDeliveredTurns.scopeKey, latest.scopeKey)
                : undefined,
              eq(webChatDeliveredTurns.sessionId, sessionId),
              gte(webChatDeliveredTurns.deliveredAt, latest.createdAt)
            )
          )
          .limit(1),
        tx
          .select({ id: chatTasks.id })
          .from(chatTasks)
          .where(
            and(
              eq(chatTasks.workspaceId, scope.workspaceId),
              eq(chatTasks.createdByUserId, scope.userId),
              eq(chatTasks.chatSessionId, sessionId),
              eq(chatTasks.status, "completed"),
              isNotNull(chatTasks.result),
              gte(chatTasks.finishedAt, latest.createdAt)
            )
          )
          .limit(1),
      ]);
      if (turn.length || task.length) return null;
      return getPublishedChatFinding(
        namespace,
        scope,
        sessionId,
        latest.id,
        tx
      );
    },
    { isolationLevel: "repeatable read", accessMode: "read only" }
  );
}

// Read once before model evaluation and again under the owner's commit lock.
// A newly delivered answer or a concurrent finding changes the fingerprint.
export async function readFilingDeliveryContext(
  job: FilingClaim,
  tx?: PersonalMemoryTransaction
): Promise<FilingDeliveryContext | null> {
  if (!tx)
    return db.transaction((reader) => readFilingDeliveryContext(job, reader), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
  const { scope, scopeKey, namespace } = job;
  const [n] = await tx
    .select({
      content: personalNotes.content,
      revision: personalNotes.revision,
      anchor: personalNotes.questionOrigin,
    })
    .from(personalNotes)
    .innerJoin(
      filingMemoryScopes,
      and(
        eq(filingMemoryScopes.namespace, namespace),
        eq(filingMemoryScopes.workspaceId, personalNotes.workspaceId),
        eq(filingMemoryScopes.userId, personalNotes.userId),
        eq(filingMemoryScopes.scopeKey, personalNotes.scopeKey)
      )
    )
    .where(
      and(
        eq(personalNotes.workspaceId, scope.workspaceId),
        eq(personalNotes.userId, scope.userId),
        eq(personalNotes.scopeKey, scopeKey),
        eq(personalNotes.id, job.note.id)
      )
    )
    .limit(1);
  if (
    !n?.content ||
    n.revision !== job.note.revision ||
    n.content.kind === "profile"
  )
    return null;
  const anchor = n.anchor ?? firstNoteQuestion(n.content.sources);
  if (!anchor || !anchor.sourceId.startsWith("message:")) return null;
  const { sessionId, sourceId } = anchor;
  const [thread] = await tx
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
        eq(agentSessions.workspaceId, scope.workspaceId),
        eq(agentSessions.createdByUserId, scope.userId),
        eq(agentSessions.sessionId, sessionId)
      )
    )
    .limit(1);
  if (!thread) return null;
  const source = n.content.sources.find(
    (s) =>
      s.kind === "user_message" &&
      s.sessionId === sessionId &&
      s.sourceId === sourceId
  );
  let question = source?.text;
  if (!question) {
    const [turn] = await tx
      .select({ question: webChatDeliveredTurns.question })
      .from(webChatDeliveredTurns)
      .where(
        and(
          eq(webChatDeliveredTurns.namespace, namespace),
          eq(webChatDeliveredTurns.workspaceId, scope.workspaceId),
          eq(webChatDeliveredTurns.userId, scope.userId),
          eq(webChatDeliveredTurns.scopeKey, scopeKey),
          eq(webChatDeliveredTurns.sessionId, sessionId),
          sql`cardinality(${webChatDeliveredTurns.originMessageIds}) = 1`,
          arrayContains(webChatDeliveredTurns.originMessageIds, [sourceId])
        )
      )
      .limit(1);
    question = turn?.question;
  }
  const answers = await readWebChatDeliveredContext(
    tx,
    scope,
    scopeKey,
    namespace,
    sessionId,
    sourceId,
    job.note.id
  );
  if (answers === null) return null;
  const readPrior = (filter: SQL | undefined) =>
    tx
      .select({
        id: webChatFindings.id,
        text: webChatFindings.text,
        receiptId: webChatFindings.receiptId,
        sources: webChatFindings.sources,
        noteId: webChatFindings.noteId,
        createdAt: webChatFindings.createdAt,
      })
      .from(webChatFindings)
      .innerJoin(
        personalNotes,
        and(
          eq(personalNotes.workspaceId, webChatFindings.workspaceId),
          eq(personalNotes.userId, webChatFindings.userId),
          eq(personalNotes.scopeKey, webChatFindings.scopeKey),
          eq(personalNotes.id, webChatFindings.noteId),
          isNotNull(personalNotes.content),
          sql`${personalNotes.content}->>'kind' is distinct from 'profile'`
        )
      )
      .where(
        and(
          eq(webChatFindings.namespace, namespace),
          eq(webChatFindings.workspaceId, scope.workspaceId),
          eq(webChatFindings.userId, scope.userId),
          eq(webChatFindings.scopeKey, scopeKey),
          filter
        )
      )
      .orderBy(desc(webChatFindings.createdAt), desc(webChatFindings.id))
      .limit(6);
  const general = retainedReviewPublications(tx, namespace, scope, scopeKey);
  const sameOrigin = and(
    eq(general.sessionId, sessionId),
    eq(general.originMessageId, sourceId.slice("message:".length) + ":user")
  );
  const otherOriginSameIssuer = sql`not (${sameOrigin}) and exists (
    select 1 from jsonb_array_elements(${general.evidence}->'steps') as step
    where step->'source'->>'issuer' = ${job.filing.issuer}
  )`;
  const readGeneral = (filter: SQL | undefined) =>
    tx
      .select({
        id: general.id,
        text: general.text,
        at: general.createdAt,
        related: sql<boolean>`${sameOrigin}`,
      })
      .from(general)
      .where(filter)
      .orderBy(desc(general.createdAt), desc(general.id))
      .limit(6);
  // Each category has its own capacity: even a burst of filings on other
  // questions cannot evict the user's latest actual finding on this one.
  const [sameNote, sameIssuer, generalRelated, generalAmbient] =
    await Promise.all([
      readPrior(eq(webChatFindings.noteId, job.note.id)),
      readPrior(
        and(
          ne(webChatFindings.noteId, job.note.id),
          sql`${webChatFindings.sources}->0->>'issuer' = ${job.filing.issuer}`
        )
      ),

      readGeneral(sameOrigin),
      readGeneral(otherOriginSameIssuer),
    ]);
  const prior = [...sameNote, ...sameIssuer];
  const messages: FilingDeliveryContext["messages"] = [
    ...answers,
    ...[...generalRelated, ...generalAmbient].map((row) => ({
      id: "finding:" + reviewFindingIdPrefix + row.id,
      text: row.text,
      deliveredAt: row.at.toISOString(),
      related: row.related,
    })),
    ...prior.flatMap((p) => {
      const issuer = p.sources[0]?.issuer;
      return issuer
        ? [
            {
              id: "finding:" + p.id,
              text: p.text,
              related: p.noteId === job.note.id,
              deliveredAt: p.createdAt.toISOString(),
              filing: {
                issuer,
                receiptId: p.receiptId,
                passages: p.sources.map((s) => s.text),
              },
            },
          ]
        : [];
    }),
  ].toSorted(
    (a, b) =>
      a.deliveredAt.localeCompare(b.deliveredAt) || a.id.localeCompare(b.id)
  );
  const origin = { sourceId, text: question ?? "" };
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([sessionId, origin, messages]))
    .digest("hex");
  return { sessionId, origin, messages, fingerprint };
}

export async function publishChatFinding(
  tx: PersonalMemoryTransaction,
  job: FilingClaim,
  context: FilingDeliveryContext,
  announcement: FilingAnnouncement,
  updatedBody: string,
  sources: PublicFilingSource[],
  now: Date
) {
  const { finding, remaining, question, comparedToId, comparedToQuote } =
    announcement;
  const [current] = updatedBody.split(
    /\n\n---\n\n### (?:이전 기록|Earlier notes)/u,
    1
  );
  if (
    !context.messages.length ||
    !context.origin.text.trim() ||
    !question.trim() ||
    question.length > 500 ||
    !job.note.sources.some(
      (s) => s.kind === "user_message" && s.text.includes(question)
    ) ||
    !finding.trim() ||
    finding.length > 800 ||
    !current?.includes(finding) ||
    (remaining && (remaining.length > 500 || !current.includes(remaining))) ||
    !comparedToQuote.trim() ||
    comparedToQuote.length > 500 ||
    context.messages.findLast((m) => m.related)?.id !== comparedToId ||
    !context.messages.some(
      (m) => m.id === comparedToId && m.text.includes(comparedToQuote)
    ) ||
    !sources[0]
  )
    return "held" as const;
  const text = [finding, remaining].filter(Boolean).join("\n\n");
  const [created] = await tx
    .insert(webChatFindings)
    .values({
      id: job.id,
      namespace: job.namespace,
      ...job.scope,
      scopeKey: job.scopeKey,
      sessionId: context.sessionId,
      noteId: job.note.id,
      noteRevision: job.note.revision + 1,
      receiptId: job.filing.receiptId,
      comparedToId,
      comparisonFingerprint: createHash("sha256")
        .update(comparedToQuote)
        .digest("hex"),
      originText: context.origin.text,
      materialKey: createHash("sha256")
        .update(
          JSON.stringify([
            job.filing.issuer.normalize("NFKC").trim(),
            job.filing.passages
              .map((p) => p.normalize("NFKC").trim().replaceAll(/\s+/gu, " "))
              .toSorted(),
          ])
        )
        .digest("hex"),
      originMessageId:
        context.origin.sourceId.slice("message:".length) + ":user",
      title: job.note.title,
      text,
      sourceLabel: [job.filing.issuer, job.filing.title].join(" · "),
      sources,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: webChatFindings.id });
  if (!created) return "duplicate" as const;
  await enqueueTelegramFinding(
    tx,
    job.namespace,
    job.scope,
    context.sessionId,
    job.id
  );
  await tx
    .update(chats)
    .set({
      updatedAt: sql`greatest(${chats.updatedAt},${now.toISOString()}::timestamptz)`,
    })
    .where(
      and(
        eq(chats.workspaceId, job.scope.workspaceId),
        eq(chats.sessionId, context.sessionId),
        eq(chats.channel, reviewChannel(job.scope))
      )
    );
  return "published" as const;
}
