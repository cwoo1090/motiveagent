import { telegramReviewEnabled, readWebChatPilot } from "./webchat-pilot";
import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  eq,
  gt,
  gte,
  isNotNull,
  lt,
  lte,
  notExists,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { z } from "zod";
import {
  agentSessions,
  dartFilings,
  db,
  filingMemoryScopes,
  filingReviews,
  personalNotes,
} from "@db";
import type { AccessScope } from "@shared/identity/access-scope";
import { exactMarketLabels } from "@shared/market-instruments/catalog";
import { saveFilingUpdateSchema } from "@shared/personal-memory/schema";
import { lockMemoryOwner } from "./personal-memory-ordering";
import { writePersonalNoteInTransaction } from "./personal-notes";
import {
  publishChatFinding,
  readFilingDeliveryContext,
  type FilingDelivery,
} from "./chat-findings";

const maxAttempts = 3;
const leaseMs = 3 * 60_000;

// Only the authenticated WebChat capture calls this. The scope key remains
// tied to exactly one deployment, even if preview and production share a DB.
export async function registerFilingMemoryScope(
  namespace: string,
  scope: AccessScope,
  scopeKey: string,
  sessionId: string,
  now = new Date()
) {
  await db.transaction(async (tx) => {
    const [session] = await tx
      .select({ id: agentSessions.sessionId })
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.sessionId, sessionId),
          eq(agentSessions.workspaceId, scope.workspaceId),
          eq(agentSessions.createdByUserId, scope.userId)
        )
      )
      .limit(1);
    if (!session) return;
    await tx
      .insert(filingMemoryScopes)
      .values({ namespace, ...scope, scopeKey, enrolledAt: now })
      .onConflictDoNothing();
  });
}

function partiesPattern(issuer: string, counterparties: readonly string[]) {
  const names = new Set<string>();
  for (const party of [issuer, ...counterparties]) {
    const name = party
      .normalize("NFKC")
      .replace(/\(주\)|주식회사/gu, " ")
      .trim();
    if (name.length < 2 || name.length > 160) continue;
    // DART legally spells some group names in Korean (e.g. 에스케이하이닉스).
    // Expand a transliteration only if the entire name resolves to one catalog issuer.
    const prefix = name
      .replace(/^에스케이/u, "SK")
      .replace(/^엘지/u, "LG")
      .replace(/^케이티/u, "KT")
      .replace(/^에이치디/u, "HD");
    const labels =
      exactMarketLabels(name) ??
      (prefix !== name ? exactMarketLabels(prefix) : null);
    for (const label of [name, ...(labels ?? [])]) {
      const words = label.match(/[\p{L}\p{N}]+/gu) ?? [];
      const compact = words.join("");
      // A single-letter Latin alias or generic role is not an issuer anchor.
      if (
        compact.length < 2 ||
        /^(?:고객사|거래처|계약상대방|상대방|비공개|미공개|해외|국내|공급사|고객|계약자|주식회사|미기재|미정|유보|NA|해당사항없음|공시유보)$/iu.test(
          compact
        )
      )
        continue;
      names.add(words.join("[[:space:][:punct:]]*"));
    }
  }
  if (!names.size) return null;
  return `(^|[^가-힣a-z0-9])(${[...names].join("|")})(으로부터|에서|에게|으로|에는|부터|까지|보다|이랑|와|과|가|은|는|을|를|의|에|로|도|향|발|측|만){0,2}([^가-힣a-z0-9]|$)`;
}

// Follow the last writer only when it is the committed DART update of this
// exact revision. Any manual change or ordinary memory write starts a new basis.
const previous = alias(filingReviews, "previous_filing_update");
function lastFilingWrite(namespace: string) {
  return and(
    eq(previous.namespace, namespace),
    eq(previous.state, "applied"),
    eq(previous.workspaceId, personalNotes.workspaceId),
    eq(previous.userId, personalNotes.userId),
    eq(previous.scopeKey, personalNotes.scopeKey),
    eq(previous.noteId, personalNotes.id),
    sql`${personalNotes.lastOperationId} = 'filing:' || ${previous.id}::text`,
    sql`${personalNotes.revision} = ${previous.noteRevision} + 1`
  );
}
const basisRevision = sql<number>`coalesce(${previous.basisRevision}, ${personalNotes.revision})`;
const basisUpdatedAt =
  sql`coalesce(${previous.basisUpdatedAt}, ${personalNotes.updatedAt})`.mapWith(
    personalNotes.updatedAt
  );
