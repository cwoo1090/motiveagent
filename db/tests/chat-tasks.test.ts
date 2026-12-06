import {
  registerComparisonImage,
  claimComparisonRender,
  loadComparisonPng,
  finishComparisonRender,
} from "@db/services/comparison-images";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  cancelChatTask,
  createChatTask,
  failChatTaskDispatch,
  finishChatTask,
  hasCompletedChatTaskChart,
  hasDispatchedChatTask,
  listChatTasks,
  recentChatTaskContext,
  getChatTaskContext,
  reviseChatTask,
  setChatTaskSession,
} from "@db/services/chat-tasks";
import {
  readResearchTaskNote,
  recallResearchTaskNotes,
} from "@db/services/chat-task-memory";
import {
  forgetPersonalNote,
  savePersonalNote,
} from "@db/services/personal-notes";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";

const client = new PGlite();
const database = drizzle(client, { schema });
const scope = { userId: "alice", workspaceId: "workspace-a" };

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only the driver changes; the test uses the production schema and queries.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The services use the same Drizzle query builder with PGlite.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
  await ensureScope(scope);
}, 20_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

it("recognizes only a dispatched, viable task for the same user, workspace, session, message and revision", async () => {
  const sessionId = "chat-a";
  const revision = 1;
  await claimSession(scope, sessionId);
  const cases = [
    { status: "running", worker: null, expected: false },
    { status: "running", worker: "worker-a", expected: true },
    { status: "completed", worker: null, expected: false },
    { status: "completed", worker: "worker-b", expected: true },
    { status: "failed", worker: "worker-c", expected: false },
    { status: "cancelled", worker: "worker-d", expected: false },
  ] as const;
  await database.insert(schema.chatTasks).values(
    cases.map(({ status, worker }) => ({
      chatSessionId: sessionId,
      originMessageId: `${status}:${worker ?? "undispatched"}`,
      originText: "Compare the two companies",
      title: "Company comparison",
      workspaceId: scope.workspaceId,
      createdByUserId: scope.userId,
      revision,
      workerSessionId: worker,
      status,
      finishedAt: status === "running" ? null : new Date(),
    }))
  );
  await Promise.all(
    cases.map(async ({ status, worker, expected }) => {
      const origin = `${status}:${worker ?? "undispatched"}`;
      expect(
        await hasDispatchedChatTask(scope, sessionId, origin, revision)
      ).toBe(expected);
    })
  );

  const origin = "running:worker-a";
  const mismatches: Parameters<typeof hasDispatchedChatTask>[] = [
    [{ ...scope, userId: "bob" }, sessionId, origin, revision],
    [{ ...scope, workspaceId: "workspace-b" }, sessionId, origin, revision],
    [scope, "other-chat", origin, revision],
    [scope, sessionId, "different-message", revision],
    [scope, sessionId, origin, revision + 1],
  ];
  await Promise.all(
    mismatches.map(async (args) => {
      expect(await hasDispatchedChatTask(...args)).toBe(false);
    })
  );
});

