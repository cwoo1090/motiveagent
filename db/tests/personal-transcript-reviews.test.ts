import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { enrollPersonalDream } from "@db/services/personal-dreams";
import {
  claimPersonalTranscriptReview,
  failPersonalTranscriptReview,
  finishPersonalTranscriptReview,
  getPriorMemoryTurns,
} from "@db/services/personal-transcript-reviews";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";

const client = new PGlite();
const database = drizzle(client, { schema });
const owner = { workspaceId: "test", userId: "alice" };
const sessionId = "alice-webchat";
const scopeKey = "notes";
const namespace = "pilot";
// A stable historical timeline keeps these review and expiration checks deterministic.
const base = Date.now() - 5 * 60 * 60_000;
const minute = (value: number) => new Date(base + value * 60_000);
const captures = schema.personalMemoryCaptures;

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only the transport changes; PGlite uses the same application schema.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test-only Drizzle transport.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  await database.delete(schema.workspaces);
  await ensureScope(owner);
  await claimSession(owner, sessionId);
  await database.insert(schema.chats).values({
    workspaceId: owner.workspaceId,
    sessionId,
    title: "NET",
    channel: "channel:eve",
    createdAt: minute(0),
    updatedAt: minute(1),
  });
  await enrollPersonalDream(namespace, owner, scopeKey, sessionId, minute(1));
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

function settled(turnSequence: number) {
  return {
    ...owner,
    scopeKey,
    sessionId,
    turnId: `turn_${String(turnSequence)}`,
    turnSequence,
    disposition: "skipped" as const,
    attempts: 1,
    observedAt: minute(turnSequence),
    firstUserObservedAt: minute(turnSequence),
  };
}
function evidence(turnSequence: number, text: string) {
  return {
    turnId: `turn_${String(turnSequence)}`,
    sources: [
      {
        kind: "user_message" as const,
        sourceId: `message:user-${String(turnSequence)}`,
        sessionId,
        text,
        observedAt: minute(turnSequence).toISOString(),
      },
    ],
  };
}
async function claim(at = 30) {
  const job = await claimPersonalTranscriptReview(namespace, minute(at));
  if (!job) throw new Error("Expected a session to review");
  return job;
}
const original = [
  evidence(0, "크라우드플레어를 새로 보려고 해"),
  evidence(1, "단기 스윙으로 보고 손익비도 같이"),
];
const research = {
  kind: "research" as const,
  expectedRevision: 0,
  title: "크라우드플레어 단기 스윙",
  body: "사용자가 크라우드플레어의 단기 스윙 손익비를 확인하고 있다.",
  sources: original.flatMap((row) => row.sources),
};

it("recovers an owned conversation with only skipped captures after the quiet period and commits the note once", async () => {
  await database.insert(captures).values([
    { ...settled(0), firstUserObservedAt: null },
    { ...settled(1), firstUserObservedAt: null },
  ]);
  expect(await claimPersonalTranscriptReview("other", minute(30))).toBeNull();
  expect(await claimPersonalTranscriptReview(namespace, minute(15))).toBeNull();
  const job = await claim();
  expect(job.turns.map((t) => t.turnId)).toEqual(["turn_0", "turn_1"]);
  expect(await claimPersonalTranscriptReview(namespace, minute(30))).toBeNull();
  await finishPersonalTranscriptReview(job, [research], original, minute(31));
  await finishPersonalTranscriptReview(job, [research], original, minute(31));
  expect(await database.select().from(schema.personalNotes)).toMatchObject([
    { revision: 1, content: { kind: "research", sources: research.sources } },
  ]);
  expect(await claimPersonalTranscriptReview(namespace, minute(50))).toBeNull();
});