function chronological(publishedAt: Date, receiptId: string) {
  return sql`(${previous.id} is null or (${previous.publishedAt},${previous.receiptId}) <= (${publishedAt.toISOString()}::timestamptz,${receiptId}))`;
}

// One page per transaction. PostgreSQL computes entity matches within the
// private rows; the feed process only receives candidate identities.
export async function matchPendingFilingNotes(
  namespace: string,
  pageSize = 128,
  now = new Date()
) {
  const size = Number.isSafeInteger(pageSize)
    ? Math.min(256, Math.max(1, pageSize))
    : 128;
  return db.transaction(async (tx) => {
    const [event] = await tx
      .select()
      .from(dartFilings)
      .where(
        and(
          eq(dartFilings.namespace, namespace),
          eq(dartFilings.state, "matching")
        )
      )
      .orderBy(asc(dartFilings.publishedAt), asc(dartFilings.receiptId))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!event?.document || !event.digest) return false;
    const pattern = partiesPattern(
      event.document.issuer,
      event.document.counterparties
    );
    const cursor = event.noteCursor;
    const n = personalNotes;
    const rows = pattern
      ? await tx
          .select({
            workspaceId: n.workspaceId,
            userId: n.userId,
            scopeKey: n.scopeKey,
            id: n.id,
            revision: n.revision,
            basisRevision,
            basisUpdatedAt,
            matches: sql<boolean>`concat_ws(' ', ${n.content}->>'title', ${n.content}->>'body',
        jsonb_path_query_array(${n.content}, '$.sources[*].text')::text) ~* ${pattern}`,
          })
          .from(n)
          .innerJoin(
            filingMemoryScopes,
            and(
              eq(filingMemoryScopes.namespace, namespace),
              eq(filingMemoryScopes.workspaceId, n.workspaceId),
              eq(filingMemoryScopes.userId, n.userId),
              eq(filingMemoryScopes.scopeKey, n.scopeKey),
              telegramReviewEnabled(
                namespace,
                n.userId,
                n.workspaceId,
                event.publishedAt
              ),
              lte(filingMemoryScopes.enrolledAt, event.publishedAt)
            )
          )
          .leftJoin(previous, lastFilingWrite(namespace))
          .where(
            and(
              isNotNull(n.content),
              sql`${n.content}->>'kind' IS DISTINCT FROM 'profile'`,
              sql`jsonb_path_exists(${n.content}, '$.sources[*] ? (@.kind == "user_message")')`,
              sql`${basisUpdatedAt} <= ${event.publishedAt.toISOString()}::timestamptz`,
              chronological(event.publishedAt, event.receiptId),
              cursor
                ? sql`(${n.workspaceId},${n.userId},${n.scopeKey},${n.id}) > (${cursor.workspaceId},${cursor.userId},${cursor.scopeKey},${cursor.id}::uuid)`
                : undefined
            )
          )
          .orderBy(
            asc(n.workspaceId),
            asc(n.userId),
            asc(n.scopeKey),
            asc(n.id)
          )
          .limit(size)
      : [];
    const matches = rows.filter((row) => row.matches);
    if (matches.length > 0) {
      const digest = event.digest;
      await tx
        .insert(filingReviews)
        .values(
          matches.map((note) => ({
            namespace,
            receiptId: event.receiptId,
            digest,
            workspaceId: note.workspaceId,
            userId: note.userId,
            scopeKey: note.scopeKey,
            noteId: note.id,
            noteRevision: note.revision,
            basisRevision: note.basisRevision,
            basisUpdatedAt: note.basisUpdatedAt,
            publishedAt: event.publishedAt,
            availableAt: now,
          }))
        )
        .onConflictDoNothing();
    }
    const last = rows.at(-1);
    await tx
      .update(dartFilings)
      .set(
        last && rows.length === size
          ? {
              noteCursor: {
                workspaceId: last.workspaceId,
                userId: last.userId,
                scopeKey: last.scopeKey,
                id: last.id,
              },
            }
          : { state: "matched", noteCursor: null }
      )
      .where(
        and(
          eq(dartFilings.namespace, namespace),
          eq(dartFilings.receiptId, event.receiptId)
        )
      );
    return true;
  });
}