it("reuses each assignment on replay and delivers, revises and cancels siblings independently", async () => {
  const chatSessionId = "independent-chat";
  await claimSession(scope, chatSessionId);
  const input = {
    chatSessionId,
    originMessageId: "two:user",
    originText: "Review both companies separately",
    title: "First",
    revision: 1,
  };
  const first = { ...input, taskKey: "first" };
  const second = { ...input, taskKey: "second", title: "Second" };
  const [a, b, replay] = await Promise.all([
    createChatTask(scope, first),
    createChatTask(scope, second),
    createChatTask(scope, first),
  ]);
  expect(a.id).not.toBe(b.id);
  expect(replay.id).toBe(a.id);
  expect(a.originMessageId).toBe(input.originMessageId);
  expect(b.originMessageId).toBe(input.originMessageId);

  expect(await setChatTaskSession(a.id, "worker-a")).toBe("running");
  expect(await setChatTaskSession(a.id, "worker-a")).toBe("running");
  expect(await setChatTaskSession(a.id, "other-worker")).toBeUndefined();
  await failChatTaskDispatch(a.id, 1);
  expect(
    await hasDispatchedChatTask(scope, chatSessionId, input.originMessageId, 1)
  ).toBe(true);

  await setChatTaskSession(b.id, "worker-b");
  await finishChatTask(b.id, 1, "completed", "Second is ready");
  expect(await listChatTasks(scope, chatSessionId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: a.id,
        originMessageId: input.originMessageId,
        taskKey: "first",
        status: "running",
        result: null,
      }),
      expect.objectContaining({
        id: b.id,
        originMessageId: input.originMessageId,
        taskKey: "second",
        status: "completed",
        result: "Second is ready",
      }),
    ])
  );
  expect(await reviseChatTask(scope, chatSessionId, a.id, 2)).toMatchObject({
    id: a.id,
    revision: 2,
  });
  expect(
    await setChatTaskSession(a.id, "worker-a", { revision: 1 })
  ).toBeUndefined();
  await finishChatTask(a.id, 1, "completed", "Stale first answer");
  expect(await cancelChatTask(scope, b.id, chatSessionId)).toBeUndefined();
  expect(await cancelChatTask(scope, a.id, "another-chat")).toBeUndefined();
  expect(await cancelChatTask(scope, a.id, chatSessionId)).toBe(a.id);
  const cancelledAt = (await createChatTask(scope, first)).finishedAt;
  expect(cancelledAt).toBeInstanceOf(Date);
  expect(await cancelChatTask(scope, a.id, chatSessionId)).toBe(a.id);
  await finishChatTask(a.id, 2, "completed", "Late first answer");
  expect(await createChatTask(scope, first)).toMatchObject({
    status: "cancelled",
    result: null,
    finishedAt: cancelledAt,
  });
});

it("only accepts the current worker owner and binds an early completion before admission returns", async () => {
  const chatSessionId = "fast-task";
  await claimSession(scope, chatSessionId);
  const observedAt = new Date().toISOString();
  const snapshot = {
    kind: "tool_result" as const,
    toolName: "web_fetch",
    url: "https://issuer.example/report",
    sessionId: "valid-worker",
    sourceId: "call:release",
    text: "A signed purchase order.",
    observedAt,
  };
  const input = {
    chatSessionId,
    originMessageId: "fast:user",
    originText: "Review the filing",
    title: "Review",
    revision: 1,
    memoryHandoff: {
      query: "Review the filing",
      userSource: {
        kind: "user_message" as const,
        sessionId: chatSessionId,
        sourceId: "message:fast",
        text: "Review the filing",
        observedAt,
      },
      selection: {
        scopeKey: "notes",
        notes: [{ id: randomUUID(), revision: 2 }],
      },
    },
  };
  const chartId = randomUUID();
  await client.query(
    "insert into price_charts (id, workspace_id, created_by_user_id, snapshot) values ($1, $2, $3, '{}'::jsonb)",
    [chartId, scope.workspaceId, scope.userId]
  );
  const task = await createChatTask(scope, input);
  await finishChatTask(task.id, 1, "completed", "Wrong owner", null, {
    scope: { ...scope, userId: "other" },
    sessionId: "wrong-worker",
  });
  await finishChatTask(task.id, 0, "completed", "Stale revision", null, {
    scope,
    sessionId: "stale-worker",
  });
  await finishChatTask(task.id, 1, "completed", "Confirmed", null, {
    scope,
    sessionId: "valid-worker",
    chartId,
    completedSources: [snapshot],
  });
  // The published result and its outbox survive a process stop before the next tick.
  expect(await createChatTask(scope, input)).toMatchObject({
    chartId,
    memoryHandoff: { completedSources: [snapshot] },
  });
  await finishChatTask(
    task.id,
    1,
    "completed",
    "Replay cannot replace this answer",
    null,
    {
      scope,
      sessionId: "valid-worker",
      completedSources: [],
    }
  );
  expect(
    (await createChatTask(scope, input)).memoryHandoff?.completedSources
  ).toEqual([snapshot]);
  expect(await setChatTaskSession(task.id, "wrong-worker")).toBeUndefined();
  expect(await setChatTaskSession(task.id, "valid-worker")).toBe("completed");
  expect(await getChatTaskContext(scope, chatSessionId, task.id)).toMatchObject(
    {
      status: "completed",
      result: "Confirmed",
    }
  );
});