it("commits two investigations from one message once and rolls back the batch if one quote is invalid", async () => {
  await database.insert(captures).values(settled(0));
  const first = "은하정밀의 최종 검수일과 매출 인식 시점을 확인하고 싶어.";
  const second = "다온모터스의 딜러 재고와 판매 인센티브를 비교하고 싶어.";
  const combined = evidence(0, `${first} ${second}`);
  const proposals = [
    {
      ...research,
      title: "은하정밀 매출 인식",
      body: first,
      sources: combined.sources.map((source) => ({ ...source, text: first })),
    },
    {
      ...research,
      title: "다온모터스 재고와 인센티브",
      body: second,
      sources: combined.sources.map((source) => ({ ...source, text: second })),
    },
  ];
  const job = await claim();
  const [a, b] = proposals;
  if (!a || !b) throw new Error("Missing separate research prompts.");
  await expect(
    finishPersonalTranscriptReview(
      job,
      [
        a,
        {
          ...b,
          sources: b.sources.map((source) => ({
            ...source,
            text: "검증되지 않은 문장",
          })),
        },
      ],
      [combined],
      minute(31)
    )
  ).rejects.toThrow("newly reviewed user message");
  expect(await database.select().from(schema.personalNotes)).toHaveLength(0);
  expect(
    await database.select().from(schema.personalTranscriptReviews)
  ).toMatchObject([{ throughOrdinal: 0 }]);
  await finishPersonalTranscriptReview(job, proposals, [combined], minute(31));
  await finishPersonalTranscriptReview(job, proposals, [combined], minute(31));
  const notes = await database.select().from(schema.personalNotes);
  expect(notes).toHaveLength(2);
  expect(notes.map((note) => note.content)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ title: a.title, sources: a.sources }),
      expect.objectContaining({ title: b.title, sources: b.sources }),
    ])
  );
  expect(await claimPersonalTranscriptReview(namespace, minute(50))).toBeNull();
});

it("reviews a research-only legacy window for preferences once and keeps new turns eligible for both kinds", async () => {
  const [first, second] = await database
    .insert(captures)
    .values([settled(0), settled(1)])
    .returning();
  if (!first || !second) throw new Error("Expected two captures.");
  await database.insert(schema.personalTranscriptReviews).values({
    ...owner,
    sessionId,
    scopeKey,
    throughOrdinal: first.ordinal,
    availableAt: minute(1),
  });
  const backfill = await claim();
  expect(backfill.profilesOnly).toBe(true);
  expect(backfill.freshTurns.map((t) => t.ordinal)).toEqual([first.ordinal]);
  await finishPersonalTranscriptReview(
    backfill,
    [research],
    original,
    minute(31)
  );
  expect(await database.select().from(schema.personalNotes)).toHaveLength(0);
  const next = await claim(32);
  expect(next.profilesOnly).toBe(false);
  expect(next.freshTurns.map((t) => t.ordinal)).toEqual([second.ordinal]);
  await finishPersonalTranscriptReview(next, [research], original, minute(33));
  expect(
    await database.select().from(schema.personalTranscriptReviews)
  ).toMatchObject([
    {
      throughOrdinal: second.ordinal,
      profileThroughOrdinal: second.ordinal,
    },
  ]);
  expect(await claimPersonalTranscriptReview(namespace, minute(50))).toBeNull();
});

it("exposes only previously admitted turns after the privacy fence, in conversation order", async () => {
  await database.insert(captures).values([
    settled(0),
    settled(1),
    { ...settled(2), attempts: 0 },
    { ...settled(3), transcriptRestricted: true },
    settled(4),
    { ...settled(5), firstUserObservedAt: null },
    settled(6),
    {
      ...settled(7),
      disposition: "pending",
      sources: evidence(7, "현재 질문").sources,
    },
    settled(8),
  ]);
  await database.insert(schema.personalMemoryWatermarks).values({
    ...owner,
    scopeKey,
    explicitThrough: minute(0),
  });
  const prior = await getPriorMemoryTurns(owner, scopeKey, sessionId, "turn_7");
  expect(prior.map((turn) => turn.turnSequence)).toEqual([1, 4, 6]);
  expect(
    await getPriorMemoryTurns(
      { ...owner, userId: "other" },
      scopeKey,
      sessionId,
      "turn_7"
    )
  ).toEqual([]);
  expect(
    await getPriorMemoryTurns(owner, "other", sessionId, "turn_7")
  ).toEqual([]);
  expect(await claimPersonalTranscriptReview(namespace, minute(30))).toBeNull();
});

