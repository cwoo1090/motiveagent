import { accessScopeForUser } from "@shared/identity/access-scope";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  claimPersonalMemoryCapture,
  completePersonalMemoryCapture,
  enqueuePersonalMemoryCapture,
  failPersonalMemoryCapture,
  materializeCompletedResearchCaptures,
  materializeResearchCapture,
} from "@db/services/personal-memory-captures";
import {
  forgetPersonalNote,
  readPersonalNote,
  savePersonalNote,
  recallPersonalNotes,
  listPersonalMemoryCandidates,
} from "@db/services/personal-notes";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import type { ChatTaskMemoryHandoff } from "@shared/personal-memory/schema";

const client = new PGlite();
const database = drizzle(client, { schema });
const owner = { workspaceId: "space", userId: "alice" };
const bob = { workspaceId: "space", userId: "bob" };
const key = "notes";
beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Both Drizzle drivers share the application's schema and query API.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Test-only local PGlite transport.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);
beforeEach(async () => {
  await database.delete(schema.workspaces);
  await ensureScope(owner);
  await ensureScope(bob);
  await claimSession(owner, "s1");
  await claimSession(owner, "s2");
  await claimSession(bob, "bs");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});
function turn(sessionId: string, turnSequence: number, stamp = turnSequence) {
  const observedAt = new Date(Date.UTC(2025, 0, 1, 0, 0, stamp)).toISOString();
  return {
    sessionId,
    turnId: `t${String(turnSequence)}`,
    turnSequence,
    sources: [
      {
        kind: "user_message" as const,
        sourceId: `message-${String(turnSequence)}`,
        sessionId,
        observedAt,
        text: `Use original filings for report ${String(turnSequence)}`,
      },
    ],
  };
}
async function claim(now?: Date) {
  const job = await claimPersonalMemoryCapture(now);
  if (!job) throw new Error("Expected capture lease.");
  return job;
}
function change(job: Awaited<ReturnType<typeof claim>>) {
  return {
    expectedRevision: 0,
    title: "Source preference",
    body: "Prefers company filings",
    sources: job.sources.map((s) => ({ ...s, text: "original filings" })),
  };
}