export async function claimFilingReview(namespace: string, now = new Date()) {
  return db.transaction(async (tx) => {
    await tx
      .update(filingReviews)
      .set({ state: "failed", leaseToken: null })
      .where(
        and(
          eq(filingReviews.namespace, namespace),
          eq(filingReviews.state, "pending"),
          gte(filingReviews.attempts, maxAttempts),
          lte(filingReviews.availableAt, now)
        )
      );
    // Bound cleanup per invocation so stale rows cannot monopolize a run.
    /* oxlint-disable eslint/no-await-in-loop -- Each candidate is locked and validated before taking another. */
    const earlier = alias(filingReviews, "earlier_filing_review");
    for (let attempt = 0; attempt < 8; attempt++) {
      const [job] = await tx
        .select()
        .from(filingReviews)
        .where(
          and(
            eq(filingReviews.namespace, namespace),
            eq(filingReviews.state, "pending"),
            telegramReviewEnabled(
              namespace,
              filingReviews.userId,
              filingReviews.workspaceId,
              filingReviews.publishedAt
            ),
            lte(filingReviews.availableAt, now),
            lt(filingReviews.attempts, maxAttempts),
            notExists(
              tx
                .select({ id: earlier.id })
                .from(earlier)
                .where(
                  and(
                    eq(earlier.namespace, filingReviews.namespace),
                    eq(earlier.workspaceId, filingReviews.workspaceId),
                    eq(earlier.userId, filingReviews.userId),
                    eq(earlier.scopeKey, filingReviews.scopeKey),
                    eq(earlier.noteId, filingReviews.noteId),
                    eq(earlier.state, "pending"),
                    sql`${earlier.id} <> ${filingReviews.id}`,
                    sql`((${earlier.leaseToken} is not null and ${earlier.availableAt} > ${now.toISOString()}::timestamptz)
                or (${earlier.publishedAt},${earlier.receiptId}) < (${filingReviews.publishedAt},${filingReviews.receiptId}))`
                  )
                )
            )
          )
        )
        .orderBy(asc(filingReviews.availableAt), asc(filingReviews.id))
        .limit(1)
        .for("update", { skipLocked: true });
      if (!job) return null;
      const [item] = await tx
        .select({
          source: dartFilings.document,
          observedAt: dartFilings.observedAt,
          note: personalNotes.content,
          revision: personalNotes.revision,
        })
        .from(dartFilings)
        .innerJoin(
          personalNotes,
          and(
            eq(personalNotes.workspaceId, job.workspaceId),
            eq(personalNotes.userId, job.userId),
            eq(personalNotes.scopeKey, job.scopeKey),
            eq(personalNotes.id, job.noteId),
            isNotNull(personalNotes.content),
            sql`${personalNotes.content}->>'kind' IS DISTINCT FROM 'profile'`
          )
        )
        .leftJoin(previous, lastFilingWrite(namespace))
        .where(
          and(
            sql`${basisRevision} = ${job.basisRevision}`,
            chronological(job.publishedAt, job.receiptId),
            eq(dartFilings.namespace, namespace),
            eq(dartFilings.receiptId, job.receiptId),
            eq(dartFilings.digest, job.digest)
          )
        );
      if (!item?.source || !item.observedAt || !item.note) {
        await tx
          .update(filingReviews)
          .set({ state: "stale", leaseToken: null })
          .where(eq(filingReviews.id, job.id));
        continue;
      }
      const leaseToken = randomUUID();
      await tx
        .update(filingReviews)
        .set({
          leaseToken,
          attempts: job.attempts + 1,
          noteRevision: item.revision,
          availableAt: new Date(now.getTime() + leaseMs),
        })
        .where(eq(filingReviews.id, job.id));
      return {
        namespace,
        id: job.id,
        leaseToken,
        scope: { workspaceId: job.workspaceId, userId: job.userId },
        scopeKey: job.scopeKey,
        note: {
          ...item.note,
          kind: "research" as const,
          id: job.noteId,
          revision: item.revision,
        },
        filing: item.source,
        observedAt: item.observedAt.toISOString(),
      };
    }
    /* oxlint-enable eslint/no-await-in-loop */
    return null;
  });
}

