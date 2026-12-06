import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import { createChatTask } from "@db/services/chat-tasks";
import {
  forgetPersonalNote,
  savePersonalNote,
} from "@db/services/personal-notes";
import {
  loadPersonalReviewContext,
  reviewEvidenceRefs,
} from "@db/services/personal-review-context";
import { registerPersonalReviewScope } from "@db/services/personal-reviews";

const client = new PGlite();
const database = drizzle(client, { schema });
const alice = accessScopeForUser("review-context-alice");
const bob = accessScopeForUser("review-context-bob");
const owner = { namespace: "local", scopeKey: "scope", scope: alice };
const noteId = randomUUID();
const at = (offset: number) => new Date(Date.UTC(2026, 10, 1, 12, 0, offset));
const read = (job = owner) =>
  Database.db.transaction((tx) => loadPersonalReviewContext(tx, job, at(1200)));
const origin = { sessionId: "investor-a", turnId: "query" };
const direct = {
  ...alice,
  namespace: owner.namespace,
  scopeKey: owner.scopeKey,
  ...origin,
  originMessageIds: ["message:original"],
  relatedNoteIds: [],
  question: "Why did the company fall?",
  answers: ["Margins improved and the shares fell after earnings."],
  deliveredAt: at(0),
};

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only the PostgreSQL transport is substituted for a local database.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite exercises the production PostgreSQL queries.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  await database.delete(schema.workspaces);
  const members = [
    [alice, origin.sessionId],
    [bob, "investor-b"],
  ] as const;
  await Promise.all(
    members.map(async ([scope, sessionId]) => {
      await ensureScope(scope);
      await claimSession(scope, sessionId);
      await database.insert(schema.chats).values({
        workspaceId: scope.workspaceId,
        sessionId,
        channel: "channel:eve",
        title: "Investing",
      });
    })
  );
  await registerPersonalReviewScope(
    owner.namespace,
    alice,
    owner.scopeKey,
    origin.sessionId,
    at(-50)
  );
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

it("uses retained turns without notes, within the owned WebChat and deployment, including a later correction", async () => {
  await database.insert(schema.webChatDeliveredTurns).values([
    direct,
    { ...direct, ...bob, sessionId: "investor-b", question: "Bob only" },
    { ...direct, sessionId: "investor-b", question: "Forged reference" },
    { ...direct, namespace: "other", question: "Another deployment" },
    {
      ...direct,
      turnId: "correction",
      originMessageIds: ["message:correction"],
      question: "Please stop looking at price",
      answers: ["Understood."],
      deliveredAt: at(4),
    },
  ]);
  const context = await read();
  expect(context?.turns.map((t) => t.question)).toEqual([
    "Please stop looking at price",
    direct.question,
  ]);
  expect(context?.notes).toEqual([]);
  expect(await read({ ...owner, scopeKey: "unknown" })).toBeNull();
});

it("holds an active user turn, a newer unretained reply or an expired unresolved user turn, then uses only later evidence", async () => {
  await database.insert(schema.webChatDeliveredTurns).values(direct);
  const marker = {
    ...direct,
    turnId: "pending:unknown",
    originMessageIds: [],
    question: "",
    answers: [],
    deliveredAt: at(1100),
  };
  await database.insert(schema.webChatDeliveredTurns).values(marker);
  expect(await read()).toBeNull();
  await database
    .update(schema.webChatDeliveredTurns)
    .set({ turnId: "settled:unknown", deliveredAt: at(10) })
    .where(eq(schema.webChatDeliveredTurns.turnId, marker.turnId));
  expect(await read()).toBeNull();
  await database.insert(schema.webChatDeliveredTurns).values({
    ...direct,
    turnId: "fresh",
    originMessageIds: ["message:fresh"],
    deliveredAt: at(30),
  });
  expect((await read())?.turns.map((t) => t.turnId)).toEqual(["fresh"]);
});