it("cannot apply a deferred reply to a different research note or promote it to the profile", async () => {
  const id = randomUUID();
  const old = turn("s1", 1).sources;
  await savePersonalNote(
    owner,
    key,
    {
      id,
      expectedRevision: 0,
      title: "장비 발주",
      body: "공급계약을 본다",
      sources: old,
    },
    "seed-target"
  );
  const next = turn("s2", 2);
  const jobSource = {
    ...next.sources[0],
    kind: "user_message" as const,
    sessionId: "s2",
    sourceId: "reply",
    observedAt: new Date(Date.now() + 1000).toISOString(),
    text: "본딩 장비 계약만 추적하는 게 내 관심이야.",
    findingReply: { findingId: randomUUID(), noteId: id, noteRevision: 1 },
  };
  await enqueuePersonalMemoryCapture(owner, key, {
    ...next,
    sources: [jobSource],
  });
  const work = await claim();
  const edit = {
    id,
    expectedRevision: 1,
    kind: "research" as const,
    title: "본딩 장비 발주",
    body: jobSource.text,
    sources: [jobSource],
    retainedSourceIndexes: [0],
  };
  await expect(
    completePersonalMemoryCapture(work, { ...edit, id: randomUUID() })
  ).rejects.toThrow("original research note");
  await expect(
    completePersonalMemoryCapture(work, {
      ...edit,
      id: undefined,
      expectedRevision: 0,
    })
  ).rejects.toThrow("original research note");
  await expect(
    completePersonalMemoryCapture(work, { ...edit, kind: "profile" })
  ).rejects.toThrow("original research note");
  await completePersonalMemoryCapture(work, edit);
  expect(await readPersonalNote(owner, key, id)).toMatchObject({
    kind: "research",
    revision: 2,
    body: jobSource.text,
  });
});
it("snapshots one owned turn, survives trace removal, and atomically scrubs materialized evidence after applying a verified proposal", async () => {
  const input = turn("s1", 1);
  await expect(enqueuePersonalMemoryCapture(bob, key, input)).rejects.toThrow(
    "session unavailable"
  );
  await Promise.all([
    enqueuePersonalMemoryCapture(owner, key, input),
    enqueuePersonalMemoryCapture(owner, key, input),
  ]);
  expect(
    await database.select().from(schema.personalMemoryCaptures)
  ).toHaveLength(1);
  await database
    .delete(schema.agentSessions)
    .where(eq(schema.agentSessions.sessionId, "s1"));
  const job = await claim();
  const [original] = input.sources;
  if (!original) throw new Error("Missing test evidence.");
  await expect(
    completePersonalMemoryCapture(job, {
      ...change(job),
      sources: [{ ...original, text: "forged quote" }],
    })
  ).rejects.toThrow("unverified");
  await expect(
    completePersonalMemoryCapture(
      { ...job, leaseToken: randomUUID() },
      change(job)
    )
  ).resolves.toBeUndefined();
  expect(await readPersonalNote(owner, key, job.id)).toBeNull();
  await expect(
    completePersonalMemoryCapture(job, change(job))
  ).resolves.toBeUndefined();
  await expect(
    completePersonalMemoryCapture(job, change(job))
  ).resolves.toBeUndefined();
  expect(await readPersonalNote(owner, key, job.id)).toMatchObject({
    revision: 1,
    sources: [{ text: "original filings", sessionId: "s1" }],
  });
  expect(await readPersonalNote(bob, key, job.id)).toBeNull();
  expect(
    await database.select().from(schema.personalMemoryCaptures)
  ).toMatchObject([
    {
      disposition: "applied",
      skipReason: null,
      sources: null,
      leaseToken: null,
    },
  ]);
});
it("serializes related turns, allows another owner, and rejects late earlier arrivals", async () => {
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 3));
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 2));
  await enqueuePersonalMemoryCapture(bob, key, turn("bs", 1));
  const first = await claim();
  expect(first.turnId).toBe("t2");
  const other = await claim();
  expect(other.scope.userId).toBe("bob");
  expect(await claimPersonalMemoryCapture()).toBeNull();
  await completePersonalMemoryCapture(first, null);
  const next = await claim();
  expect(next.turnId).toBe("t3");
  await completePersonalMemoryCapture(next, change(next));
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 1, 3));
  await enqueuePersonalMemoryCapture(owner, key, turn("s2", 1, 1));
  expect(await claimPersonalMemoryCapture()).toBeNull();
});
it("a metadata-only opt-out fences an already leased proposal and turns reaching the queue late", async () => {
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 1));
  const active = await claim();
  const suppression = {
    sessionId: "s2",
    turnId: "opt-out",
    turnSequence: 1,
    sources: [],
    suppress: true as const,
    observedAt: new Date(Date.UTC(2025, 0, 1, 0, 0, 3)).toISOString(),
  } satisfies Parameters<typeof enqueuePersonalMemoryCapture>[2];
  const optedOut = await enqueuePersonalMemoryCapture(owner, key, suppression);
  await expect(
    enqueuePersonalMemoryCapture(owner, key, suppression)
  ).resolves.toBeUndefined();
  await expect(
    completePersonalMemoryCapture(active, {
      action: "skip",
      reason: "model.price_lookup",
    })
  ).resolves.toBeUndefined();
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 2));
  expect(await claimPersonalMemoryCapture()).toBeNull();
  const rows = await database.select().from(schema.personalMemoryCaptures);
  expect(rows).toHaveLength(3);
  const suppressed = rows.find((row) => row.turnId === suppression.turnId);
  expect(optedOut).toEqual({
    captureId: suppressed?.id,
    sessionId: suppression.sessionId,
    turnId: suppression.turnId,
    reason: "code.retention_request",
  });
  expect(suppressed).toMatchObject({
    disposition: "skipped",
    skipReason: "code.retention_request",
  });
  expect(rows.filter((row) => row.sessionId === "s1")).toMatchObject([
    { disposition: "superseded", skipReason: null },
    { disposition: "superseded", skipReason: null },
  ]);
  expect(rows.every((row) => row.sources === null)).toBe(true);
  expect(await readPersonalNote(owner, key, active.id)).toBeNull();
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 4));
  const subsequent = await claim();
  const modelOptOut = await completePersonalMemoryCapture(subsequent, {
    action: "suppress",
  });
  expect(modelOptOut).toEqual({
    captureId: subsequent.id,
    sessionId: "s1",
    turnId: subsequent.turnId,
    reason: "code.retention_request",
  });
  await expect(
    completePersonalMemoryCapture(subsequent, { action: "suppress" })
  ).resolves.toBeUndefined();
  expect(
    await database
      .select()
      .from(schema.personalMemoryCaptures)
      .where(eq(schema.personalMemoryCaptures.id, subsequent.id))
  ).toMatchObject([
    {
      disposition: "skipped",
      skipReason: "code.retention_request",
      sources: null,
    },
  ]);
  expect(
    (await database.select().from(schema.personalMemoryCaptures)).every(
      (r) => r.sources === null
    )
  ).toBe(true);
});
it("a foreground edit and forget prevent a leased auto-create from reviving a preference", async () => {
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 1));
  const old = await claim();
  const noteId = randomUUID();
  const note = { ...change(old), id: noteId };
  await savePersonalNote(owner, key, note, "foreground-save");
  await forgetPersonalNote(
    owner,
    key,
    { id: noteId, expectedRevision: 1 },
    "foreground-forget"
  );
  await completePersonalMemoryCapture(old, change(old));
  await enqueuePersonalMemoryCapture(owner, key, turn("s2", 1));
  expect(await claimPersonalMemoryCapture()).toBeNull();
  expect(await readPersonalNote(owner, key, old.id)).toBeNull();
  expect(await readPersonalNote(owner, key, noteId)).toBeNull();
});
it("recovers expired leases, fences stale workers and discards raw payload after bounded retries", async () => {
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 1));
  const now = Date.now() + 1000;
  const first = await claim(new Date(now));
  const second = await claim(new Date(now + 6 * 60_000));
  expect(second.leaseToken).not.toBe(first.leaseToken);
  await expect(
    completePersonalMemoryCapture(first, {
      action: "skip",
      reason: "model.price_lookup",
    })
  ).resolves.toBeUndefined();
  expect(
    await database.select().from(schema.personalMemoryCaptures)
  ).toMatchObject([
    { disposition: "pending", skipReason: null, leaseToken: second.leaseToken },
  ]);
  await failPersonalMemoryCapture(first, new Date(now + 6 * 60_000));
  await failPersonalMemoryCapture(second, new Date(now + 6 * 60_000));
  expect(
    await claimPersonalMemoryCapture(new Date(now + 6 * 60_000 + 100))
  ).toBeNull();
  const last = await claim(new Date(now + 7 * 60_000));
  expect(last.id).toBe(first.id);
  expect(
    await claimPersonalMemoryCapture(new Date(now + 13 * 60_000))
  ).toBeNull();
  expect(
    await database.select().from(schema.personalMemoryCaptures)
  ).toMatchObject([
    {
      disposition: "failed",
      skipReason: null,
      sources: null,
      leaseToken: null,
    },
  ]);
});

