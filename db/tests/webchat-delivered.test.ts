import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import type * as Environment from "@shared/environment";
import * as schema from "@db/schema";
import type { ChatTaskMemoryHandoff } from "@shared/personal-memory/schema";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { createChatTask, finishChatTask } from "@db/services/chat-tasks";
import { registerFilingMemoryScope } from "@db/services/filing-reviews";
import { registerPersonalReviewScope } from "@db/services/personal-reviews";
import {
  forgetPersonalNote,
  savePersonalNote,
} from "@db/services/personal-notes";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import {
  readWebChatDeliveredContext,
  markWebChatTurnPending,
  settleWebChatTurnWithoutAnswer,
  recordWebChatDeliveredTurns,
  eraseWebChatDeliveredForNote,
} from "@db/services/webchat-delivered";

const pilots = vi.hoisted(() => ({ dart: "1", review: "0" }));
vi.mock("@shared/environment", async (importOriginal) => {
  const actual = await importOriginal<typeof Environment>();
  return {
    ...actual,
    env: {
      ...actual.env,
      get MOTIVE_DART_RESEARCH() {
        return pilots.dart;
      },
      get MOTIVE_PROACTIVE_REVIEW() {
        return pilots.review;
      },
    },
  };
});
const client = new PGlite();
const database = drizzle(client, { schema });
const alice = accessScopeForUser("better-auth:context-alice"),
  bob = accessScopeForUser("better-auth:context-bob");
const namespace = "test",
  key = "private-key",
  sourceId = "message:initial";
const noteId = randomUUID();
let epoch: number;
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: PGlite exercises the production schema and SQL with a local driver.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the PostgreSQL transport is substituted.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  pilots.dart = "1";
  pilots.review = "0";
  epoch = Date.now() - 100_000;
  await database.delete(schema.workspaces);
  await ensureScope(alice);
  await ensureScope(bob);
  await claimSession(alice, "origin");
  await claimSession(alice, "secondary");
  await claimSession(bob, "foreign");
  await registerFilingMemoryScope(namespace, alice, key, "origin");
  await registerFilingMemoryScope(namespace, bob, key, "foreign");
});

it("retains WebChat and task receipts for review alone, and only new receipts reset the clock", async () => {
  pilots.dart = "0";
  pilots.review = "1";
  await database.delete(schema.filingMemoryScopes);
  await database.insert(schema.chats).values({
    sessionId: "origin",
    workspaceId: alice.workspaceId,
    channel: "channel:eve",
    title: "Investment",
  });
  await registerPersonalReviewScope(
    namespace,
    alice,
    key,
    "origin",
    new Date(epoch)
  );
  const initial = row("initial", 1);
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [initial]);
  // A redelivery cannot advance the quiet period, even with a different
  // callback timestamp. Neither can an unenrolled deployment or another user.
  const replay = { ...initial, deliveredAt: new Date(epoch + 10_000) };
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [replay]);
  await recordWebChatDeliveredTurns("preview", alice, key, "origin", [
    row("wrong-env", 20),
  ]);
  await recordWebChatDeliveredTurns(namespace, bob, key, "origin", [
    row("wrong-owner", 30),
  ]);
  expect(
    await database.select().from(schema.personalReviewScopes)
  ).toMatchObject([
    {
      lastActivityAt: initial.deliveredAt,
      dueAt: new Date(initial.deliveredAt.getTime() + 30 * 60_000),
    },
  ]);
  const handoff: ChatTaskMemoryHandoff = {
    query: "Compare returns",
    userSource: {
      kind: "user_message",
      sessionId: "origin",
      sourceId,
      observedAt: initial.deliveredAt.toISOString(),
      text: initial.question,
    },
    selection: { scopeKey: key, notes: [] },
  };
  const task = await createChatTask(alice, {
    chatSessionId: "origin",
    originMessageId: "initial:user",
    originText: initial.question,
    title: "Returns",
    revision: 1,
    memoryHandoff: handoff,
  });
  await claimSession(alice, "worker");
  await finishChatTask(
    task.id,
    1,
    "completed",
    "The peer comparison is already shown.",
    null,
    { scope: alice, sessionId: "worker" }
  );
  const receipts = await database.select().from(schema.webChatDeliveredTurns);
  expect(receipts).toHaveLength(2);
  const result = receipts.find((item) => item.turnId === `task:${task.id}:1`);
  expect(result).toMatchObject({
    namespace,
    sessionId: "origin",
    originMessageIds: [sourceId],
  });
  expect(
    await database.select().from(schema.personalReviewScopes)
  ).toMatchObject([
    {
      lastActivityAt: result?.deliveredAt,
    },
  ]);
  expect(await database.select().from(schema.filingMemoryScopes)).toEqual([]);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