it("fences a stale read after an explicit privacy change while the worker is deciding", async () => {
  await database.insert(captures).values([settled(0), settled(1)]);
  const job = await claim();
  await database.insert(schema.personalMemoryWatermarks).values({
    ...owner,
    scopeKey,
    explicitThrough: minute(30),
  });
  await finishPersonalTranscriptReview(job, [research], original, minute(31));
  expect(await database.select().from(schema.personalNotes)).toHaveLength(0);
  await database.insert(captures).values(settled(32));
  const next = await claim(60);
  expect(next.turns.map((turn) => turn.turnId)).toEqual(["turn_32"]);
});

it("allows retry without advancing and checkpoints a completed no-op so skipped turns do not repeat", async () => {
  await database.insert(captures).values([settled(0), settled(1)]);
  const first = await claim();
  await failPersonalTranscriptReview(first, minute(31));
  expect(await claimPersonalTranscriptReview(namespace, minute(31))).toBeNull();
  const retry = await claim(42);
  expect(retry.leaseToken).not.toBe(first.leaseToken);
  await finishPersonalTranscriptReview(first, [research], original, minute(42));
  await finishPersonalTranscriptReview(retry, [], original, minute(43));
  expect(await database.select().from(schema.personalNotes)).toHaveLength(0);
  expect(await claimPersonalTranscriptReview(namespace, minute(60))).toBeNull();
});

it("cannot review a non-WebChat channel, a different session owner, or a restricted finding reply", async () => {
  await database.insert(captures).values(settled(0));
  await database
    .update(schema.chats)
    .set({ channel: "scheduled" })
    .where(eq(schema.chats.sessionId, sessionId));
  expect(await claimPersonalTranscriptReview(namespace, minute(30))).toBeNull();
  await database
    .update(schema.chats)
    .set({ channel: "channel:eve" })
    .where(eq(schema.chats.sessionId, sessionId));
  const stranger = { ...owner, userId: "bob" };
  await ensureScope(stranger);
  await database
    .update(schema.agentSessions)
    .set({ createdByUserId: stranger.userId })
    .where(eq(schema.agentSessions.sessionId, sessionId));
  expect(await claimPersonalTranscriptReview(namespace, minute(30))).toBeNull();
  await database
    .update(schema.agentSessions)
    .set({ createdByUserId: owner.userId })
    .where(eq(schema.agentSessions.sessionId, sessionId));
  await database
    .update(captures)
    .set({ transcriptRestricted: true })
    .where(eq(captures.sessionId, sessionId));
  expect(await claimPersonalTranscriptReview(namespace, minute(30))).toBeNull();
});

it("preserves a research note already covering the replayed evidence and still advances the session", async () => {
  await database.insert(captures).values([settled(0), settled(1)]);
  await database.insert(schema.personalNotes).values({
    ...owner,
    scopeKey,
    id: randomUUID(),
    revision: 1,
    lastOperationId: "capture:test",
    updatedAt: minute(2),
    content: {
      kind: research.kind,
      title: research.title,
      body: research.body,
      sources: research.sources,
    },
  });
  await finishPersonalTranscriptReview(
    await claim(),
    [research],
    original,
    minute(31)
  );
  expect(await database.select().from(schema.personalNotes)).toMatchObject([
    { revision: 1, lastOperationId: "capture:test" },
  ]);
  expect(await claimPersonalTranscriptReview(namespace, minute(60))).toBeNull();
});

it("conservatively excludes a legacy capture linked to a note, while allowing a known unrestricted modern turn to consult notes", async () => {
  await database
    .insert(captures)
    .values([{ ...settled(0), firstUserObservedAt: null }, settled(1)]);
  await database.insert(schema.webChatDeliveredTurns).values(
    [0, 1].map((n) => ({
      workspaceId: owner.workspaceId,
      userId: owner.userId,
      namespace,
      scopeKey,
      sessionId,
      turnId: settled(n).turnId,
      relatedNoteIds: [randomUUID()],
      originMessageIds: [`message:user-${String(n)}`],
      question: "이전 조사는 뭐였지?",
      answers: ["가격 추이였습니다."],
      deliveredAt: minute(n),
    }))
  );
  const job = await claim();
  expect(job.turns.map((turn) => turn.turnId)).toEqual(["turn_1"]);
});

