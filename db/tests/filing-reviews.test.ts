import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import {
  getChatFinding,
  getLatestChatFinding,
  getPublishedChatFinding,
  listChatFindings,
  readFilingDeliveryContext,
  type FilingDeliveryContext,
} from "@db/services/chat-findings";
import { registerPersonalReviewScope } from "@db/services/personal-reviews";
import { loadPersonalReviewContext } from "@db/services/personal-review-context";
import { recordWebChatDeliveredTurns } from "@db/services/webchat-delivered";
import {
  forgetPersonalNote,
  readPersonalNote,
  savePersonalNote,
} from "@db/services/personal-notes";
import {
  claimDartFilingRead,
  failDartFilingRead,
  finishDartFilingRead,
  observeDartFeed,
} from "@db/services/dart-filings";
import {
  claimFilingReview,
  failFilingReview,
  finishFilingReview,
  matchPendingFilingNotes,
  registerFilingMemoryScope,
} from "@db/services/filing-reviews";
import type {
  DartSupplyDisclosure,
  DartSupplyFiling,
} from "@shared/personal-memory/filings";
import { accessScopeForUser } from "@shared/identity/access-scope";

const pilot = vi.hoisted(() => ({ enabled: false }));
vi.mock(import("@shared/environment"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    env: {
      ...actual.env,
      get MOTIVE_PROACTIVE_REVIEW() {
        return pilot.enabled
          ? ("1" as const)
          : actual.env.MOTIVE_PROACTIVE_REVIEW;
      },
    },
  };
});
const client = new PGlite();
const database = drizzle(client, { schema });
const alice = accessScopeForUser("better-auth:alice"),
  bob = accessScopeForUser("better-auth:bob");
const base = Date.parse("2026-12-01T02:00:00Z");
const at = (minutes: number) => new Date(base + minutes * 60_000);
const deployment = "test:production";
const key = "test-webchat-notes";
const first = "20261201000001",
  current = "20261201000002";
function header(id: string, minute: number): DartSupplyFiling {
  return {
    receiptId: id,
    issuer: "모의장비",
    title: "단일판매ㆍ공급계약체결",
    publishedAt: at(minute).toISOString(),
    url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${id}`,
  };
}
function full(filing: DartSupplyFiling): DartSupplyDisclosure {
  return {
    ...filing,
    documentUrl: `https://dart.fss.or.kr/report/viewer.do?rcpNo=${filing.receiptId}&dcmNo=1`,
    counterparties: ["에스케이하이닉스 주식회사"],
    passages: [
      "계약 상대방: SK하이닉스",
      "계약금액: 186억원 (검증용 가상 공시)",
    ],
  };
}
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only the query driver changes; tests run the real application schema on isolated PostgreSQL.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite substitutes the PostgreSQL driver in tests.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  pilot.enabled = false;
  await database.delete(schema.workspaces);
  await database.delete(schema.dartFilings);
  await database.delete(schema.dartFeedCheckpoint);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});
