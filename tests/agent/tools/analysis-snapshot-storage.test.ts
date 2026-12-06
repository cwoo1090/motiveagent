import { randomUUID } from "node:crypto";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import { readTaskAnalysisForHandoff } from "@db/services/analysis-snapshots";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import {
  listAnalysisSnapshots,
  readAnalysisSnapshot,
  saveAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";
import { toolContextFor } from "@tests/helpers/tool-context";

const client = new PGlite();
const database = drizzle(client, { schema });
const alice = { userId: "alice", workspaceId: "workspace-a" };
const bob = { userId: "bob", workspaceId: "workspace-b" };
const source = {
  url: "https://issuer.example.com/releases/quarter",
  title: "Reported quarter",
  retrievedAt: "2026-10-05T09:22:00Z",
};
const data = {
  id: "ds_prices",
  filename: "ds_prices.json",
  content: '[["day","close"],["2026-10-01","019.83"]]\n',
  source,
};
const calc = {
  code: "print(5 / 20)",
  sources: [
    { url: source.url, passage: "Operating profit was 5 on revenues of 20." },
  ],
  result: 0.25,
  files: [data],
};

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: The test uses the production Drizzle schema and queries with the PGlite driver.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite runs the same PostgreSQL schema and queries.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  await ensureScope(alice);
  await ensureScope(bob);
}, 30_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

async function research(chatSessionId: string, scope = alice) {
  const id = randomUUID();
  const workerSessionId = randomUUID();
  await claimSession(scope, chatSessionId);
  await database.insert(schema.chatTasks).values({
    id,
    workspaceId: scope.workspaceId,
    createdByUserId: scope.userId,
    chatSessionId,
    revision: 0,
    workerSessionId,
    originMessageId: randomUUID(),
    originText: "question",
    title: "Original analysis",
  });
  const user = {
    principalType: "user" as const,
    principalId: scope.userId,
    authenticator: "chat-task-worker",
    attributes: {
      workspaceId: scope.workspaceId,
      chatTaskId: id,
      chatTaskRevision: "0",
    },
  };
  return toolContextFor({
    sessionId: workerSessionId,
    auth: { current: user, initiator: user },
    channel: { kind: "channel:chat-task", metadata: {} },
  });
}

it("reuses the stored original table only from the requesting Telegram chat's delivered worker result", async () => {
  const owner = accessScopeForUser("telegram:120");
  const other = accessScopeForUser("telegram:121");
  await ensureScope(owner);
  await ensureScope(other);
  const chat = "telegram-public-table";
  const first = await research(chat, owner);
  const saved = await saveAnalysisSnapshot(first, calc);
  const current = await readAnalysisSnapshot(first, saved.id);
  if (!current) throw new Error("Expected the worker's own snapshot.");
  const next = await research(chat, owner);
  expect(await readAnalysisSnapshot(next, saved.id)).toBeNull();
  await database
    .update(schema.chatTasks)
    .set({ status: "completed", finishedAt: new Date() })
    .where(eq(schema.chatTasks.id, current.taskId));
  await database.insert(schema.telegramTaskDeliveries).values({
    taskId: current.taskId,
    revision: 0,
    chatId: "120",
    topicId: 0,
    messageId: 12,
    acknowledgement: "이전 계산",
    dispatch: { prompt: "다시 계산", calculationOnly: true },
    phase: "result",
    state: "pending",
    ackMessageIds: [13],
  });
  expect(await readAnalysisSnapshot(next, saved.id)).toBeNull();
  expect(
    (await listAnalysisSnapshots(next, { taskId: current.taskId })).items
  ).toHaveLength(0);
  expect(
    await readTaskAnalysisForHandoff(owner, chat, current.taskId)
  ).toBeNull();
  await database
    .update(schema.telegramTaskDeliveries)
    .set({ state: "confirmed", resultMessageIds: [14] })
    .where(eq(schema.telegramTaskDeliveries.taskId, current.taskId));
  expect(await readAnalysisSnapshot(next, saved.id)).toMatchObject({
    files: [{ content: data.content }],
    result: calc.result,
  });
  expect(
    (await listAnalysisSnapshots(next, { taskId: current.taskId })).items
  ).toHaveLength(1);
  expect(
    await readTaskAnalysisForHandoff(owner, chat, current.taskId)
  ).toMatchObject({ id: saved.id });
  const foreign = await research("other-telegram-chat", other);
  expect(await readAnalysisSnapshot(foreign, saved.id)).toBeNull();
  const newSession = await research("reset-telegram-chat", owner);
  expect(await readAnalysisSnapshot(newSession, saved.id)).toBeNull();
});
it("hands off only one calculation of the completed revision to its own chat without loading input files", async () => {
  const chatSessionId = "handoff-chat";
  const worker = await research(chatSessionId);
  const first = await saveAnalysisSnapshot(worker, calc);
  const active = await readAnalysisSnapshot(worker, first.id);
  if (!active) throw new Error("Missing analysis fixture");
  const taskId = active.taskId;
  const task = eq(schema.chatTasks.id, taskId);
  const read = () => readTaskAnalysisForHandoff(alice, chatSessionId, taskId);
  expect(await read()).toBeNull();
  await database
    .update(schema.chatTasks)
    .set({ status: "completed", finishedAt: new Date() })
    .where(task);
  const metadata = await read();
  expect(metadata).toMatchObject({
    id: first.id,
    taskId,
    revision: 0,
    code: calc.code,
    result: calc.result,
    sources: calc.sources,
  });
  expect(metadata?.files).toEqual([
    { id: data.id, filename: data.filename, source },
  ]);
  expect(
    await readTaskAnalysisForHandoff(alice, "other-chat", taskId)
  ).toBeNull();
  expect(
    await readTaskAnalysisForHandoff(
      { ...alice, userId: bob.userId },
      chatSessionId,
      taskId
    )
  ).toBeNull();
  expect(
    await readTaskAnalysisForHandoff(
      { ...alice, workspaceId: bob.workspaceId },
      chatSessionId,
      taskId
    )
  ).toBeNull();
  await database.update(schema.chatTasks).set({ revision: 1 }).where(task);
  expect(await read()).toBeNull();
  await database
    .update(schema.chatTasks)
    .set({ revision: 0, workerSessionId: randomUUID() })
    .where(task);
  expect(await read()).toBeNull();
  await database
    .update(schema.chatTasks)
    .set({
      workerSessionId: worker.session.id,
      status: "running",
      finishedAt: null,
    })
    .where(task);
  await saveAnalysisSnapshot(
    { ...worker, callId: "second-calculation" },
    { ...calc, code: "print(7)", result: 7 }
  );
  await database
    .update(schema.chatTasks)
    .set({ status: "completed", finishedAt: new Date() })
    .where(task);
  expect(await read()).toBeNull();
});