it("compares an actually completed delegated result and holds while a task is in flight or its newer origin was withdrawn", async () => {
  await database.insert(schema.webChatDeliveredTurns).values(direct);
  const task = await createChatTask(alice, {
    chatSessionId: origin.sessionId,
    originMessageId: "original:user",
    originText: direct.question,
    title: "Research",
    revision: 1,
  });
  expect(await read()).toBeNull();
  await database
    .update(schema.chatTasks)
    .set({
      status: "completed",
      finishedAt: at(11),
      result: "The sector fell equally.",
    })
    .where(eq(schema.chatTasks.id, task.id));
  const earlier = await read();
  expect(earlier?.turns[0]?.answers).toEqual(direct.answers);
  expect(earlier?.findings).toEqual([
    {
      id: `task:${task.id}:1`,
      sessionId: origin.sessionId,
      text: "The sector fell equally.",
      deliveredAt: at(11).toISOString(),
    },
  ]);
  await database
    .update(schema.webChatDeliveredTurns)
    .set({ turnId: `task:${task.id}:1`, answers: [], deliveredAt: at(11) })
    .where(eq(schema.webChatDeliveredTurns.turnId, origin.turnId));
  expect((await read())?.turns[0]?.answers).toEqual([
    "The sector fell equally.",
  ]);
  await database
    .update(schema.chatTasks)
    .set({ originMessageId: "missing:user" })
    .where(eq(schema.chatTasks.id, task.id));
  expect(await read()).toBeNull();
});

it("retires history after a forgotten note and keeps a proposal visible across daily waits", async () => {
  await database.insert(schema.webChatDeliveredTurns).values(direct);
  await savePersonalNote(
    alice,
    owner.scopeKey,
    {
      id: noteId,
      expectedRevision: 0,
      title: "Price reaction",
      body: "Earnings were favorable.",
      sources: [
        {
          kind: "user_message",
          sessionId: origin.sessionId,
          sourceId: "message:original",
          observedAt: at(0).toISOString(),
          text: direct.question,
        },
      ],
    },
    "save-note"
  );
  const ctx = await read();
  expect(ctx?.notes.map((n) => n.id)).toEqual([noteId]);
  if (!ctx) throw new Error("Expected reviewable conversation");
  const evidenceRefs = reviewEvidenceRefs(ctx);
  const proposed = {
    action: "investigate" as const,
    origin,
    reason: "Unclear cause",
    question: "Which part was specific?",
    method: "Compare peers",
    stopCondition: "Same-day returns compared",
  };
  const baseline = {
    ...alice,
    namespace: owner.namespace,
    scopeKey: owner.scopeKey,
    reason: "periodic" as const,
    evidenceRefs,
  };
  await database.insert(schema.personalReviewRuns).values([
    { ...baseline, decision: proposed, dueAt: at(0), reviewedAt: at(0) },
    ...Array.from({ length: 10 }, (_, i) => ({
      ...baseline,
      decision: {
        action: "wait" as const,
        origin,
        reason: "Already proposed",
        condition: "Different source",
      },
      dueAt: at(i + 1),
      reviewedAt: at(i + 1),
    })),
  ]);
  expect((await read())?.previous).toContainEqual(proposed);
  await forgetPersonalNote(
    alice,
    owner.scopeKey,
    { id: noteId, expectedRevision: 1 },
    "forget-note"
  );
  expect(await read()).toBeNull();
});