async function publishedResearch(toolName = "web_fetch") {
  const noteId = randomUUID();
  const rationale = {
    kind: "user_message" as const,
    sessionId: "s1",
    sourceId: "message:why",
    observedAt: new Date(Date.now() - 86_400_000).toISOString(),
    text: "하이닉스 장비 투자가 실제 공급사 수주로 이어졌는지 지켜본다.",
  };
  const note = {
    id: noteId,
    title: "하이닉스 장비 수주 가설",
    body: "현재 미확인",
    expectedRevision: 0,
    sources: [rationale],
  };
  await savePersonalNote(owner, key, note, "first");
  for (let i = 0; i < 9; i++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Build an ordered series of newer notes.
    await savePersonalNote(
      owner,
      key,
      {
        ...note,
        id: randomUUID(),
        title: `기타 ${String(i)}`,
        body: "다른 주제",
        sources: [
          {
            ...rationale,
            sourceId: `other-${String(i)}`,
            text: "배당 기록을 보고 있다.",
          },
        ],
      },
      `other-${String(i)}`
    );
  }
  const now = new Date(Date.now() + 10).toISOString();
  const question = {
    ...rationale,
    sourceId: "message:again",
    observedAt: now,
    text: "하이닉스 다시 봐줘",
  };
  const filing = {
    kind: "tool_result" as const,
    sessionId: "s2",
    sourceId: "call:filing",
    observedAt: now,
    toolName,
    url:
      toolName === "read_filing" || toolName === "search_filings"
        ? "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261130000123"
        : "https://issuer.example/filing",
    text: "The equipment order was signed. The delivery date is not disclosed.",
  };
  const handoff = {
    query: question.text,
    userSource: question,
    selection: { scopeKey: key, notes: [{ id: noteId, revision: 1 }] },
    completedSources: [filing],
  } satisfies ChatTaskMemoryHandoff;
  const taskId = randomUUID();
  await database.insert(schema.chatTasks).values({
    id: taskId,
    workspaceId: owner.workspaceId,
    createdByUserId: owner.userId,
    workerSessionId: "s2",
    chatSessionId: "s1",
    originMessageId: "again:user",
    originText: question.text,
    title: "공급사 발주 확인",
    status: "completed",
    result: "발주 확인, 납품일 미공개",
    revision: 3,
    finishedAt: new Date(),
    memoryHandoff: handoff,
  });
  return { noteId, taskId, rationale, question, filing, handoff };
}