async function note(
  owner: typeof alice,
  text: string,
  minutes = -90,
  kind: "research" | "profile" = "research"
) {
  await ensureScope(owner);
  const sessionId = `session-${owner.userId}`;
  await claimSession(owner, sessionId);
  await registerFilingMemoryScope(deployment, owner, key, sessionId, at(-120));
  const id = randomUUID();
  await savePersonalNote(
    owner,
    key,
    {
      id,
      expectedRevision: 0,
      kind,
      title: text,
      body: text,
      sources: [
        {
          kind: "user_message",
          sessionId,
          sourceId: `message:${id}`,
          text,
          observedAt: at(minutes).toISOString(),
        },
      ],
    },
    id
  );
  await database
    .update(schema.personalNotes)
    .set({ updatedAt: at(minutes) })
    .where(eq(schema.personalNotes.id, id));
  return id;
}
async function ingest() {
  await observeDartFeed(deployment, [header(first, -2)], at(0));
  await observeDartFeed(
    deployment,
    [header(first, -2), header(current, 2)],
    at(3)
  );
  const read = await claimDartFilingRead(deployment, at(3));
  if (!read) throw new Error("Expected new DART read.");
  await finishDartFilingRead(read, full(read.filing), at(3));
}
type Job = NonNullable<Awaited<ReturnType<typeof claimFilingReview>>>;
function change(job: Job) {
  return {
    id: job.note.id,
    expectedRevision: job.note.revision,
    kind: "research" as const,
    title: job.note.title,
    body: "직전 가설: 공급업체 수주가 공시에 반영됐다.",
    retainedSourceIndexes: [0],
    sources: [
      {
        kind: "public_filing" as const,
        provider: "dart" as const,
        receiptId: job.filing.receiptId,
        url: job.filing.url,
        issuer: job.filing.issuer,
        documentUrl: job.filing.documentUrl,
        publishedAt: job.filing.publishedAt,
        section: "2",
        text: "186억원",
        observedAt: job.observedAt,
      },
    ],
  };
}
it("baselines an initial feed, ignores persisted receipts/older history, and fences a failed document lease", async () => {
  await observeDartFeed(deployment, [header(first, -2)], at(0));
  expect(await claimDartFilingRead(deployment, at(1))).toBeNull();
  await observeDartFeed(
    deployment,
    [header(first, -2), header("20261130000001", -30), header(current, 2)],
    at(3)
  );
  const a = await claimDartFilingRead(deployment, at(3));
  if (!a) throw new Error("Expected source read.");
  await failDartFilingRead(a, at(3));
  expect(await claimDartFilingRead(deployment, at(3))).toBeNull();
  const b = await claimDartFilingRead(deployment, at(4));
  if (!b) throw new Error("Expected retried source read.");
  expect(b.leaseToken).not.toBe(a.leaseToken);
  await finishDartFilingRead(a, full(a.filing), at(4));
  await finishDartFilingRead(b, full(b.filing), at(4));
  await observeDartFeed(deployment, [header(current, 2)], at(5));
  expect(await claimDartFilingRead(deployment, at(5))).toBeNull();
  const [doc] = await database
    .select()
    .from(schema.dartFilings)
    .where(eq(schema.dartFilings.receiptId, current));
  expect(doc).toMatchObject({
    state: "matching",
    attempts: 2,
    document: full(header(current, 2)),
  });
  expect(doc?.digest).toMatch(/^[a-f0-9]{64}$/u);
});
it("matches an identified buyer across pages, pins the owner and revision and validates the exact public passage", async () => {
  const a = await note(alice, "하이닉스 장비 발주를 볼게"),
    b = await note(bob, "SK hynix inventory");
  await note(alice, "현대차 재고");
  await note(alice, "SK이노베이션 장비 발주");
  await note(alice, "SK하이닉스는 실적부터 봐줘", -50, "profile");
  await note(alice, "공시된 이후에 시작한 하이닉스 조사", 10);
  await ingest();
  for (let i = 0; i < 8; i++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Consume consecutive keyset pages, including pages without an entity match.
    await matchPendingFilingNotes(deployment, 1, at(3));
  }
  await matchPendingFilingNotes(deployment, 1, at(3));
  const jobs = await database.select().from(schema.filingReviews);
  expect(jobs.map((j) => j.noteId).toSorted()).toEqual([a, b].toSorted());
  const one = await claimFilingReview(deployment, at(3));
  const two = await claimFilingReview(deployment, at(3));
  if (!one || !two) throw new Error("Expected both reviews");
  const supplier = one.note.id === a ? one : two,
    inventory = one.note.id === a ? two : one;
  expect(supplier.scope).toEqual(alice);
  expect(inventory.scope).toEqual(bob);
  const forged = change(supplier);
  const source = forged.sources[0];
  if (!source) throw new Error("Missing public source fixture.");
  source.text = "999억원";
  await expect(finishFilingReview(supplier, forged, at(3))).rejects.toThrow(
    "verified"
  );
  await finishFilingReview(
    { ...supplier, scope: bob },
    change(supplier),
    at(3)
  );
  expect((await readPersonalNote(alice, key, a))?.revision).toBe(1);
  await finishFilingReview(inventory, null, at(3));
  await finishFilingReview(supplier, change(supplier), at(3));
  await finishFilingReview(supplier, change(supplier), at(3));
  expect(await claimFilingReview(deployment, at(4))).toBeNull();
  expect(await readPersonalNote(alice, key, a)).toMatchObject({
    revision: 2,
    sources: [
      { kind: "user_message" },
      { kind: "public_filing", text: "186억원" },
    ],
  });
  expect((await readPersonalNote(bob, key, b))?.revision).toBe(1);
});
it("rejects stale workers and never revives a forgotten note", async () => {
  const id = await note(alice, "하이닉스 고객사 발주");
  await ingest();
  await matchPendingFilingNotes(deployment, 128, at(3));
  const old = await claimFilingReview(deployment, at(3));
  const fresh = await claimFilingReview(deployment, at(7));
  if (!old || !fresh) throw new Error("Expected replacement lease");
  await finishFilingReview(old, change(old), at(7));
  expect((await readPersonalNote(alice, key, id))?.revision).toBe(1);
  await forgetPersonalNote(alice, key, { id, expectedRevision: 1 }, "withdraw");
  await finishFilingReview(fresh, change(fresh), at(7));
  expect(await readPersonalNote(alice, key, id)).toBeNull();
  expect((await database.select().from(schema.filingReviews))[0]?.state).toBe(
    "stale"
  );
});