type ReviewClaim = NonNullable<Awaited<ReturnType<typeof claimFilingReview>>>;
function claimed(job: ReviewClaim, now: Date) {
  return and(
    eq(filingReviews.namespace, job.namespace),
    eq(filingReviews.id, job.id),
    eq(filingReviews.workspaceId, job.scope.workspaceId),
    eq(filingReviews.userId, job.scope.userId),
    eq(filingReviews.scopeKey, job.scopeKey),
    eq(filingReviews.noteId, job.note.id),
    eq(filingReviews.receiptId, job.filing.receiptId),
    eq(filingReviews.noteRevision, job.note.revision),
    eq(filingReviews.leaseToken, job.leaseToken),
    eq(filingReviews.state, "pending"),
    gt(filingReviews.availableAt, now)
  );
}

export async function finishFilingReview(
  job: ReviewClaim,
  change: z.input<typeof saveFilingUpdateSchema> | null,
  now = new Date(),
  delivery?: FilingDelivery
) {
  await db.transaction(async (tx) => {
    await lockMemoryOwner(tx, job.scope);
    const [row] = await tx
      .select()
      .from(filingReviews)
      .where(claimed(job, now))
      .for("update")
      .limit(1);
    if (!row) return;
    let state: "applied" | "skipped" | "stale" = "skipped";
    let contactOutcome: "published" | "held" | "duplicate" | null = null;
    if (
      change &&
      (!job.scope.userId.startsWith("telegram:") ||
        (await readWebChatPilot(job.namespace, job.scope, tx)).enabled)
    ) {
      const [doc] = await tx
        .select({
          filing: dartFilings.document,
          observedAt: dartFilings.observedAt,
        })
        .from(dartFilings)
        .where(
          and(
            eq(dartFilings.namespace, row.namespace),
            eq(dartFilings.receiptId, row.receiptId),
            eq(dartFilings.digest, row.digest)
          )
        );
      const { id, expectedRevision, ...content } =
        saveFilingUpdateSchema.parse(change);
      const filing = doc?.filing;
      if (
        !filing ||
        !doc.observedAt ||
        id !== row.noteId ||
        expectedRevision !== row.noteRevision ||
        !content.sources.length ||
        content.sources.some((s) => {
          const index = Number(s.section) - 1;
          return (
            s.receiptId !== filing.receiptId ||
            s.url !== filing.url ||
            s.documentUrl !== filing.documentUrl ||
            s.issuer !== filing.issuer ||
            s.publishedAt !== filing.publishedAt ||
            s.observedAt !== doc.observedAt?.toISOString() ||
            !Number.isSafeInteger(index) ||
            index < 0 ||
            s.section !== String(index + 1) ||
            !s.text.trim() ||
            !filing.passages[index]?.includes(s.text)
          );
        })
      )
        throw new Error("Filing update lacks verified source evidence.");
      const baseline = delivery?.announcement
        ? await readFilingDeliveryContext(job, tx)
        : null;
      const publish =
        baseline &&
        delivery?.announcement &&
        baseline.fingerprint === delivery.context.fingerprint
          ? { context: baseline, announcement: delivery.announcement }
          : null;
      if (
        delivery?.announcement &&
        baseline &&
        !publish &&
        row.attempts < maxAttempts
      ) {
        // The user's conversation advanced during the model call. Re-evaluate
        // the new baseline before issuing this claim's one visible message.
        await tx
          .update(filingReviews)
          .set({ availableAt: now, leaseToken: null })
          .where(eq(filingReviews.id, row.id));
        return;
      }
      const result = await writePersonalNoteInTransaction(
        tx,
        job.scope,
        job.scopeKey,
        id,
        expectedRevision,
        `filing:${row.id}`,
        content,
        "public-filing"
      );
      state = result.status === "saved" ? "applied" : "stale";
      if (state === "applied") {
        contactOutcome = publish
          ? await publishChatFinding(
              tx,
              { ...job, filing },
              publish.context,
              publish.announcement,
              content.body,
              content.sources,
              now
            )
          : "held";
      }
    }
    await tx
      .update(filingReviews)
      .set({ state, contactOutcome, leaseToken: null })
      .where(eq(filingReviews.id, row.id));
  });
}

export async function failFilingReview(job: ReviewClaim, now = new Date()) {
  await db
    .update(filingReviews)
    .set({
      state: sql`case when ${filingReviews.attempts} >= ${maxAttempts} then 'failed' else 'pending' end`,
      availableAt: new Date(now.getTime() + 30_000),
      leaseToken: null,
    })
    .where(claimed(job, now));
}