it("waits for the Telegram final receipt before either recovery or the immediate path can learn research", async () => {
  const telegramOwner = accessScopeForUser("telegram:551122");
  await ensureScope(telegramOwner);
  const { handoff, filing } = await publishedResearch();
  const parent = "telegram-parent",
    child = "telegram-worker";
  await Promise.all([
    claimSession(telegramOwner, parent),
    claimSession(telegramOwner, child),
  ]);
  const id = randomUUID();
  await database.insert(schema.chatTasks).values({
    id,
    workspaceId: telegramOwner.workspaceId,
    createdByUserId: telegramOwner.userId,
    workerSessionId: child,
    chatSessionId: parent,
    originMessageId: "m:user",
    originText: "Question",
    title: "Result",
    status: "completed",
    finishedAt: new Date(),
    result: "Answer",
    revision: 3,
    memoryHandoff: {
      ...handoff,
      userSource: { ...handoff.userSource, sessionId: parent },
      completedSources: [{ ...filing, sessionId: child }],
    },
  });
  const origin = { taskId: id, taskRevision: 3, workerSessionId: child };
  const pending = () => materializeResearchCapture(telegramOwner, origin);
  expect(await pending()).toBeUndefined();
  await database.insert(schema.telegramTaskDeliveries).values({
    taskId: id,
    revision: 3,
    chatId: "551122",
    topicId: 0,
    messageId: 12,
    acknowledgement: "Working",
    dispatch: { prompt: "Question", calculationOnly: false },
    phase: "result",
    state: "uncertain",
    ackMessageIds: [13],
  });
  await materializeCompletedResearchCaptures();
  expect(await pending()).toBeUndefined();
  expect(
    await database
      .select()
      .from(schema.personalMemoryCaptures)
      .where(
        eq(schema.personalMemoryCaptures.workspaceId, telegramOwner.workspaceId)
      )
  ).toHaveLength(0);
  await database
    .update(schema.telegramTaskDeliveries)
    .set({ state: "confirmed", resultMessageIds: [14] })
    .where(eq(schema.telegramTaskDeliveries.taskId, id));
  await materializeCompletedResearchCaptures();
  expect(await pending()).toMatchObject({
    scope: telegramOwner,
    sessionId: child,
  });
});
it("reuses the exact staged research capture when recovery and a worker completion race", async () => {
  const { taskId } = await publishedResearch();
  const origin = { taskId, taskRevision: 3, workerSessionId: "s2" };
  expect(await materializeResearchCapture(bob, origin)).toBeUndefined();
  expect(
    await materializeResearchCapture(owner, { ...origin, taskRevision: 2 })
  ).toBeUndefined();
  expect(
    await materializeResearchCapture(owner, {
      ...origin,
      workerSessionId: "bs",
    })
  ).toBeUndefined();
  const expected = {
    scope: owner,
    scopeKey: key,
    sessionId: "s2",
    turnId: `worker-result:${taskId}:3`,
  };
  await materializeCompletedResearchCaptures();
  expect(await materializeResearchCapture(owner, origin)).toEqual(expected);
  const job = await claimPersonalMemoryCapture(new Date(), expected);
  if (!job) throw new Error("Expected the completed handoff's capture.");
  expect(job.research?.taskId).toBe(taskId);
  expect(await claimPersonalMemoryCapture(new Date(), expected)).toBeNull();
  await completePersonalMemoryCapture(job, null);
  expect(await materializeResearchCapture(owner, origin)).toBeUndefined();
});