it("successive public filings serialize on a note, rebase across earlier filing writes only, and never introduce later evidence into an older review", async () => {
  const id = await note(alice, "하이닉스 장비 발주 확인");
  await ingest();
  await matchPendingFilingNotes(deployment, 128, at(3));
  const second = header("20261201000003", 4);
  await observeDartFeed(deployment, [second], at(5));
  const read = await claimDartFilingRead(deployment, at(5));
  if (!read) throw new Error("Expected second filing");
  await finishDartFilingRead(read, full(second), at(5));
  await matchPendingFilingNotes(deployment, 128, at(5));
  const r1 = await claimFilingReview(deployment, at(5));
  if (!r1) throw new Error("Missing first review");
  expect(r1.filing.receiptId).toBe(current);
  expect(await claimFilingReview(deployment, at(5))).toBeNull();
  await finishFilingReview(r1, change(r1), at(5));
  const r2 = await claimFilingReview(deployment, at(5));
  if (!r2) throw new Error("Missing second review");
  expect(r2.note.revision).toBe(2);
  expect(r2.note.sources).toMatchObject([
    { kind: "user_message" },
    { kind: "public_filing", receiptId: current },
  ]);
  await finishFilingReview(
    r2,
    { ...change(r2), retainedSourceIndexes: [0, 1] },
    at(5)
  );
  expect((await readPersonalNote(alice, key, id))?.revision).toBe(3);
  const outOfOrder = header("20261201000009", 3),
    later = header("20261201000004", 6);
  await observeDartFeed(deployment, [outOfOrder, later], at(7));
  for (let i = 0; i < 2; i++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect each source using an independent read lease.
    const c = await claimDartFilingRead(deployment, at(7));
    if (!c) throw new Error("Missing filing");
    // oxlint-disable-next-line eslint/no-await-in-loop -- Commit this receipt before requesting the next.
    await finishDartFilingRead(c, full(c.filing), at(7));
  }
  await matchPendingFilingNotes(deployment, 128, at(7));
  await matchPendingFilingNotes(deployment, 128, at(7));
  const [obsolete] = await database
    .select()
    .from(schema.filingReviews)
    .where(eq(schema.filingReviews.receiptId, outOfOrder.receiptId));
  expect(obsolete).toBeUndefined();
  const update = await savePersonalNote(
    alice,
    key,
    {
      id,
      expectedRevision: 3,
      kind: "research",
      title: "Changed focus",
      body: "재고만 확인",
      retainedSourceIndexes: [0],
      sources: [],
    },
    "new-user-scope"
  );
  expect(update.status).toBe("saved");
  expect(await claimFilingReview(deployment, at(7))).toBeNull();
  const [stale] = await database
    .select()
    .from(schema.filingReviews)
    .where(eq(schema.filingReviews.receiptId, later.receiptId));
  expect(stale).toMatchObject({ state: "stale", basisRevision: 1 });
});

it("honors finite retries and only accepts receipt-matched official original documents", async () => {
  await note(alice, "SK하이닉스 장비 발주");
  await observeDartFeed(deployment, [], at(0));
  await observeDartFeed(deployment, [header(current, 2)], at(3));
  const source = await claimDartFilingRead(deployment, at(3));
  if (!source) throw new Error("Expected filing");
  await expect(
    finishDartFilingRead(
      source,
      {
        ...full(source.filing),
        documentUrl: "https://elsewhere.example/report",
      },
      at(3)
    )
  ).rejects.toThrow("official");
  await finishDartFilingRead(source, full(source.filing), at(3));
  await matchPendingFilingNotes(deployment, 128, at(3));
  for (const i of [3, 4, 5]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each failed lease consumes an attempt and sets a retry time.
    const job = await claimFilingReview(deployment, at(i));
    if (!job) throw new Error("Expected retry");
    // oxlint-disable-next-line eslint/no-await-in-loop -- Advance the same job to its next attempt.
    await failFilingReview(job, at(i));
  }
  expect(await claimFilingReview(deployment, at(8))).toBeNull();
  expect((await database.select().from(schema.filingReviews))[0]).toMatchObject(
    { state: "failed", attempts: 3, leaseToken: null }
  );
});