it("attaches a chart only to its owner's current revision and preserves the first completion", async () => {
  const chatSessionId = "charted-chat";
  const otherUser = { ...scope, userId: "bob" };
  const otherWorkspace = { ...scope, workspaceId: "workspace-b" };
  await Promise.all([ensureScope(otherUser), ensureScope(otherWorkspace)]);
  await claimSession(scope, chatSessionId);
  const task = await createChatTask(scope, {
    chatSessionId,
    originMessageId: "charted:user",
    originText: "차트로 확인해 줘",
    title: "가격 반응",
    revision: 3,
  });
  const own = randomUUID();
  const wrongUser = randomUUID();
  const wrongWorkspace = randomUUID();
  const charts = [
    { ...scope, id: own },
    { ...otherUser, id: wrongUser },
    { ...otherWorkspace, id: wrongWorkspace },
  ];
  await Promise.all(
    charts.map(({ id, workspaceId, userId }) =>
      client.query(
        "insert into price_charts (id, workspace_id, created_by_user_id, snapshot) values ($1, $2, $3, '{}'::jsonb)",
        [id, workspaceId, userId]
      )
    )
  );
  const worker = { scope, sessionId: "charted-worker" };
  await finishChatTask(task.id, 2, "completed", "Stale", null, {
    ...worker,
    chartId: own,
  });
  await finishChatTask(task.id, 3, "completed", "Wrong user", null, {
    ...worker,
    chartId: wrongUser,
  });
  await finishChatTask(task.id, 3, "completed", "Wrong workspace", null, {
    ...worker,
    chartId: wrongWorkspace,
  });
  expect(await listChatTasks(scope, chatSessionId)).toMatchObject([
    { id: task.id, status: "running", chartId: null },
  ]);
  expect(await hasCompletedChatTaskChart(scope, chatSessionId, own)).toBe(
    false
  );
  await finishChatTask(
    task.id,
    3,
    "completed",
    "The closing price stayed above the line.",
    null,
    { ...worker, chartId: own }
  );
  await finishChatTask(task.id, 3, "completed", "Replayed");
  expect(await listChatTasks(scope, chatSessionId)).toMatchObject([
    {
      id: task.id,
      status: "completed",
      result: "The closing price stayed above the line.",
      chartId: own,
    },
  ]);
  expect(await listChatTasks(otherUser, chatSessionId)).toEqual([]);
  expect(await hasCompletedChatTaskChart(scope, chatSessionId, own)).toBe(true);
  expect(await hasCompletedChatTaskChart(scope, "other-chat", own)).toBe(false);
  expect(await hasCompletedChatTaskChart(otherUser, chatSessionId, own)).toBe(
    false
  );
  expect(
    await hasCompletedChatTaskChart(otherWorkspace, chatSessionId, own)
  ).toBe(false);
  expect(await hasCompletedChatTaskChart(scope, chatSessionId, wrongUser)).toBe(
    false
  );
});

it("preserves legacy registrations and reports a cancellation that raced worker admission", async () => {
  const chatSessionId = "legacy-chat";
  await claimSession(scope, chatSessionId);
  const input = {
    chatSessionId,
    originMessageId: "old:user",
    originText: "Previous task",
    title: "Previous",
    revision: 0,
  };
  const insert = `insert into chat_tasks
    (chat_session_id, origin_message_id, origin_text, title, revision, created_by_user_id, workspace_id)
    values ($1, $2, $3, $4, $5, $6, $7)
    on conflict (chat_session_id, origin_message_id) do nothing returning id`;
  const params = [
    chatSessionId,
    input.originMessageId,
    input.originText,
    input.title,
    0,
    scope.userId,
    scope.workspaceId,
  ];
  const [old] = (await client.query<{ id: string }>(insert, params)).rows;
  const task = await createChatTask(scope, input);
  expect(task).toMatchObject({
    id: old?.id,
    taskKey: "primary",
    originMessageId: input.originMessageId,
  });
  const sibling = await createChatTask(scope, {
    ...input,
    taskKey: "independent",
  });
  expect((await client.query(insert, params)).rows).toEqual([]);
  expect(await cancelChatTask(scope, sibling.id, chatSessionId)).toBe(
    sibling.id
  );
  expect(await setChatTaskSession(sibling.id, "racing-worker")).toBe(
    "cancelled"
  );
  await failChatTaskDispatch(task.id, 0);
  expect(await createChatTask(scope, input)).toMatchObject({
    status: "failed",
  });
  expect(await cancelChatTask(scope, task.id)).toBeUndefined();
});