it.each(["web_fetch", "read_filing", "search_filings"])(
  "recovers the published %s evidence after restart and updates only the selected historical note",
  async (toolName) => {
    const { noteId, taskId, rationale, question, filing } =
      await publishedResearch(toolName);
    expect(
      (await recallPersonalNotes(owner, key)).items.map((i) => i.id)
    ).not.toContain(noteId);
    const direct = await listPersonalMemoryCandidates(
      owner,
      key,
      question.text
    );
    expect(direct[0]).toMatchObject({
      id: noteId,
      revision: 1,
      body: "현재 미확인",
    });
    expect(direct).toHaveLength(8);
    expect(new Set(direct.map((n) => n.id)).size).toBe(8);
    expect(await listPersonalMemoryCandidates(bob, key, question.text)).toEqual(
      []
    );
    // A new, unrelated conversation finished while the investigation was running.
    const unrelated = turn("s1", 9);
    const [unrelatedSource] = unrelated.sources;
    if (!unrelatedSource) throw new Error("Missing test user source.");
    unrelatedSource.observedAt = new Date(
      Date.parse(question.observedAt) + 5_000
    ).toISOString();
    await enqueuePersonalMemoryCapture(owner, key, unrelated);
    await completePersonalMemoryCapture(await claim(), null);

    await Promise.all([
      materializeCompletedResearchCaptures(),
      materializeCompletedResearchCaptures(),
    ]);
    const job = await claim();
    expect(job.research).toEqual({
      taskId,
      taskRevision: 3,
      notes: [{ id: noteId, revision: 1 }],
    });
    expect(job.sources).toEqual([question, filing]);
    expect(
      (
        await database
          .select()
          .from(schema.chatTasks)
          .where(eq(schema.chatTasks.id, taskId))
      )[0]?.memoryHandoff
    ).toBeNull();
    const update = {
      id: noteId,
      expectedRevision: 1,
      kind: "research" as const,
      title: "장비 수주 가설",
      body: "발주 확인. 납품일 미공개.",
      sources: [filing],
      retainedSourceIndexes: [0],
    };
    await expect(
      completePersonalMemoryCapture(job, { ...update, id: randomUUID() })
    ).rejects.toThrow("outside its selected");
    await expect(
      completePersonalMemoryCapture(job, { ...update, kind: "profile" })
    ).rejects.toThrow("outside its selected");
    await expect(
      completePersonalMemoryCapture(job, {
        ...update,
        sources: [{ ...filing, text: "The delivery was completed." }],
      })
    ).rejects.toThrow("unverified");
    await completePersonalMemoryCapture(job, update);
    await materializeCompletedResearchCaptures();
    expect(await claimPersonalMemoryCapture()).toBeNull();
    expect(await readPersonalNote(owner, key, noteId)).toMatchObject({
      revision: 2,
      body: update.body,
      sources: [rationale, filing],
    });
    expect(await readPersonalNote(bob, key, noteId)).toBeNull();
    expect(
      (await database.select().from(schema.personalMemoryCaptures)).find(
        (r) => r.research
      )?.sources
    ).toBeNull();
  }
);