it("isolates enrollment, feed cursors, public snapshots, review claims and writes between deployments sharing a DB", async () => {
  const preview = "test:preview",
    previewKey = "preview-scope",
    otherKey = "another-scope";
  const prodId = await note(alice, "하이닉스 공급계약");
  const sourceSession = `session-${alice.userId}`;
  await registerFilingMemoryScope(
    preview,
    alice,
    previewKey,
    sourceSession,
    at(-30)
  );
  await registerFilingMemoryScope(preview, alice, key, sourceSession, at(-30));
  await registerFilingMemoryScope(
    preview,
    bob,
    otherKey,
    sourceSession,
    at(-30)
  );
  const previewId = randomUUID();
  await savePersonalNote(
    alice,
    previewKey,
    {
      id: previewId,
      kind: "research",
      expectedRevision: 0,
      title: "Preview only",
      body: "하이닉스 공급계약",
      sources: [
        {
          kind: "user_message",
          text: "하이닉스 공급계약",
          sourceId: "message:preview",
          sessionId: sourceSession,
          observedAt: at(-2).toISOString(),
        },
      ],
    },
    "preview-create"
  );
  await database
    .update(schema.personalNotes)
    .set({ updatedAt: at(-2) })
    .where(eq(schema.personalNotes.id, previewId));
  const enrolments = await database.select().from(schema.filingMemoryScopes);
  expect(enrolments).toHaveLength(2);
  expect(enrolments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ namespace: deployment, scopeKey: key }),
      expect.objectContaining({ namespace: preview, scopeKey: previewKey }),
    ])
  );
  await ingest();
  await matchPendingFilingNotes(deployment, 128, at(3));
  expect(await claimFilingReview(preview, at(3))).toBeNull();
  await observeDartFeed(preview, [header(first, -2)], at(0));
  await observeDartFeed(preview, [header(current, 2)], at(3));
  const p = await claimDartFilingRead(preview, at(3));
  if (!p) throw new Error("Expected preview claim");
  await finishDartFilingRead(p, full(p.filing), at(3));
  await matchPendingFilingNotes(preview, 128, at(3));
  const a = await claimFilingReview(deployment, at(3)),
    b = await claimFilingReview(preview, at(3));
  if (!a || !b) throw new Error("Missing isolated reviews");
  expect(a.note.id).toBe(prodId);
  expect(b.note.id).toBe(previewId);
  await finishFilingReview({ ...a, namespace: preview }, change(a), at(3));
  expect((await readPersonalNote(alice, key, prodId))?.revision).toBe(1);
  await finishFilingReview(b, change(b), at(3));
  expect((await readPersonalNote(alice, previewKey, previewId))?.revision).toBe(
    2
  );
  expect((await readPersonalNote(alice, key, prodId))?.revision).toBe(1);
});

const findingThread = `session-${alice.userId}`;
const investorQuestion = "하이닉스 장비 공급계약이 실제 체결됐는지 궁금해.";
const originalAnswer =
  "총투자액은 공개됐고 장비사 확정 수주는 아직 확인되지 않았습니다.";

async function findingFixture(owner = alice) {
  const noteId = await note(owner, investorQuestion);
  const sessionId = `session-${owner.userId}`;
  const telegram = owner.userId.startsWith("telegram:");
  if (telegram)
    await database
      .insert(schema.webChatPilotEnrollments)
      .values({ namespace: deployment, ...owner, enrolledAt: at(-120) });
  // The historical fixture places the original explicit save before its reply.
  await database
    .update(schema.personalMemoryWatermarks)
    .set({ explicitThrough: at(-90) });
  await database.insert(schema.chats).values({
    sessionId,
    workspaceId: owner.workspaceId,
    channel: telegram ? "channel:telegram" : "channel:eve",
    title: "하이닉스 발주",
    updatedAt: at(-80),
  });
  await recordWebChatDeliveredTurns(deployment, owner, key, sessionId, [
    {
      originMessageIds: [`message:${noteId}`],
      relatedNoteIds: [noteId],
      turnId: "initial",
      question: investorQuestion,
      answers: [originalAnswer],
      deliveredAt: at(-89),
    },
  ]);
  await ingest();
  await matchPendingFilingNotes(deployment, 128, at(3));
  const job = await claimFilingReview(deployment, at(3));
  if (!job) throw new Error("Expected a claimed public filing");
  const context = await readFilingDeliveryContext(job);
  if (!context?.messages.length)
    throw new Error("Expected the original visible answer");
  return { noteId, job, context };
}

function notify(job: Job, context: FilingDeliveryContext) {
  const previous = context.messages.findLast((m) => m.related);
  if (!previous) throw new Error("Expected initial answer");
  return {
    context,
    announcement: {
      question: investorQuestion,
      finding: change(job).body,
      remaining: null,
      comparedToId: previous.id,
      comparedToQuote: previous.text,
    },
  };
}