it("compares a previously published finding and excludes dreaming cues based on a superseded note revision", async () => {
  const receiptId = "20261101000001";
  const header = {
    receiptId,
    issuer: "Company",
    title: "Sales contract",
    publishedAt: at(1).toISOString(),
    url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261101000001",
  };
  const query = {
    kind: "user_message" as const,
    sessionId: origin.sessionId,
    sourceId: "message:original",
    observedAt: at(0).toISOString(),
    text: direct.question,
  };
  const account = { ...alice, scopeKey: owner.scopeKey };
  const company = { ...account, namespace: owner.namespace };
  await database
    .insert(schema.webChatDeliveredTurns)
    .values({ ...direct, relatedNoteIds: [noteId] });
  await savePersonalNote(
    alice,
    owner.scopeKey,
    {
      id: noteId,
      expectedRevision: 0,
      title: "Market reaction",
      body: "Could the contract explain the move?",
      sources: [query],
    },
    "initial"
  );
  await database
    .insert(schema.filingMemoryScopes)
    .values({ ...company, enrolledAt: at(0) });
  await database.insert(schema.dartFilings).values({
    namespace: owner.namespace,
    receiptId,
    header,
    publishedAt: at(1),
    state: "matched",
    availableAt: at(1),
  });
  const [filing] = await database
    .insert(schema.filingReviews)
    .values({
      ...company,
      receiptId,
      noteId,
      noteRevision: 1,
      basisRevision: 1,
      basisUpdatedAt: at(0),
      publishedAt: at(1),
      digest: receiptId,
      state: "applied",
      availableAt: at(1),
    })
    .returning();
  if (!filing) throw new Error("Expected filing review");
  await database.insert(schema.webChatFindings).values({
    ...company,
    id: filing.id,
    sessionId: origin.sessionId,
    noteId,
    noteRevision: 1,
    receiptId,
    materialKey: receiptId,
    comparedToId: "initial",
    comparisonFingerprint: "fixture",
    originMessageId: "original:user",
    originText: direct.question,
    title: "Supply contract",
    text: "The award predated the reaction.",
    sourceLabel: "Filing",
    sources: [],
    createdAt: at(2),
  });
  await database
    .insert(schema.personalDreamScopes)
    .values({ ...company, lastActivityAt: at(0), availableAt: at(0) })
    .onConflictDoNothing();
  const dreamId = randomUUID();
  await database.insert(schema.personalDreamInsights).values({
    ...account,
    id: dreamId,
    revision: 1,
    premiseIds: [noteId],
    evidenceFingerprint: "fixture",
    updatedAt: at(1),
    content: {
      title: "Commercial interest",
      interpretation: "Company-specific cause is uncertain.",
      applicationScope: "Only this period.",
      openQuestion: "Was this already expected?",
      citations: [
        {
          noteId,
          noteRevision: 1,
          sourceIndex: 0,
          excerpt: direct.question,
          role: "support",
        },
      ],
    },
  });
  const ctx = await read();
  expect(ctx?.findings[0]).toMatchObject({
    id: `finding:${filing.id}`,
    text: "The award predated the reaction.",
  });
  expect(ctx?.dreams[0]?.id).toBe(dreamId);
  await database
    .update(schema.personalNotes)
    .set({ revision: 2 })
    .where(eq(schema.personalNotes.id, noteId));
  expect((await read())?.dreams).toEqual([]);
});

it("recognizes a delegated task's retained origin on another discovery page", async () => {
  const later = {
    ...direct,
    turnId: "later",
    originMessageIds: ["message:next"],
    deliveredAt: at(10),
  };
  await database.insert(schema.webChatDeliveredTurns).values([direct, later]);
  const task = await createChatTask(alice, {
    chatSessionId: origin.sessionId,
    originMessageId: "next:user",
    originText: later.question,
    title: "Later task",
    revision: 1,
  });
  await database
    .update(schema.chatTasks)
    .set({
      status: "completed",
      finishedAt: at(12),
      result: "The new filing is available.",
    })
    .where(eq(schema.chatTasks.id, task.id));
  const batch = () =>
    Database.db.transaction((tx) =>
      loadPersonalReviewContext(tx, owner, at(30), { batch: [origin] })
    );
  expect((await batch())?.turns.map((t) => t.turnId)).toEqual([origin.turnId]);
  await database
    .delete(schema.webChatDeliveredTurns)
    .where(eq(schema.webChatDeliveredTurns.turnId, later.turnId));
  expect((await batch())?.turns).toEqual([]);
});