it("stores one immutable UTF-8 input and the originally returned result across retries and subsequent workers", async () => {
  const original = await research("market-chat");
  const first = await saveAnalysisSnapshot(original, calc);
  expect(await saveAnalysisSnapshot(original, { ...calc, result: 99 })).toEqual(
    first
  );
  const followUp = await research("market-chat");
  expect(await readAnalysisSnapshot(followUp, first.id)).toMatchObject(calc);
  const reused = await saveAnalysisSnapshot(followUp, {
    ...calc,
    code: "print(None)",
    result: null,
  });
  const stored = await database
    .select()
    .from(schema.analysisFiles)
    .where(eq(schema.analysisFiles.chatSessionId, "market-chat"));
  expect(stored).toHaveLength(1);
  expect(stored[0]?.content).toBe(data.content);
  const page = await listAnalysisSnapshots(followUp, { limit: 1 });
  expect(page.nextCursor).toBe(reused.id);
  expect(page.items[0]?.files).toEqual([
    { id: data.id, filename: data.filename, source },
  ]);
  expect(page.items[0]).not.toHaveProperty("code");
  expect(
    await listAnalysisSnapshots(followUp, { before: reused.id, limit: 1 })
  ).toMatchObject({ items: [{ id: first.id }], nextCursor: null });
  expect(await readAnalysisSnapshot(followUp, reused.id)).toMatchObject({
    code: "print(None)",
    result: null,
  });
  await database
    .delete(schema.agentSessions)
    .where(eq(schema.agentSessions.sessionId, "market-chat"));
  expect(
    await database
      .select()
      .from(schema.analysisFiles)
      .where(eq(schema.analysisFiles.chatSessionId, "market-chat"))
  ).toHaveLength(0);
});

it("scopes reads, listings, writes and cursors to the registered worker, active revision and parent owner", async () => {
  const worker = await research("first-chat");
  const saved = await saveAnalysisSnapshot(worker, { ...calc, files: [] });
  const sameUserOtherChat = await research("another-chat");
  const otherMember = await research("different-owner-chat", bob);
  const wrongWorker = {
    ...worker,
    session: { ...worker.session, id: otherMember.session.id },
  };
  await Promise.all(
    [sameUserOtherChat, otherMember, wrongWorker].map(async (ctx) => {
      expect(await readAnalysisSnapshot(ctx, saved.id)).toBeNull();
      expect(await listAnalysisSnapshots(ctx, { before: saved.id })).toEqual({
        items: [],
        nextCursor: null,
      });
    })
  );
  await expect(saveAnalysisSnapshot(wrongWorker, calc)).rejects.toThrow(
    "not active"
  );
  await database
    .update(schema.chatTasks)
    .set({ revision: 1 })
    .where(eq(schema.chatTasks.workerSessionId, worker.session.id));
  expect(await readAnalysisSnapshot(worker, saved.id)).toBeNull();
  await expect(saveAnalysisSnapshot(worker, calc)).rejects.toThrow(
    "not active"
  );
});