it("merges published reviews and filings, scopes replies, and keeps only delivered text after private erasure", async () => {
  const { noteId, job, context } = await findingFixture();
  await finishFilingReview(job, change(job), at(4), notify(job, context));
  await registerPersonalReviewScope(
    deployment,
    alice,
    key,
    findingThread,
    at(2)
  );
  const owner = { ...alice, namespace: deployment, scopeKey: key };
  const origin = { sessionId: findingThread, turnId: "initial" };
  // A filing and a general investigation can have the same raw UUID. A
  // qualified public ID keeps both addressable, even in the same millisecond.
  await database.insert(schema.personalReviewRuns).values({
    ...owner,
    id: job.id,
    reason: "quiet",
    dueAt: at(3),
    reviewedAt: at(3),
    decision: {
      action: "investigate",
      origin,
      reason: "Compare the issuer's reported cash",
      question: investorQuestion,
      method: "Read operating cash",
      stopCondition: "Read both amounts",
    },
    evidenceRefs: {
      turns: [
        {
          sessionId: findingThread,
          turnId: origin.turnId,
          sourceIds: [`message:${noteId}`],
        },
      ],
      notes: [],
      dreams: [],
      deliveries: [],
    },
  });
  const evidence = {
    baselineAnswer: originalAnswer,
    summary: "Operating cash and earnings diverged.",
    limitation: "The cause is not established.",
    steps: [
      {
        tool: "filing_comparison" as const,
        source: {
          issuer: job.filing.issuer,
          corpCode: "00126380",
          receiptId: current,
          url: job.filing.url,
          fiscalYear: 2025,
          period: "annual" as const,
          periodLabel: "2025",
          previousPeriodLabel: "2024",
          filingDate: "2026-12-01",
          retrievedAt: at(3).toISOString(),
        },
        values: [
          { label: "현금흐름", unit: "원", current: "100", previous: "125" },
        ],
        calculation: null,
        observation: "현금흐름은 25원 줄었다.",
      },
    ],
  };
  const publication = {
    ...owner,
    id: job.id,
    sessionId: findingThread,
    originTurnId: origin.turnId,
    originMessageId: `${noteId}:user`,
    originText: investorQuestion,
    text: "현금흐름은 25원 줄었다.",
    sourceUrl: job.filing.url,
    sourceLabel: job.filing.issuer,
    materialKey: "general-cash",
    evidence,
    createdAt: at(4),
  };
  await database.insert(schema.webChatReviewPublications).values(publication);
  const publicId = "review:" + job.id;
  const list = await listChatFindings(deployment, alice, findingThread);
  expect(list.map((r) => r.id)).toEqual([job.id, publicId]);
  expect(list[1]).toMatchObject({
    text: publication.text,
    originMessageId: publication.originMessageId,
    sourceLabel: publication.sourceLabel,
    sourceUrl: publication.sourceUrl,
    createdAt: at(4).toISOString(),
  });
  expect(list[1]).not.toHaveProperty("evidence");
  expect(
    await getPublishedChatFinding(deployment, alice, findingThread, job.id)
  ).toMatchObject({ kind: "filing", noteId });
  expect(
    await getLatestChatFinding(deployment, alice, findingThread)
  ).toMatchObject({ kind: "review", id: publicId, evidence });
  expect(
    await getPublishedChatFinding(deployment, bob, findingThread, publicId)
  ).toBeNull();
  expect(
    await getPublishedChatFinding(deployment, alice, "another", publicId)
  ).toBeNull();
  expect(
    await getPublishedChatFinding("another-env", alice, findingThread, publicId)
  ).toBeNull();
  expect(
    await getPublishedChatFinding(
      deployment,
      alice,
      findingThread,
      "review:not-a-uuid"
    )
  ).toBeNull();
  expect(await listChatFindings(deployment, bob, findingThread)).toEqual([]);
  expect(await listChatFindings("another-env", alice, findingThread)).toEqual(
    []
  );

  const latestJob = { ...job, note: { ...job.note, revision: 2 } };
  const currentDelivery = await readFilingDeliveryContext(latestJob);
  expect(currentDelivery?.messages).toContainEqual(
    expect.objectContaining({
      id: "finding:" + publicId,
      related: true,
      text: publication.text,
    })
  );
  const privateContext = () =>
    Database.db.transaction((tx) =>
      loadPersonalReviewContext(
        tx,
        { namespace: deployment, scope: alice, scopeKey: key },
        at(8)
      )
    );
  expect((await privateContext())?.findings.map((record) => record.id)).toEqual(
    expect.arrayContaining(["finding:" + job.id, "finding:" + publicId])
  );
  await recordWebChatDeliveredTurns(deployment, alice, key, findingThread, [
    {
      turnId: "intervening",
      originMessageIds: ["message:new"],
      relatedNoteIds: [],
      question: "다른 질문",
      answers: ["다음 답"],
      deliveredAt: at(7),
    },
  ]);
  expect(
    await getLatestChatFinding(deployment, alice, findingThread)
  ).toBeNull();
  expect(
    await getPublishedChatFinding(deployment, alice, findingThread, publicId)
  ).toMatchObject({ kind: "review", evidence });
  await forgetPersonalNote(
    alice,
    key,
    { id: noteId, expectedRevision: 2 },
    "forget"
  );
  expect(
    (await listChatFindings(deployment, alice, findingThread)).map((r) => r.id)
  ).toContain(publicId);
  expect(
    await getPublishedChatFinding(deployment, alice, findingThread, publicId)
  ).toMatchObject({ text: publication.text, evidence: null });
  expect(
    (await privateContext())?.findings.some(
      (record) => record.id === "finding:" + publicId
    )
  ).not.toBe(true);
});