function row(id: string, index: number, linked = false) {
  return {
    turnId: id,
    originMessageIds: [`message:${id}`],
    relatedNoteIds: linked ? [noteId] : [],
    question: `Question ${id}`,
    answers: [`Answer ${id}`],
    deliveredAt: new Date(epoch + index * 1000),
  };
}
const read = (scope = alice, k = key) =>
  Database.db.transaction((tx) =>
    readWebChatDeliveredContext(
      tx,
      scope,
      k,
      namespace,
      "origin",
      sourceId,
      noteId
    )
  );

it("requires an original or associated answer, includes verified linked replies from a second thread and excludes other owners", async () => {
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [
    row("unrelated", 2),
  ]);
  expect(await read()).toEqual([]);
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [
    row("initial", 1),
  ]);
  await recordWebChatDeliveredTurns(namespace, alice, key, "secondary", [
    row("linked", 3, true),
    row("separate", 4),
  ]);
  await recordWebChatDeliveredTurns(namespace, bob, key, "origin", [
    row("forged", 8, true),
  ]);
  await recordWebChatDeliveredTurns(namespace, bob, key, "foreign", [
    row("bob", 5, true),
  ]);
  expect((await read())?.map((m) => [m.text, m.related])).toEqual([
    ["Answer initial", true],
    ["Answer unrelated", false],
    ["Answer linked", true],
  ]);
  expect(await read(alice, "another-deployment")).toEqual([]);
  const origins = await database
    .select()
    .from(schema.webChatDeliveredTurns)
    .where(
      and(
        eq(schema.webChatDeliveredTurns.userId, alice.userId),
        eq(schema.webChatDeliveredTurns.sessionId, "origin")
      )
    );
  expect(origins).toHaveLength(2);
  const barrier = row("protected", 6);
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [
    { ...barrier, question: "", answers: [] },
  ]);
  expect(await read()).toBeNull();
  await recordWebChatDeliveredTurns(namespace, alice, key, "secondary", [
    row("later", 7, true),
  ]);
  expect((await read())?.at(-1)?.text).toBe("Answer later");
  await Database.db.transaction((tx) =>
    eraseWebChatDeliveredForNote(tx, alice, key, noteId, [
      { sessionId: "origin", sourceId },
    ])
  );
  expect(
    await database
      .select()
      .from(schema.webChatDeliveredTurns)
      .where(eq(schema.webChatDeliveredTurns.turnId, "initial"))
  ).toHaveLength(0);
});

it("finds the visibly completed worker answer in a linked second chat even without a new publicly citable source", async () => {
  const handoff: ChatTaskMemoryHandoff = {
    query: "Equipment order",
    userSource: {
      kind: "user_message",
      sessionId: "secondary",
      sourceId: "message:work",
      text: "Revisit orders",
      observedAt: new Date(epoch).toISOString(),
    },
    selection: { scopeKey: key, notes: [{ id: noteId, revision: 1 }] },
  };
  const task = await createChatTask(alice, {
    chatSessionId: "secondary",
    originMessageId: "work:user",
    originText: "Revisit orders",
    title: "Order check",
    revision: 1,
    memoryHandoff: handoff,
  });
  await claimSession(alice, "worker");
  await finishChatTask(
    task.id,
    1,
    "completed",
    "Confirmed order already reported.",
    null,
    { scope: alice, sessionId: "worker" }
  );
  expect(await read()).toEqual([
    expect.objectContaining({
      id: `task:${task.id}:1`,
      text: "Confirmed order already reported.",
      related: true,
    }),
  ]);
});

it("requires a unique memory namespace and matching Telegram enrollment before marking a turn", async () => {
  pilots.review = "1";
  const investor = accessScopeForUser("telegram:123456");
  const sessionId = "telegram-recall";
  await ensureScope(investor);
  await claimSession(investor, sessionId);
  await registerFilingMemoryScope(namespace, investor, key, sessionId);
  const enroll = (name: string) =>
    database
      .insert(schema.webChatPilotEnrollments)
      .values({ ...investor, namespace: name, enrolledAt: new Date() });
  const mark = (turn: string) =>
    markWebChatTurnPending(namespace, investor, key, sessionId, turn);

  await enroll("preview");
  await mark("wrong-enrollment");
  await enroll(namespace);
  await mark("eligible");
  await database.insert(schema.chats).values({
    sessionId,
    workspaceId: investor.workspaceId,
    channel: "channel:telegram",
    title: "Research",
  });
  await registerPersonalReviewScope("preview", investor, key, sessionId);
  await mark("ambiguous");
  expect(
    await database
      .select({ turn: schema.webChatDeliveredTurns.turnId })
      .from(schema.webChatDeliveredTurns)
  ).toEqual([{ turn: "pending:eligible" }]);
});