it("releases a stale decision without checkpointing when another capture arrives during the review", async () => {
  await database.insert(captures).values([settled(0), settled(1)]);
  const originalJob = await claim();
  await database.insert(captures).values({
    ...settled(31),
    disposition: "pending",
    sources: evidence(31, "다른 질문").sources,
  });
  await finishPersonalTranscriptReview(
    originalJob,
    [research],
    original,
    minute(32)
  );
  expect(await database.select().from(schema.personalNotes)).toHaveLength(0);
  expect(await claimPersonalTranscriptReview(namespace, minute(33))).toBeNull();
  await database
    .update(captures)
    .set({ disposition: "skipped", sources: null })
    .where(eq(captures.turnId, "turn_31"));
  const retry = await claim(50);
  expect(retry.freshTurns.map((turn) => turn.turnId)).toEqual([
    "turn_0",
    "turn_1",
    "turn_31",
  ]);
});

it("allows two different investigations in the same chat and never attributes their context to the wrong note", async () => {
  const newQuestion = "이번에는 삼성전자 메모리 출하량을 확인해 줘";
  const related = evidence(2, newQuestion);
  const oldId = randomUUID();
  await database.insert(schema.personalNotes).values({
    ...owner,
    scopeKey,
    id: oldId,
    revision: 1,
    lastOperationId: "capture:net",
    content: {
      kind: research.kind,
      title: research.title,
      body: research.body,
      sources: research.sources,
    },
    updatedAt: minute(1),
  });
  await database.insert(captures).values([settled(0), settled(1), settled(2)]);
  await finishPersonalTranscriptReview(
    await claim(),
    [
      {
        kind: "research",
        expectedRevision: 0,
        title: "삼성전자 출하량",
        body: newQuestion,
        sources: related.sources,
      },
    ],
    [...original, related],
    minute(31)
  );
  const rows = await database.select().from(schema.personalNotes);
  expect(rows).toHaveLength(2);
  expect(rows.find((note) => note.id === oldId)?.content?.sources).toEqual(
    research.sources
  );
  expect(rows.find((note) => note.id !== oldId)?.content?.sources).toEqual(
    related.sources
  );
});

it("enriches an existing investigation with new evidence when the model proposes a different title without a target", async () => {
  const id = randomUUID();
  const prior = evidence(0, "크라우드플레어를 새로 보려고 해");
  const constraint = evidence(1, "단기 스윙으로 보고 손익비도 같이");
  const oldBody = "NET 신규 진입을 검토한다.";
  const addedBody = "단기 스윙의 보상과 위험을 비교한다.";
  await database.insert(captures).values([settled(0), settled(1)]);
  await database.insert(schema.personalNotes).values({
    ...owner,
    scopeKey,
    id,
    revision: 1,
    lastOperationId: "capture:prior",
    content: {
      kind: "research",
      title: "NET 신규 진입",
      body: oldBody,
      sources: prior.sources,
    },
  });
  const sources = [...prior.sources, ...constraint.sources];
  await finishPersonalTranscriptReview(
    await claim(),
    [
      {
        kind: "research",
        expectedRevision: 0,
        title: "단기 매매의 손익비",
        body: addedBody,
        sources,
      },
    ],
    [prior, constraint],
    minute(31)
  );
  const rows = await database.select().from(schema.personalNotes);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id,
    revision: 2,
    content: { title: "NET 신규 진입", sources },
  });
  expect(rows[0]?.content?.body).toContain(oldBody);
  expect(rows[0]?.content?.body).toContain(addedBody);
});