it("atomically publishes one owner-scoped finding in the original thread and distinguishes history from a live reply target", async () => {
  const { noteId, job, context } = await findingFixture();
  await finishFilingReview(job, change(job), at(4), notify(job, context));
  await finishFilingReview(job, change(job), at(5), notify(job, context));
  const [finding] = await listChatFindings(deployment, alice, findingThread);
  if (!finding) throw new Error("Expected a published finding");
  expect(finding).toMatchObject({
    id: job.id,
    originMessageId: `${noteId}:user`,
    originText: investorQuestion,
    text: change(job).body,
    sourceUrl: job.filing.url,
    createdAt: at(4).toISOString(),
  });
  expect(
    await getChatFinding(deployment, alice, findingThread, job.id)
  ).toMatchObject({ scopeKey: key, noteId });
  expect(
    await getLatestChatFinding(deployment, alice, findingThread)
  ).toMatchObject({ id: job.id });
  expect(await listChatFindings(deployment, bob, findingThread)).toEqual([]);
  expect(
    await listChatFindings("different-preview", alice, findingThread)
  ).toEqual([]);
  expect(
    await getChatFinding(deployment, alice, "another-session", job.id)
  ).toBeNull();
  expect(
    (await database.select().from(schema.filingReviews))[0]?.contactOutcome
  ).toBe("published");
  expect((await database.select().from(schema.chats))[0]?.updatedAt).toEqual(
    at(4)
  );
  const messages = await database.select().from(schema.webChatFindings);
  expect(messages).toHaveLength(1);
  expect(messages[0]?.comparedToId).toBe(context.messages[0]?.id);
  await recordWebChatDeliveredTurns(deployment, alice, key, findingThread, [
    {
      originMessageIds: ["message:followup"],
      relatedNoteIds: [],
      turnId: "newer",
      question: "다른 질문",
      answers: ["답변"],
      deliveredAt: at(6),
    },
  ]);
  expect(
    await getLatestChatFinding(deployment, alice, findingThread)
  ).toBeNull();
  await forgetPersonalNote(
    alice,
    key,
    { id: noteId, expectedRevision: 2 },
    "withdraw"
  );
  expect(
    await getChatFinding(deployment, alice, findingThread, job.id)
  ).toBeNull();
  expect(await listChatFindings(deployment, alice, findingThread)).toEqual([
    finding,
  ]);
  expect(
    (await database.select().from(schema.webChatDeliveredTurns)).map(
      (r) => r.turnId
    )
  ).toEqual(["newer"]);
});

it("re-evaluates a changed communication baseline before delivering and can silently update the note", async () => {
  const { noteId, job, context } = await findingFixture();
  await recordWebChatDeliveredTurns(deployment, alice, key, findingThread, [
    {
      originMessageIds: ["message:second"],
      relatedNoteIds: [noteId],
      turnId: "second",
      question: "발주는?",
      answers: ["공급계약이 체결됐고 발주액은 186억원입니다."],
      deliveredAt: at(3),
    },
  ]);
  await finishFilingReview(job, change(job), at(4), notify(job, context));
  expect(await listChatFindings(deployment, alice, findingThread)).toHaveLength(
    0
  );
  expect((await readPersonalNote(alice, key, noteId))?.revision).toBe(1);
  const retried = await claimFilingReview(deployment, at(4));
  if (!retried) throw new Error("Expected the updated-baseline retry");
  const fresh = await readFilingDeliveryContext(retried);
  if (!fresh) throw new Error("Missing updated delivery context");
  expect(fresh.messages.at(-1)?.text).toContain("186억원");
  await finishFilingReview(retried, change(retried), at(4), {
    context: fresh,
    announcement: null,
  });
  expect((await readPersonalNote(alice, key, noteId))?.revision).toBe(2);
  expect(await listChatFindings(deployment, alice, findingThread)).toEqual([]);
  expect(
    (await database.select().from(schema.filingReviews))[0]?.contactOutcome
  ).toBe("held");
});

it("suppresses the same official contract rows across different receipts even if the gate proposes them twice", async () => {
  const { job, context } = await findingFixture();
  await finishFilingReview(job, change(job), at(4), notify(job, context));
  const duplicate = header("20261201000003", 6);
  await observeDartFeed(deployment, [duplicate], at(7));
  const claim = await claimDartFilingRead(deployment, at(7));
  if (!claim) throw new Error("Expected second filing");
  await finishDartFilingRead(claim, full(duplicate), at(7));
  await matchPendingFilingNotes(deployment, 128, at(7));
  const next = await claimFilingReview(deployment, at(7));
  if (!next) throw new Error("Expected second review");
  const baseline = await readFilingDeliveryContext(next);
  if (!baseline) throw new Error("Expected baseline");
  expect(baseline.messages.at(-1)?.filing).toMatchObject({
    receiptId: current,
  });
  await finishFilingReview(next, change(next), at(7), notify(next, baseline));
  expect(await listChatFindings(deployment, alice, findingThread)).toHaveLength(
    1
  );
  expect(
    (
      await database
        .select()
        .from(schema.filingReviews)
        .where(eq(schema.filingReviews.id, next.id))
    )[0]?.contactOutcome
  ).toBe("duplicate");
});