it("blocks publication during any enrolled user's active turn, and clears or replaces only its matching marker", async () => {
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [
    row("initial", 1),
  ]);
  await markWebChatTurnPending(
    namespace,
    alice,
    key,
    "secondary",
    "pending-query"
  );
  await markWebChatTurnPending(
    namespace,
    alice,
    key,
    "secondary",
    "pending-query"
  );
  await markWebChatTurnPending(namespace, alice, key, "origin", "concurrent");
  expect(await read()).toBeNull();
  await settleWebChatTurnWithoutAnswer(alice, "secondary", "pending-query");
  await markWebChatTurnPending(
    namespace,
    alice,
    key,
    "secondary",
    "pending-query"
  );
  expect(await read()).toBeNull();
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [
    row("concurrent", 6, true),
  ]);
  expect((await read())?.at(-1)).toMatchObject({
    text: "Answer concurrent",
    related: true,
  });
  await markWebChatTurnPending(namespace, bob, key, "foreign", "private");
  expect((await read())?.at(-1)?.text).toBe("Answer concurrent");
});

it("retains an active legacy source through an unrelated newer cutoff, prunes surrounding history and never recreates a withdrawn source", async () => {
  const original = row("initial", 1);
  await database.insert(schema.chats).values({
    sessionId: "origin",
    workspaceId: alice.workspaceId,
    channel: "channel:eve",
    title: "Orders",
  });
  await registerPersonalReviewScope(namespace, alice, key, "origin");
  await savePersonalNote(
    alice,
    key,
    {
      id: noteId,
      expectedRevision: 0,
      title: "Orders",
      body: "Track signed orders.",
      sources: [
        {
          kind: "user_message",
          sessionId: "origin",
          sourceId,
          text: original.question,
          observedAt: original.deliveredAt.toISOString(),
        },
      ],
    },
    "create"
  );
  expect(original.deliveredAt.getTime()).toBeLessThan(Date.now());
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [
    original,
  ]);
  expect((await read())?.at(0)?.text).toBe("Answer initial");
  const future = Date.now() + 1_000;
  const ordinary = Array.from({ length: 32 }, (_, i) => ({
    ...row(`n${String(i)}`, i),
    deliveredAt: new Date(future + i),
  }));
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", ordinary);
  expect(
    await database
      .select({ id: schema.webChatDeliveredTurns.turnId })
      .from(schema.webChatDeliveredTurns)
  ).toHaveLength(33);
  await database.insert(schema.personalReviewedTurns).values(
    ordinary.map((r) => ({
      ...alice,
      namespace,
      scopeKey: key,
      sessionId: "origin",
      turnId: r.turnId,
      reviewedAt: new Date(),
    }))
  );
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", ordinary);
  const kept = await database
    .select({ id: schema.webChatDeliveredTurns.turnId })
    .from(schema.webChatDeliveredTurns);
  expect(kept).toHaveLength(25);
  expect(kept).toContainEqual({ id: "initial" });
  await database.insert(schema.personalReviewRuns).values({
    ...alice,
    namespace,
    scopeKey: key,
    reason: "quiet",
    dueAt: new Date(),
    reviewedAt: new Date(),
    decision: {
      action: "wait",
      origin: { sessionId: "origin", turnId: "initial" },
      reason: "Orders remain unconfirmed.",
      condition: "A dated source is available.",
    },
    evidenceRefs: {
      turns: [
        { sessionId: "origin", turnId: "initial", sourceIds: [sourceId] },
      ],
      notes: [{ id: noteId, revision: 1 }],
      dreams: [],
      deliveries: [],
    },
  });
  await forgetPersonalNote(
    alice,
    key,
    { id: noteId, expectedRevision: 1 },
    "withdraw"
  );
  await recordWebChatDeliveredTurns(namespace, alice, key, "origin", [
    original,
  ]);
  expect(await read()).toEqual([]);
  expect(await database.select().from(schema.personalReviewRuns)).toEqual([]);
});