it("does not use another member's source and preserves a target withdrawn after delivery", async () => {
  const { noteId, taskId, filing, handoff } = await publishedResearch();
  await database
    .update(schema.chatTasks)
    .set({
      memoryHandoff: {
        ...handoff,
        completedSources: [{ ...filing, sessionId: "bs" }],
      },
    })
    .where(eq(schema.chatTasks.id, taskId));
  await materializeCompletedResearchCaptures();
  expect(await claimPersonalMemoryCapture()).toBeNull();
  await database
    .update(schema.chatTasks)
    .set({ memoryHandoff: handoff })
    .where(eq(schema.chatTasks.id, taskId));
  await materializeCompletedResearchCaptures();
  const pending = await claim();
  await forgetPersonalNote(
    owner,
    key,
    { id: noteId, expectedRevision: 1 },
    "user-forgot"
  );
  await completePersonalMemoryCapture(pending, {
    id: noteId,
    expectedRevision: 1,
    kind: "research",
    title: "Old",
    body: "Stale",
    sources: [filing],
    retainedSourceIndexes: [0],
  });
  expect(await readPersonalNote(owner, key, noteId)).toBeNull();
  expect(await readPersonalNote(owner, key, pending.id)).toBeNull();
});

it.each([
  {
    reason: "model.price_lookup",
    decision: { action: "skip", reason: "model.price_lookup" },
  },
  { reason: "code.no_change", decision: null },
] as const)(
  "commits $reason and returns one content-free notification for the turn",
  async ({ reason, decision }) => {
    const input = turn("s1", 1);
    await expect(
      enqueuePersonalMemoryCapture(owner, key, input)
    ).resolves.toBeUndefined();
    const job = await claim();
    await expect(completePersonalMemoryCapture(job, decision)).resolves.toEqual(
      {
        captureId: job.id,
        sessionId: input.sessionId,
        turnId: input.turnId,
        reason,
      }
    );
    await expect(
      completePersonalMemoryCapture(job, decision)
    ).resolves.toBeUndefined();
    await expect(
      enqueuePersonalMemoryCapture(owner, key, input)
    ).resolves.toBeUndefined();
    expect(
      await database.select().from(schema.personalMemoryCaptures)
    ).toMatchObject([
      {
        disposition: "skipped",
        skipReason: reason,
        sources: null,
        leaseToken: null,
        attempts: 1,
      },
    ]);
  }
);

it("persists code.duplicate when a later automatic proposal repeats an existing profile", async () => {
  const statement = "나는 기업을 분석할 때 항상 공시 원문부터 확인해.";
  async function apply(sequence: number) {
    const item = turn("s1", sequence);
    const [message] = item.sources;
    if (!message) throw new Error("Missing user evidence");
    message.text = statement;
    await enqueuePersonalMemoryCapture(owner, key, item);
    const job = await claim();
    return completePersonalMemoryCapture(job, {
      kind: "profile",
      title: statement,
      body: statement,
      sources: item.sources,
      expectedRevision: 0,
    });
  }
  await expect(apply(1)).resolves.toBeUndefined();
  const duplicate = await apply(2);
  const rows = await database
    .select()
    .from(schema.personalMemoryCaptures)
    .orderBy(schema.personalMemoryCaptures.turnSequence);
  expect(duplicate).toEqual({
    captureId: rows[1]?.id,
    sessionId: "s1",
    turnId: "t2",
    reason: "code.duplicate",
  });
  expect(rows).toMatchObject([
    { disposition: "applied", skipReason: null },
    { disposition: "skipped", skipReason: "code.duplicate" },
  ]);
  expect(await database.select().from(schema.personalNotes)).toMatchObject([
    { revision: 1 },
  ]);
});

it("claims only the exact workspace, member, scope, session and turn and leaves unrelated cleanup to recovery", async () => {
  const otherQueue = turn("bs", 1);
  const stuck = turn("bs", 2);
  await enqueuePersonalMemoryCapture(bob, key, otherQueue);
  await enqueuePersonalMemoryCapture(bob, key, stuck);
  const token = randomUUID();
  await database
    .update(schema.personalMemoryCaptures)
    .set({
      attempts: 3,
      leaseToken: token,
      availableAt: new Date(0),
    })
    .where(eq(schema.personalMemoryCaptures.turnId, stuck.turnId));
  await enqueuePersonalMemoryCapture(owner, key, turn("s1", 1));
  const target = { scope: owner, scopeKey: key, sessionId: "s1", turnId: "t1" };
  const now = new Date(Date.now() + 1000);
  const wrong = [
    { ...target, scope: { ...owner, workspaceId: "another" } },
    { ...target, scope: bob },
    { ...target, scopeKey: "another" },
    { ...target, sessionId: "s2" },
    { ...target, turnId: "t9" },
  ];
  expect(
    await Promise.all(
      wrong.map((locator) => claimPersonalMemoryCapture(now, locator))
    )
  ).toEqual([null, null, null, null, null]);
  const job = await claimPersonalMemoryCapture(now, target);
  expect(job).toMatchObject(target);
  const others = await database
    .select()
    .from(schema.personalMemoryCaptures)
    .where(eq(schema.personalMemoryCaptures.userId, bob.userId))
    .orderBy(schema.personalMemoryCaptures.turnSequence);
  expect(others).toMatchObject([
    {
      disposition: "pending",
      attempts: 0,
      leaseToken: null,
      sources: otherQueue.sources,
    },
    {
      disposition: "pending",
      attempts: 3,
      leaseToken: token,
      sources: stuck.sources,
    },
  ]);
});