it("keeps every active sibling in context even after many newer completions", async () => {
  const chatSessionId = "many-tasks";
  await claimSession(scope, chatSessionId);
  const input = {
    chatSessionId,
    originMessageId: "many:user",
    originText: "Compare tasks",
    title: "Still running",
    revision: 0,
  };
  const active = await createChatTask(scope, {
    ...input,
    taskKey: "long-running",
  });
  const finished = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      createChatTask(scope, {
        ...input,
        taskKey: `finished-${String(i)}`,
        title: `Finished ${String(i)}`,
      })
    )
  );
  await Promise.all(
    finished.map(({ id }) => finishChatTask(id, 0, "completed", "Result"))
  );
  const context = await recentChatTaskContext(scope, chatSessionId);
  expect(context).toHaveLength(7);
  expect(context).toContainEqual(
    expect.objectContaining({
      taskId: active.id,
      originMessageId: input.originMessageId,
      status: "running",
    })
  );
});

it("reads one research answer only in its owner's workspace and conversation", async () => {
  const chatSessionId = "task-read-session";
  await claimSession(scope, chatSessionId);
  const task = await createChatTask(scope, {
    chatSessionId,
    originMessageId: "read-source:user",
    originText: "Read this.",
    revision: 0,
    title: "Research",
  });
  const answer = "A verified figure and its source.";
  await finishChatTask(task.id, 0, "completed", answer);
  expect(await getChatTaskContext(scope, chatSessionId, task.id)).toMatchObject(
    {
      taskId: task.id,
      status: "completed",
      result: answer,
    }
  );
  expect(
    await getChatTaskContext(scope, "other-session", task.id)
  ).toBeUndefined();
  expect(
    await getChatTaskContext(
      { ...scope, userId: "unrelated" },
      chatSessionId,
      task.id
    )
  ).toBeUndefined();
  expect(
    await getChatTaskContext(
      { ...scope, workspaceId: "unrelated" },
      chatSessionId,
      task.id
    )
  ).toBeUndefined();
});

it("limits a research worker to live selected notes and freezes links per task revision", async () => {
  const parent = "note-handoff-parent";
  await ensureScope(scope);
  await claimSession(scope, parent);
  const key = "notes-scope";
  const noteId = randomUUID();
  const otherId = randomUUID();
  const userSource = {
    kind: "user_message" as const,
    sessionId: parent,
    sourceId: "message:why",
    text: "하이닉스 장비 발주 확인",
    observedAt: "2026-12-01T01:00:00Z",
  };
  const source = {
    title: "하이닉스 장비 발주",
    body: "Inspect equipment orders",
    expectedRevision: 0,
    sources: [userSource],
  };
  await savePersonalNote(scope, key, { ...source, id: noteId }, "new");
  await savePersonalNote(
    scope,
    key,
    {
      ...source,
      id: otherId,
      title: "미국 항공사 운임",
      body: "Passenger yields",
      sources: [{ ...userSource, text: "운임 추이를 봐줘" }],
    },
    "unrelated"
  );
  const task = await createChatTask(scope, {
    chatSessionId: parent,
    originMessageId: "ask:user",
    originText: "하이닉스 다시 봐줘",
    title: "하이닉스",
    revision: 1,
    memoryHandoff: { query: "하이닉스 다시 봐줘", userSource },
  });
  const worker = { taskId: task.id, revision: 1, sessionId: "research-worker" };
  expect(await recallResearchTaskNotes(scope, key, worker)).toEqual([
    { id: noteId, title: source.title, revision: 1 },
  ]);
  expect(await readResearchTaskNote(scope, key, worker, noteId)).toMatchObject({
    body: source.body,
    sources: [userSource],
  });
  expect(await readResearchTaskNote(scope, key, worker, otherId)).toBeNull();
  expect(
    await readResearchTaskNote(
      { ...scope, userId: "other" },
      key,
      worker,
      noteId
    )
  ).toBeNull();
  expect(
    await readResearchTaskNote(
      scope,
      key,
      { ...worker, sessionId: "sibling-worker" },
      noteId
    )
  ).toBeNull();
  expect(
    await readResearchTaskNote(scope, "other-deployment", worker, noteId)
  ).toBeNull();

  await savePersonalNote(
    scope,
    key,
    {
      ...source,
      id: noteId,
      expectedRevision: 1,
      body: "Inspect signed orders only",
    },
    "correct"
  );
  expect(await readResearchTaskNote(scope, key, worker, noteId)).toMatchObject({
    revision: 2,
    body: "Inspect signed orders only",
  });
  const second = {
    query: "실제 계약",
    userSource: {
      ...userSource,
      sourceId: "message:correction",
      text: "계약만 봐줘",
    },
  };
  const steered = await reviseChatTask(scope, parent, task.id, 2, second);
  expect(steered?.memoryHandoff?.query).toContain("하이닉스");
  expect(await readResearchTaskNote(scope, key, worker, noteId)).toBeNull();
  const current = { ...worker, revision: 2 };
  expect(await recallResearchTaskNotes(scope, key, current)).toEqual([
    { id: noteId, title: source.title, revision: 2 },
  ]);
  const replay = await reviseChatTask(scope, parent, task.id, 2, second);
  expect(replay?.memoryHandoff?.selection?.notes).toEqual([
    { id: noteId, revision: 2 },
  ]);
  const replacement = {
    ...current,
    sessionId: "replacement-research-worker",
    predecessorSessionId: current.sessionId,
  };
  expect(
    await readResearchTaskNote(scope, key, replacement, noteId)
  ).toBeNull();
  expect(await recallResearchTaskNotes(scope, key, replacement)).toEqual([
    { id: noteId, title: source.title, revision: 2 },
  ]);
  expect(await readResearchTaskNote(scope, key, current, noteId)).toBeNull();
  await forgetPersonalNote(
    scope,
    key,
    { id: noteId, expectedRevision: 2 },
    "forget"
  );
  expect(
    await readResearchTaskNote(scope, key, replacement, noteId)
  ).toBeNull();
  expect(await recallResearchTaskNotes(scope, key, replacement)).toEqual([]);
  await cancelChatTask(scope, task.id, parent);
  expect(await readResearchTaskNote(scope, key, current, noteId)).toBeNull();
});