it("allows unrelated verbatim passages within one user message to support separate investigations", async () => {
  const netQuestion = "크라우드플레어 진입가를 보고 싶어.";
  const samsungQuestion = "삼성전자 출하량도 알아봐 줘.";
  const combined = evidence(0, `${netQuestion} ${samsungQuestion}`);
  const netSource = evidence(0, netQuestion).sources;
  const samsungSource = evidence(0, samsungQuestion).sources;
  const id = randomUUID();
  await database.insert(captures).values(settled(0));
  await database.insert(schema.personalNotes).values({
    ...owner,
    scopeKey,
    id,
    revision: 1,
    lastOperationId: "capture:prior",
    content: {
      kind: "research",
      title: "NET 진입가",
      body: netQuestion,
      sources: netSource,
    },
  });
  await finishPersonalTranscriptReview(
    await claim(),
    [
      {
        kind: "research",
        expectedRevision: 0,
        title: "삼성전자 출하량",
        body: samsungQuestion,
        sources: samsungSource,
      },
    ],
    [combined],
    minute(31)
  );
  const rows = await database.select().from(schema.personalNotes);
  expect(rows).toHaveLength(2);
  expect(rows.find((note) => note.id === id)).toMatchObject({
    revision: 1,
    content: { body: netQuestion, sources: netSource },
  });
  expect(rows.find((note) => note.id !== id)).toMatchObject({
    revision: 1,
    content: { body: samsungQuestion, sources: samsungSource },
  });
});

it("continues into the ninth settled turn immediately after the first transcript batch saves a note", async () => {
  await database
    .insert(captures)
    .values(Array.from({ length: 9 }, (_, n) => settled(n)));
  await enrollPersonalDream(namespace, owner, scopeKey, sessionId, minute(8));
  const first = await claim(30);
  expect(first.freshTurns.map((t) => t.turnSequence)).toEqual([
    0, 1, 2, 3, 4, 5, 6, 7,
  ]);
  await finishPersonalTranscriptReview(first, [research], original, minute(31));
  expect(await database.select().from(schema.personalNotes)).toHaveLength(1);
  const next = await claim(31);
  expect(next.freshTurns.map((t) => t.turnSequence)).toEqual([8]);
});

it("invalidates an in-flight dream and its derived content after a transcript edit without resetting the owner's quiet period", async () => {
  const id = randomUUID();
  const otherId = randomUUID();
  const premiseIds = [id, otherId];
  await database.insert(captures).values([settled(0), settled(1)]);
  await database.insert(schema.personalNotes).values({
    ...owner,
    scopeKey,
    id,
    revision: 1,
    lastOperationId: "capture:initial",
    content: {
      kind: "research",
      title: "NET 조사",
      body: "NET 진입 근거",
      sources: research.sources,
    },
  });
  await database
    .update(schema.personalDreamScopes)
    .set({ leaseToken: randomUUID(), availableAt: minute(35), attempts: 1 })
    .where(eq(schema.personalDreamScopes.scopeKey, scopeKey));
  await database.insert(schema.personalDreamInsights).values({
    ...owner,
    scopeKey,
    revision: 1,
    premiseIds,
    evidenceFingerprint: "earlier",
    content: {
      title: "두 조사의 공통점",
      interpretation: "추가 확인이 필요하다.",
      applicationScope: "기업 조사",
      openQuestion: null,
      citations: premiseIds.map((noteId) => ({
        noteId,
        noteRevision: 1,
        sourceIndex: 0,
        excerpt: "조사",
        role: "support" as const,
      })),
    },
    updatedAt: minute(1),
  });
  await finishPersonalTranscriptReview(
    await claim(),
    [{ ...research, id, expectedRevision: 1 }],
    original,
    minute(31)
  );
  expect(await database.select().from(schema.personalNotes)).toMatchObject([
    { id, revision: 2 },
  ]);
  expect(
    await database.select().from(schema.personalDreamInsights)
  ).toMatchObject([{ revision: 2, content: null }]);
  expect(
    await database.select().from(schema.personalDreamScopes)
  ).toMatchObject([
    { leaseToken: null, attempts: 0, lastActivityAt: minute(1) },
  ]);
});