it("a targeted claim waits for earlier outstanding work and an active owner lease", async () => {
  const earlier = turn("s2", 1, 1);
  const next = turn("s1", 2, 2);
  const target = {
    scope: owner,
    scopeKey: key,
    sessionId: next.sessionId,
    turnId: next.turnId,
  };
  await enqueuePersonalMemoryCapture(owner, key, next);
  await enqueuePersonalMemoryCapture(owner, key, earlier);
  const now = new Date(Date.now() + 1000);
  await expect(claimPersonalMemoryCapture(now, target)).resolves.toBeNull();
  const firstLease = await claimPersonalMemoryCapture(now, {
    ...target,
    sessionId: earlier.sessionId,
    turnId: earlier.turnId,
  });
  if (!firstLease) throw new Error("Expected earlier capture to be claimed");
  await expect(claimPersonalMemoryCapture(now, target)).resolves.toBeNull();
  await completePersonalMemoryCapture(firstLease, null);
  expect(await claimPersonalMemoryCapture(now, target)).toMatchObject(target);
  // This late delivery was observed before the live lease, but after the first completed turn.
  const late = turn("s2", 3);
  const [message] = late.sources;
  if (!message) throw new Error("Missing late capture evidence");
  message.observedAt = new Date(
    Date.parse(earlier.sources[0]?.observedAt ?? "") + 500
  ).toISOString();
  await enqueuePersonalMemoryCapture(owner, key, late);
  await expect(
    claimPersonalMemoryCapture(now, {
      ...target,
      sessionId: late.sessionId,
      turnId: late.turnId,
    })
  ).resolves.toBeNull();
  expect(
    await database
      .select()
      .from(schema.personalMemoryCaptures)
      .where(eq(schema.personalMemoryCaptures.turnId, late.turnId))
  ).toMatchObject([{ disposition: "pending", attempts: 0, leaseToken: null }]);
});

it("grants just one lease when recovery and targeted delivery race, then ignores terminal delivery retries", async () => {
  const input = turn("s1", 1);
  const target = {
    scope: owner,
    scopeKey: key,
    sessionId: input.sessionId,
    turnId: input.turnId,
  };
  await enqueuePersonalMemoryCapture(owner, key, input);
  const now = new Date(Date.now() + 1000);
  const jobs = await Promise.all([
    claimPersonalMemoryCapture(now, target),
    claimPersonalMemoryCapture(now),
    claimPersonalMemoryCapture(now, target),
  ]);
  const claimed = jobs.filter((job) => job !== null);
  expect(claimed).toHaveLength(1);
  const [job] = claimed;
  if (!job) throw new Error("Expected a winning capture lease");
  expect(job).toMatchObject(target);
  await completePersonalMemoryCapture(job, change(job));
  await enqueuePersonalMemoryCapture(owner, key, input);
  await expect(claimPersonalMemoryCapture(now, target)).resolves.toBeNull();
  await expect(claimPersonalMemoryCapture(now)).resolves.toBeNull();
  expect(
    await database.select().from(schema.personalMemoryCaptures)
  ).toMatchObject([{ disposition: "applied", attempts: 1 }]);
  expect(await database.select().from(schema.personalNotes)).toMatchObject([
    { id: job.id, revision: 1 },
  ]);
});