it("keeps a comparison private, reclaims failed renders and binds only this worker’s image", async () => {
  const sessionId = "comparison-worker",
    chatSessionId = "comparison-chat";
  const spec = {
    kind: "bar" as const,
    title: "Q3 margin (%)",
    data: {
      columns: ["Company", "Margin (%)"],
      rows: [
        ["A", 12],
        ["B", 0],
        ["C", null],
      ],
    },
  };
  const id = await registerComparisonImage(scope, sessionId, "visual-1", spec);
  expect(
    await registerComparisonImage(scope, sessionId, "visual-1", spec)
  ).toBe(id);
  expect(
    await loadComparisonPng({ ...scope, userId: "other" }, id)
  ).toBeUndefined();
  const claims = await Promise.all([
    claimComparisonRender(scope, id),
    claimComparisonRender(scope, id),
  ]);
  const leases = claims.flatMap((c) => (c?.lease ? [c.lease] : []));
  expect(leases).toHaveLength(1);
  const [lease] = leases;
  if (!lease) throw new Error("missing lease");
  await finishComparisonRender(scope, id, lease, null);
  const again = await claimComparisonRender(scope, id);
  if (!again?.lease) throw new Error("retry should acquire a lease");
  await finishComparisonRender(scope, id, again.lease, Buffer.from("png"));
  expect(await loadComparisonPng(scope, id)).toEqual({
    png: Buffer.from("png").toString("base64"),
  });
  expect(await claimComparisonRender(scope, id)).toBeUndefined();
  await claimSession(scope, chatSessionId);
  await Promise.all(
    [sessionId, "other-session"].map(async (workerId) => {
      // Each revision publishes its own final answer, including when an image reference is stale.
      const task = await createChatTask(scope, {
        chatSessionId,
        originMessageId: workerId,
        originText: "compare",
        title: "compare",
        revision: 1,
      });
      await finishChatTask(task.id, 1, "completed", "B is at zero.", null, {
        scope,
        sessionId: workerId,
        comparisonImageId: id,
      });
      const result = (await listChatTasks(scope, chatSessionId)).find(
        (row) => row.id === task.id
      );
      expect(result?.result).toBe("B is at zero.");
      expect(result?.comparisonImageId).toBe(
        workerId === sessionId ? id : undefined
      );
    })
  );
});