it("keeps the first WebChat destination after a correction in a different session and rejects an invented comparison", async () => {
  const { noteId, job } = await findingFixture();
  const otherSession = "second-question-session";
  await claimSession(alice, otherSession);
  const correction = "하이닉스 후공정 장비의 확정 공급계약만 궁금해.";
  await savePersonalNote(
    alice,
    key,
    {
      id: noteId,
      expectedRevision: 1,
      title: correction,
      body: correction,
      sources: [
        {
          kind: "user_message",
          sessionId: otherSession,
          sourceId: "message:clarify",
          observedAt: at(5).toISOString(),
          text: correction,
        },
      ],
    },
    "across-sessions"
  );
  await finishFilingReview(job, change(job), at(6));
  await database
    .update(schema.personalNotes)
    .set({ updatedAt: at(5) })
    .where(eq(schema.personalNotes.id, noteId));
  const amended = header("20261201000004", 8);
  await observeDartFeed(deployment, [amended], at(9));
  const doc = await claimDartFilingRead(deployment, at(9));
  if (!doc) throw new Error("Expected later public filing");
  await finishDartFilingRead(doc, full(amended), at(9));
  await matchPendingFilingNotes(deployment, 128, at(9));
  const next = await claimFilingReview(deployment, at(9));
  if (!next) throw new Error("Expected scoped corrected note");
  const baseline = await readFilingDeliveryContext(next);
  if (!baseline) throw new Error("Missing origin");
  expect(baseline.sessionId).toBe(findingThread);
  expect(baseline.origin).toEqual({
    sourceId: `message:${noteId}`,
    text: investorQuestion,
  });
  const proposed = notify(next, baseline);
  proposed.announcement.question = correction;
  proposed.announcement.comparedToQuote = "Unseen private content";
  await finishFilingReview(next, change(next), at(10), proposed);
  expect(await listChatFindings(deployment, alice, findingThread)).toEqual([]);
  expect((await readPersonalNote(alice, key, noteId))?.revision).toBe(3);
});

it("publishes a receipt once for one investor even when two independent note reviews race", async () => {
  const ids = await Promise.all([
    note(alice, investorQuestion),
    note(alice, investorQuestion),
  ]);
  await database.insert(schema.chats).values({
    sessionId: findingThread,
    workspaceId: alice.workspaceId,
    channel: "channel:eve",
    title: "장비사",
    updatedAt: at(-80),
  });
  await database
    .update(schema.personalMemoryWatermarks)
    .set({ explicitThrough: at(-90) });
  await recordWebChatDeliveredTurns(deployment, alice, key, findingThread, [
    {
      originMessageIds: ids.map((id) => `message:${id}`),
      relatedNoteIds: ids,
      turnId: "original",
      question: investorQuestion,
      answers: [originalAnswer],
      deliveredAt: at(-89),
    },
  ]);
  await ingest();
  await matchPendingFilingNotes(deployment, 128, at(3));
  const [firstJob, secondJob] = await Promise.all([
    claimFilingReview(deployment, at(4)),
    claimFilingReview(deployment, at(4)),
  ]);
  if (!firstJob || !secondJob)
    throw new Error("Expected two note reviews for one receipt");
  const [firstContext, secondContext] = await Promise.all([
    readFilingDeliveryContext(firstJob),
    readFilingDeliveryContext(secondJob),
  ]);
  if (!firstContext || !secondContext)
    throw new Error("Expected both evidence snapshots");
  await Promise.all([
    finishFilingReview(
      firstJob,
      change(firstJob),
      at(4),
      notify(firstJob, firstContext)
    ),
    finishFilingReview(
      secondJob,
      change(secondJob),
      at(4),
      notify(secondJob, secondContext)
    ),
  ]);
  const retry = await claimFilingReview(deployment, at(5));
  if (!retry)
    throw new Error("Expected the losing proposal to refresh its evidence");
  const fresh = await readFilingDeliveryContext(retry);
  if (!fresh) throw new Error("Expected refresh");
  await finishFilingReview(retry, change(retry), at(5), notify(retry, fresh));
  expect(await listChatFindings(deployment, alice, findingThread)).toHaveLength(
    1
  );
  expect(
    (await database.select().from(schema.filingReviews))
      .map((r) => r.contactOutcome)
      .toSorted((left, right) => String(left).localeCompare(String(right)))
  ).toEqual(["duplicate", "published"]);
});

it("reserves the latest related finding and cross-thread answers when ambient or old anchored history exceeds every limit", async () => {
  const { job, noteId } = await findingFixture();
  const otherId = await note(alice, "같은 회사의 재고 조사");
  const receipts = Array.from({ length: 14 }, (_, index) => {
    const receiptId = `20261201${String(100 + index).padStart(6, "0")}`;
    const filing = header(receiptId, 4 + index);
    return {
      reviewId: randomUUID(),
      filing,
      relatedId: index === 0 ? noteId : otherId,
      at: at(4 + index),
    };
  });
  await database.insert(schema.dartFilings).values(
    receipts.map(({ filing, at: time }) => ({
      namespace: deployment,
      receiptId: filing.receiptId,
      header: filing,
      publishedAt: time,
      state: "matched" as const,
      availableAt: time,
    }))
  );
  await database.insert(schema.filingReviews).values(
    receipts.map(({ reviewId, filing, relatedId, at: time }) => ({
      namespace: deployment,
      receiptId: filing.receiptId,
      id: reviewId,
      ...alice,
      scopeKey: key,
      noteId: relatedId,
      noteRevision: 1,
      basisRevision: 1,
      basisUpdatedAt: at(-90),
      publishedAt: time,
      availableAt: time,
      digest: filing.receiptId,
      state: "applied" as const,
    }))
  );
  await database.insert(schema.webChatFindings).values(
    receipts.map(({ reviewId, filing, relatedId, at: time }) => {
      const document = full(filing);
      return {
        namespace: deployment,
        id: reviewId,
        ...alice,
        scopeKey: key,
        sessionId: findingThread,
        noteId: relatedId,
        noteRevision: 2,
        receiptId: filing.receiptId,
        materialKey: filing.receiptId,
        comparedToId: "initial",
        comparisonFingerprint: "test",
        originMessageId: `${relatedId}:user`,
        originText: "질문",
        title: "계약",
        text: `공시 ${filing.receiptId}`,
        sourceLabel: filing.title,
        sources: [
          {
            kind: "public_filing" as const,
            provider: "dart" as const,
            receiptId: filing.receiptId,
            issuer: filing.issuer,
            publishedAt: filing.publishedAt,
            url: filing.url,
            documentUrl: document.documentUrl,
            section: "1",
            text: "공급계약",
            observedAt: time.toISOString(),
          },
        ],
        createdAt: time,
      };
    })
  );
  const baseline = await readFilingDeliveryContext(job);
  expect(baseline?.messages.findLast((m) => m.related)?.id).toBe(
    `finding:${String(receipts[0]?.reviewId)}`
  );
  expect(baseline?.messages.some((m) => !m.related && m.filing)).toBe(true);

  const otherThread = "same-account-another-chat";
  await claimSession(alice, otherThread);
  await database
    .update(schema.personalMemoryWatermarks)
    .set({ explicitThrough: at(-90) });
  await recordWebChatDeliveredTurns(
    deployment,
    alice,
    key,
    findingThread,
    Array.from({ length: 7 }, (_, i) => ({
      originMessageIds: [`message:${noteId}`],
      relatedNoteIds: [],
      turnId: `anchored-${String(i)}`,
      question: investorQuestion,
      answers: ["이전 답"],
      deliveredAt: at(i),
    }))
  );
  await recordWebChatDeliveredTurns(deployment, alice, key, otherThread, [
    {
      originMessageIds: ["message:subsequent"],
      relatedNoteIds: [noteId],
      turnId: "linked-later",
      question: "같은 질문",
      answers: ["다른 대화에서 갱신한 답"],
      deliveredAt: at(25),
    },
  ]);
  const direct = await readFilingDeliveryContext(job);
  expect(direct?.messages.findLast((m) => m.related)?.text).toBe(
    "다른 대화에서 갱신한 답"
  );

  const tasks = Array.from({ length: 7 }, (_, i) => ({
    id: randomUUID(),
    workspaceId: alice.workspaceId,
    createdByUserId: alice.userId,
    chatSessionId: findingThread,
    originMessageId: `group-${String(i)}`,
    groupOriginMessageId: `${noteId}:user`,
    originText: investorQuestion,
    title: "과거 조사",
    revision: 1,
    status: "completed" as const,
    result: "과거 조사 답변",
    finishedAt: at(i),
  }));
  await database.insert(schema.chatTasks).values(tasks);
  const taskId = randomUUID();
  await database.insert(schema.chatTasks).values({
    id: taskId,
    workspaceId: alice.workspaceId,
    createdByUserId: alice.userId,
    chatSessionId: otherThread,
    originMessageId: "worker-request:user",
    originText: "다시 조사",
    title: "후속",
    revision: 1,
    status: "completed",
    result: "마지막 독립 조사 답변",
    finishedAt: at(26),
    memoryHandoff: {
      query: "하이닉스",
      userSource: {
        kind: "user_message",
        sessionId: otherThread,
        sourceId: "message:worker-request",
        text: "다시 조사",
        observedAt: at(24).toISOString(),
      },
      selection: { scopeKey: key, notes: [{ id: noteId, revision: 1 }] },
    },
  });
  const final = await readFilingDeliveryContext(job);
  expect(final?.messages.findLast((m) => m.related)?.id).toBe(
    `task:${taskId}:1`
  );
});

it.each([true, false])(
  "rechecks Telegram consent at DART commit, retained = %s",
  async (retain) => {
    pilot.enabled = true;
    const owner = accessScopeForUser("telegram:678");
    const { job, context, noteId } = await findingFixture(owner);
    if (!retain) await database.delete(schema.webChatPilotEnrollments);
    await finishFilingReview(job, change(job), at(4), notify(job, context));
    const published = await database
      .select()
      .from(schema.telegramFindingDeliveries);
    expect(published).toHaveLength(retain ? 1 : 0);
    expect(published).toMatchObject(
      retain
        ? [
            {
              userId: owner.userId,
              workspaceId: owner.workspaceId,
              sessionId: `session-${owner.userId}`,
              findingId: job.id,
              status: "pending",
            },
          ]
        : []
    );
    expect((await readPersonalNote(owner, key, noteId))?.revision).toBe(
      retain ? 2 : 1
    );
  }
);
