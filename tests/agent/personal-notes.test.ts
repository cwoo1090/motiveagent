import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { SessionStreamEvent } from "eve/client";
import type { Fact } from "eve/events";
import type { MemoryTurnStartedContext } from "eve/memory";
import type { sessions } from "eve/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import notesMemory from "@agent/memory/notes";
import * as memoryWriter from "@agent/lib/distill-personal-memory";
import { drainPersonalMemoryCaptures } from "@agent/lib/process-personal-memory";
import * as Database from "@db";
import * as schema from "@db/schema";
import { ensureScope } from "@db/services/scope";
import { savePersonalNote } from "@db/services/personal-notes";
import { telegramNoteScopeKey } from "@agent/lib/personal-note-namespace";
import { createChatTask } from "@db/services/chat-tasks";
import { claimSession } from "@db/services/sessions";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { toolContextFor } from "@tests/helpers/tool-context";

const attach = vi.hoisted(() => vi.fn<typeof sessions.attach>());
vi.mock("eve/server", () => ({ sessions: { attach } }));

const alice = accessScopeForUser("better-auth:alice");
const bob = accessScopeForUser("better-auth:bob");
const title = "Supplier orders";
const question =
  "I want to know whether equipment suppliers have received orders.";
const correction = "For this company, follow only binding orders.";
const url = "https://issuer.example/investors/results";
const passage = "Total capital expenditure was reported for the quarter.";
const observedAt = "2026-11-30T07:00:00.000Z";
const client = new PGlite();
const database = drizzle(client, { schema });
const histories = new Map<string, SessionStreamEvent[]>();

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Only the query driver's connection changes; this suite runs the full PostgreSQL schema and services.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- PGlite is an isolated Drizzle test driver.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);

beforeEach(async () => {
  await database.delete(schema.workspaces);
  histories.clear();
  attach.mockImplementation((id) => ({
    id,
    async *stream({ startIndex = 0 } = {}) {
      yield* (histories.get(id) ?? []).slice(startIndex);
    },
  }));
});

afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

function sessionContext(id: string, owner = alice, memoryWrite = "background") {
  const principal = {
    attributes: {
      workspaceId: owner.workspaceId,
      conversationChannel: "eve",
      webChatMemoryWrite: memoryWrite,
    },
    authenticator: "authjs",
    principalId: owner.userId,
    principalType: "user",
  };
  const auth = { current: principal, initiator: principal };
  const context = toolContextFor({ auth, sessionId: id });
  return {
    ...context,
    session: { ...context.session, auth },
    memory: {
      scope: {
        key: owner.workspaceId,
        namespace: "test-notes",
        value: [owner.workspaceId, owner.userId],
      },
      slot: "notes",
    },
    operationId: `${id}-recall`,
    turn: { ...context.session.turn, input: [] },
  } satisfies MemoryTurnStartedContext;
}

async function readIndex(context: MemoryTurnStartedContext) {
  // Eve resolves the channel when opening the scope. Its recall callback has no channel field.
  const recalled = await notesMemory.provider.recall["turn.started"]({
    abortSignal: context.abortSignal,
    getSandbox: () => context.getSandbox(),
    session: context.session,
    memory: context.memory,
    messages: context.messages,
    operationId: context.operationId,
    turn: context.turn,
  });
  return recalled?.messages[0]?.content;
}

async function webChat(id: string, owner = alice) {
  const context = sessionContext(id, owner, "explicit");
  await ensureScope(owner);
  await claimSession(owner, id);
  const tools = await notesMemory.provider.tools(context);
  if (!tools || !("save" in tools))
    throw new Error("Missing explicit note editing tools for WebChat.");
  return { context, tools };
}

function recordTurn(
  context: ReturnType<typeof sessionContext>,
  text: string,
  includeFetch = false
) {
  const { session } = context;
  const turnId = session.turn.id;
  const runId = "model";
  const callId = "fetch";
  const deliveryId = "incoming";
  const facts: Fact[] = [
    {
      type: "delivery.admitted",
      data: {
        deliveryId,
        principal: {
          type: "user",
          id: session.auth.current.principalId,
        },
        source: { channel: "channel:eve" },
      },
    },
    {
      type: "turn.started",
      data: { turnId, cause: { deliveryId }, follows: null },
    },
    {
      type: "delivery.consumed",
      scope: { turnId },
      data: { deliveryId, turnId, parts: [{ kind: "text", text }] },
    },
  ];
  if (includeFetch) {
    const scope = { runId, turnId };
    facts.push(
      { type: "model.requested", data: { runId, owner: { turnId } } },
      {
        type: "call.requested",
        scope,
        data: {
          callId,
          owner: { runId },
          capability: { kind: "tool", name: "web_fetch" },
          input: { url },
        },
      },
      { type: "call.started", scope, data: { callId } },
      {
        type: "call.settled",
        scope,
        data: {
          callId,
          outcome: "completed",
          output: {
            url,
            content: `Quarterly report\n\n${passage}`,
            contentType: "text/plain",
            truncated: false,
          },
        },
      }
    );
  }
  const events: SessionStreamEvent[] = [];
  for (const [line, fact] of facts.entries()) {
    events.push({
      ...fact,
      meta: { at: observedAt, endOfLine: true, position: { line, index: 0 } },
    });
  }
  histories.set(session.id, events);
}

const candidates = z.array(
  z.object({
    kind: z.enum(["user_message", "tool_result"]),
    sourceId: z.string().min(1),
  })
);

async function linkedResearchNotes(withLimit = false) {
  const parent = await webChat("first-investigation");
  const other = await webChat("second-investigation");
  const key = parent.context.memory.scope.key;
  const premises = [
    {
      label: "하이닉스",
      context: parent.context,
      quote: "하이닉스 장비 투자 계획이 실제 발주로 이어진 건지 궁금해.",
    },
    {
      label: "한미반도체",
      context: other.context,
      quote: "한미반도체에서도 실제 장비 발주를 확인하고 싶어.",
    },
  ];
  if (withLimit) {
    const exception = await webChat("different-investigation");
    premises.push({
      label: "현대차",
      context: exception.context,
      quote: "현대차는 장비 발주보다 완성차 재고와 판매 흐름이 더 궁금해.",
    });
  }
  const notes = await Promise.all(
    premises.map(async ({ label, context, quote }) => {
      const id = randomUUID();
      const source = {
        kind: "user_message" as const,
        text: quote,
        sessionId: context.session.id,
        sourceId: "message:start",
        observedAt,
      };
      await savePersonalNote(
        alice,
        key,
        {
          id,
          expectedRevision: 0,
          title: label,
          body: quote,
          sources: [source],
        },
        id
      );
      return {
        id,
        source,
        role: label === "현대차" ? ("limit" as const) : ("support" as const),
      };
    })
  );
  const now = new Date();
  await database
    .insert(schema.personalDreamScopes)
    .values({
      ...alice,
      scopeKey: key,
      namespace: parent.context.memory.scope.namespace,
      lastActivityAt: now,
      availableAt: now,
    })
    .onConflictDoNothing();
  const id = randomUUID();
  const content = {
    title: "투자 계획과 장비 발주의 차이",
    interpretation:
      "두 경우 모두 투자 계획 이후 실제 주문을 확인하고 싶었던 것으로 보인다.",
    applicationScope: "반도체 장비 발주와 납품을 검토할 때",
    openQuestion: "공급 계약을 확인할 자료가 있는가?",
    citations: notes.map((n) => ({
      noteId: n.id,
      noteRevision: 1,
      sourceIndex: 0,
      role: n.role,
      excerpt: n.source.text,
    })),
  };
  await database.insert(schema.personalDreamInsights).values({
    ...alice,
    scopeKey: key,
    id,
    revision: 1,
    content,
    updatedAt: now,
    evidenceFingerprint: id,
    premiseIds: notes.map((n) => n.id).toSorted(),
  });
  return { parent, notes, id, content };
}

it("passes only candidate scopes to the answering agent without a separate model call", async () => {
  const { parent, notes, id, content } = await linkedResearchNotes(true);
  const { context, tools } = parent;
  const paraphrase =
    "삼성전자가 공장을 더 지으면 납품 업체가 매출을 올릴지 뭘로 확인해?";
  const model = vi
    .spyOn(memoryWriter, "memoryModel")
    .mockRejectedValue(new Error("Recall should not resolve a model"));
  const ask = (q: string) =>
    readIndex({
      ...context,
      turn: { ...context.turn, input: [{ role: "user", content: q }] },
    });
  expect(await ask("")).not.toContain(content.applicationScope);
  expect(await ask("현대차 다시 봐줘")).not.toContain(content.applicationScope);
  expect(await ask("현대차 장비 발주 현황")).not.toContain(
    content.applicationScope
  );
  const applicable = await ask(paraphrase);
  expect(applicable).not.toContain(content.openQuestion);
  expect(applicable).not.toContain(content.interpretation);
  expect(applicable).toContain(content.applicationScope);
  expect(applicable).toContain(id);
  expect(applicable).not.toContain(content.citations[2]?.excerpt);
  expect(await ask("철도 운임을 확인해 줘")).not.toContain(
    content.openQuestion
  );
  const anchored = await ask("하이닉스 다시 봐줘");
  expect(anchored).toContain(content.openQuestion);
  expect(await tools.read_connection.execute({ id }, context)).toMatchObject({
    id,
    revision: 1,
    ...content,
  });
  expect(
    await tools.find_connections.execute({ query: "장비", offset: 0 }, context)
  ).toMatchObject({ items: [{ id }] });
  const foreign = await webChat("bob-dream", bob);
  expect(
    await foreign.tools.read_connection.execute({ id }, foreign.context)
  ).toBeNull();
  expect(
    await foreign.tools.find_connections.execute(
      { query: "", offset: 0 },
      foreign.context
    )
  ).toMatchObject({ items: [] });
  expect(
    await tools.forget_connection.execute({ id, expectedRevision: 1 }, context)
  ).toMatchObject({ status: "forgotten" });
  const dismissed = await ask("하이닉스 다시 봐줘");
  expect(dismissed).not.toContain(content.openQuestion);
  expect(dismissed).not.toContain(content.applicationScope);
  const supporting = notes[0];
  if (!supporting) throw new Error("Expected a parent");
  expect(
    await tools.read.execute({ id: supporting.id }, context)
  ).toMatchObject({ revision: 1 });
  expect(model).not.toHaveBeenCalled();
  model.mockRestore();
});

it("restricts inferred connections to all selected source notes and their current revisions", async () => {
  const { parent, notes, id, content } = await linkedResearchNotes();
  const first = notes[0];
  if (!first) throw new Error("Expected a parent");
  const userSource = first.source;
  async function taskFor(query: string) {
    const task = await createChatTask(alice, {
      chatSessionId: parent.context.session.id,
      originMessageId: `${query}:user`,
      title: query,
      originText: query,
      revision: 1,
      memoryHandoff: { query, userSource },
    });
    const worker = sessionContext(task.id);
    const caller = {
      ...worker.session.auth.current,
      authenticator: "chat-task-worker",
      attributes: {
        ...worker.session.auth.current.attributes,
        chatTaskId: task.id,
        chatTaskRevision: "1",
      },
    };
    return {
      ...worker,
      channel: { kind: "channel:chat-task" as const, metadata: {} },
      session: {
        ...worker.session,
        auth: { current: caller, initiator: caller },
      },
    };
  }
  const limited = await taskFor("하이닉스 다시 봐줘");
  expect(await readIndex(limited)).not.toContain(content.openQuestion);
  const limitedTools = await notesMemory.provider.tools(limited);
  expect(
    await limitedTools?.read_connection.execute({ id }, limited)
  ).toBeNull();
  const worker = await taskFor("하이닉스 한미반도체 다시 봐줘");
  expect(await readIndex(worker)).toContain(content.openQuestion);
  const tools = await notesMemory.provider.tools(worker);
  expect(await tools?.read_connection.execute({ id }, worker)).toMatchObject({
    citations: content.citations,
  });
  // Simulate a parent moving ahead of an older stored interpretation.
  await database
    .update(schema.personalNotes)
    .set({ revision: 2 })
    .where(eq(schema.personalNotes.id, first.id));
  expect(await tools?.read_connection.execute({ id }, worker)).toBeNull();
  expect(
    await parent.tools.read_connection.execute({ id }, parent.context)
  ).toBeNull();
  expect(
    await parent.tools.find_connections.execute(
      { query: "", offset: 0 },
      parent.context
    )
  ).toMatchObject({ items: [] });
});

it("brings an old relevant note into the new WebChat turn's bounded index", async () => {
  const first = await webChat("original-research");
  const key = first.context.memory.scope.key;
  const oldId = randomUUID();
  const ids = [oldId, ...Array.from({ length: 10 }, () => randomUUID())];
  const original = "SK하이닉스 설비투자가 실제 장비사 발주로 이어졌는지 궁금해";
  const subject = "장비사 발주 확인";
  for (const [order, id] of ids.entries()) {
    const text = order === 0 ? original : `철도 운송 자료 ${String(order)}`;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Create distinct notes in chronological order.
    await savePersonalNote(
      alice,
      key,
      {
        id,
        expectedRevision: 0,
        title: order === 0 ? subject : text,
        body: text,
        sources: [
          {
            kind: "user_message",
            sessionId: first.context.session.id,
            sourceId: id,
            observedAt,
            text,
          },
        ],
      },
      id
    );
  }
  await database
    .update(schema.personalNotes)
    .set({ updatedAt: new Date("2020-01-01T00:00:00Z") })
    .where(eq(schema.personalNotes.id, oldId));
  const next = sessionContext("fresh-research");
  expect(await readIndex(next)).not.toContain(subject);
  const text = await readIndex({
    ...next,
    turn: {
      ...next.turn,
      input: [
        {
          role: "user",
          content: [{ type: "text", text: "하이닉스 다시 봐줘" }],
        },
      ],
    },
  });
  expect(text?.match(new RegExp(subject, "gu"))).toHaveLength(1);
  expect(text).not.toContain(original);
});

it("applies a quoted finding correction only to its existing research note and preserves the user's evidence", async () => {
  const before = await webChat("filing-original");
  const id = randomUUID();
  const key = before.context.memory.scope.key;
  const rationale = {
    kind: "user_message" as const,
    sessionId: before.context.session.id,
    sourceId: "message:original",
    observedAt,
    text: "장비 공급사에 실제 발주가 갔는지 궁금해.",
  };
  await savePersonalNote(
    alice,
    key,
    {
      id,
      expectedRevision: 0,
      title: "장비 발주",
      body: rationale.text,
      sources: [rationale],
    },
    "original-finding-note"
  );
  const reply = await webChat("filing-reply");
  const current = reply.context.session.auth.current;
  const principal = {
    ...current,
    attributes: {
      ...current.attributes,
      webChatFindingId: randomUUID(),
      webChatFindingNoteId: id,
      webChatFindingScopeKey: key,
      webChatFindingNoteRevision: "1",
    },
  };
  const context = {
    ...reply.context,
    session: {
      ...reply.context.session,
      auth: { current: principal, initiator: principal },
    },
  };
  const tools = await notesMemory.provider.tools(context);
  if (!tools || !("save" in tools))
    throw new Error("Missing finding correction tools.");
  const scopeText = "내가 보려던 건 후공정 장비사뿐이야.";
  recordTurn(context, scopeText);
  const [source] = candidates.parse(await tools.sources.execute({}, context));
  if (!source) throw new Error("No user clarification source.");
  const input = {
    id,
    expectedRevision: 1,
    title: "후공정 장비 발주",
    body: scopeText,
    evidence: [{ sourceId: source.sourceId, quote: scopeText }],
    retainedSourceIndexes: [0],
  };
  await Promise.all(
    [{ id: randomUUID() }, { id: undefined, expectedRevision: 0 }].map(
      async (wrong) => {
        await expect(
          tools.save.execute({ ...input, ...wrong }, context)
        ).rejects.toThrow("linked research note");
      }
    )
  );
  await expect(
    tools.save.execute({ ...input, kind: "profile" }, context)
  ).rejects.toThrow("research note");
  await expect(
    tools.save.execute({ ...input, evidence: [] }, context)
  ).rejects.toThrow("user's current clarification");
  expect(await tools.save.execute(input, context)).toMatchObject({
    status: "saved",
    revision: 2,
  });
  expect(await tools.read.execute({ id }, context)).toMatchObject({
    kind: "research",
    revision: 2,
    body: scopeText,
    sources: [rationale, { text: scopeText }],
  });
  expect(
    await tools.forget.execute(
      { id, expectedRevision: 2 },
      { ...context, callId: "forget-corrected" }
    )
  ).toMatchObject({ status: "forgotten" });
  await expect(
    tools.save.execute(input, { ...context, callId: "late-correction" })
  ).rejects.toThrow("current research note");
});

it("opens only server-selected past evidence to an authenticated delegated research session", async () => {
  const parent = await webChat("research-parent");
  const prior = {
    kind: "user_message" as const,
    sessionId: parent.context.session.id,
    sourceId: "message:initial",
    observedAt,
    text: "하이닉스에서 실제 장비 발주가 나왔는지 보는 중",
  };
  const selected = randomUUID();
  await savePersonalNote(
    alice,
    parent.context.memory.scope.key,
    {
      id: selected,
      expectedRevision: 0,
      title: "하이닉스 장비 발주",
      body: "이전 공시에서는 총투자액만 확인됨.",
      sources: [prior],
    },
    "old-question"
  );
  const query = "하이닉스 다시 봐줘";
  const task = await createChatTask(alice, {
    chatSessionId: parent.context.session.id,
    originMessageId: "again:user",
    title: query,
    originText: query,
    revision: 2,
    memoryHandoff: {
      query,
      userSource: { ...prior, sourceId: "message:again", text: query },
    },
  });
  const context = sessionContext("independent-research");
  const caller = {
    ...context.session.auth.current,
    authenticator: "chat-task-worker",
    attributes: {
      ...context.session.auth.current.attributes,
      chatTaskId: task.id,
      chatTaskRevision: "2",
    },
  };
  const worker = {
    ...context,
    channel: { kind: "channel:chat-task" as const, metadata: {} },
    session: {
      ...context.session,
      auth: { current: caller, initiator: caller },
    },
  };
  expect(await readIndex(worker)).toContain(selected);
  const tools = await notesMemory.provider.tools(worker);
  expect(Object.keys(tools ?? {}).toSorted()).toEqual([
    "read",
    "read_connection",
  ]);
  expect(await tools?.read.execute({ id: selected }, worker)).toMatchObject({
    body: "이전 공시에서는 총투자액만 확인됨.",
    sources: [prior],
  });
  expect(await tools?.read.execute({ id: randomUUID() }, worker)).toBeNull();
});

it("recalls only a confirmed report from this Telegram parent and resolves an explicit quoted message", async () => {
  const userId = "886612";
  const investor = accessScopeForUser(`telegram:${userId}`);
  const parent = sessionContext("telegram-parent-follow-up", investor);
  await ensureScope(investor);
  await claimSession(investor, parent.session.id);
  await database.insert(schema.telegramInvitations).values({
    expectedUsername: "telegramowner",
    tokenHash: "9".repeat(64),
    expiresAt: new Date(Date.now() + 86400000),
    redeemedAt: new Date(),
    redeemedUserId: userId,
  });
  const task = await createChatTask(
    investor,
    {
      chatSessionId: parent.session.id,
      originMessageId: "origin:user",
      originText: "Investigate supply contracts.",
      title: "Supply contracts",
      revision: 0,
    },
    {
      chatId: userId,
      topicId: 0,
      conversationStart: null,
      messageId: 54,
      acknowledgement: "Research in progress",
      dispatch: {
        prompt: "Investigate supply contracts",
        calculationOnly: false,
      },
    }
  );
  const result = "The signed issuer filing confirmed delivery.".repeat(260);
  await database
    .update(schema.chatTasks)
    .set({ status: "completed", result, finishedAt: new Date() })
    .where(eq(schema.chatTasks.id, task.id));
  async function recall(sessionId: string, quote?: string) {
    const ctx = sessionContext(sessionId, investor);
    const caller = {
      ...ctx.session.auth.current,
      authenticator: "telegram-pilot",
      attributes: {
        ...ctx.session.auth.current.attributes,
        conversationChannel: "telegram",
        telegramInviteUserId: userId,
        ...(quote && { telegramReplyToMessageId: quote }),
      },
    };
    return readIndex({
      ...ctx,
      session: { ...ctx.session, auth: { current: caller, initiator: caller } },
      turn: {
        ...ctx.turn,
        input: [{ role: "user", content: "그 결과의 계약 근거는?" }],
      },
    });
  }
  expect(await recall(parent.session.id)).not.toContain("signed issuer");
  await database
    .update(schema.telegramTaskDeliveries)
    .set({
      phase: "result",
      state: "confirmed",
      ackMessageIds: [55],
      resultMessageIds: [60],
    })
    .where(eq(schema.telegramTaskDeliveries.taskId, task.id));
  const current = await recall(parent.session.id, "60");
  expect(current).toContain(result.slice(0, 8000));
  expect(current).not.toContain(result);
  expect(await recall(parent.session.id)).toContain("signed issuer");
  expect(await recall(parent.session.id, "999")).not.toContain("signed issuer");
  expect(await recall("fresh-parent-after-new")).not.toContain("signed issuer");
});
it("binds a Telegram research worker's read-only notes and profile to its running task revision", async () => {
  const telegramOwner = accessScopeForUser("telegram:123456");
  const parent = sessionContext("telegram-parent", telegramOwner);
  const key = telegramNoteScopeKey(
    parent.memory.scope.namespace,
    telegramOwner
  );
  await ensureScope(telegramOwner);
  await claimSession(telegramOwner, parent.session.id);
  const statement = "I always prefer revenue comparisons for earnings reviews.";
  const topic = "I am investigating the foundry supplier orders.";
  const source = {
    kind: "user_message" as const,
    sessionId: parent.session.id,
    sourceId: "message:first",
    observedAt,
    text: statement,
  };
  const note = randomUUID();
  await savePersonalNote(
    telegramOwner,
    key,
    {
      id: randomUUID(),
      expectedRevision: 0,
      kind: "profile",
      title: "Earnings comparisons",
      body: statement,
      sources: [source],
    },
    "profile"
  );
  await savePersonalNote(
    telegramOwner,
    key,
    {
      id: note,
      expectedRevision: 0,
      title: "Foundry supplier orders",
      body: topic,
      sources: [{ ...source, sourceId: "message:second", text: topic }],
    },
    "note"
  );
  const task = await createChatTask(telegramOwner, {
    chatSessionId: parent.session.id,
    originMessageId: "origin:user",
    title: topic,
    originText: topic,
    revision: 2,
    memoryHandoff: { query: topic, userSource: { ...source, text: topic } },
  });
  const ctx = sessionContext("telegram-worker", telegramOwner);
  const caller = {
    ...ctx.session.auth.current,
    authenticator: "chat-task-worker",
    attributes: {
      ...ctx.session.auth.current.attributes,
      conversationChannel: "telegram",
      chatTaskId: task.id,
      chatTaskRevision: "2",
    },
  };
  const worker = {
    ...ctx,
    channel: { kind: "channel:chat-task" as const, metadata: {} },
    session: { ...ctx.session, auth: { current: caller, initiator: caller } },
  };
  const index = await readIndex(worker);
  expect(index).toContain(statement);
  expect(index).toContain(note);
  const tools = await notesMemory.provider.tools(worker);
  expect(Object.keys(tools ?? {}).toSorted()).toEqual([
    "read",
    "read_connection",
  ]);
  expect(await tools?.read.execute({ id: note }, worker)).toMatchObject({
    body: topic,
  });
  const wrong = {
    ...caller,
    attributes: { ...caller.attributes, chatTaskRevision: "3" },
  };
  const stale = {
    ...worker,
    session: { ...worker.session, auth: { current: wrong, initiator: wrong } },
  };
  expect(await readIndex(stale)).not.toContain(statement);
  expect(
    await (
      await notesMemory.provider.tools(stale)
    )?.read.execute({ id: note }, stale)
  ).toBeNull();
});
it("recalls the ordinary turn's profile in another chat as soon as its delivered-turn hook returns", async () => {
  const first = sessionContext("ordinary-turn");
  const userStatement =
    "For earnings reports, I prefer to see a comparison with industry peers.";
  await ensureScope(alice);
  await claimSession(alice, first.session.id);
  recordTurn(first, userStatement);
  const tools = await notesMemory.provider.tools(first);
  expect(Object.keys(tools ?? {}).toSorted()).toEqual([
    "find",
    "find_connections",
    "forget",
    "forget_connection",
    "read",
    "read_connection",
    "search_history",
  ]);
  const history = histories.get(first.session.id);
  if (!history) throw new Error("Missing WebChat session history.");
  const turnId = first.turn.id;
  const runId = "final-model";
  const callId = "send-final";
  const scope = { turnId, runId };
  const end: Fact[] = [
    { type: "model.requested", data: { runId, owner: { turnId } } },
    {
      type: "call.requested",
      scope,
      data: {
        callId,
        owner: { runId },
        capability: { kind: "tool", name: "send_message" },
        input: { text: "Here is the comparison." },
      },
    },
    { type: "call.started", scope, data: { callId } },
    {
      type: "call.settled",
      scope,
      data: {
        callId,
        outcome: "completed",
        output: {
          kind: "message",
          purpose: "final",
          text: "Here is the comparison.",
        },
      },
    },
    { type: "turn.settled", data: { turnId, outcome: "completed" } },
  ];
  for (const fact of end) {
    history.push({
      ...fact,
      meta: {
        at: observedAt,
        endOfLine: true,
        position: { line: history.length, index: 0 },
      },
    });
  }
  const writer = vi
    .spyOn(memoryWriter, "distillPersonalMemory")
    .mockImplementation(async ({ sources }) => ({
      id: undefined,
      kind: "profile",
      expectedRevision: 0,
      title: "Earnings comparisons",
      body: userStatement,
      sources: sources.filter((source) => source.kind === "user_message"),
    }));
  try {
    const capture = notesMemory.provider.capture["turn.completed"];
    const later = sessionContext("next-chat");
    expect(await readIndex(later)).not.toContain(userStatement);
    await capture(first);
    expect(writer).toHaveBeenCalledTimes(1);
    expect(await readIndex(later)).toContain(userStatement);
    await capture(first);
    await drainPersonalMemoryCaptures();
    expect(writer).toHaveBeenCalledTimes(1);
    expect(
      await readIndex(sessionContext("another-account", bob))
    ).not.toContain(userStatement);
  } finally {
    writer.mockRestore();
  }
});

it("offers memory only in the authenticated user's interactive WebChat session", async () => {
  const web = sessionContext("web");
  expect(notesMemory.scope(web)).toEqual([alice.workspaceId, alice.userId]);
  const worker = {
    ...web,
    session: {
      ...web.session,
      auth: {
        ...web.session.auth,
        initiator: {
          ...web.session.auth.initiator,
          authenticator: "scheduled-worker",
        },
      },
    },
  };
  const outsideWeb = {
    ...web,
    channel: { kind: "channel:linq" as const, metadata: {} },
  };
  const anonymous = {
    ...web,
    session: { ...web.session, auth: { current: null, initiator: null } },
  };
  await Promise.all(
    [worker, outsideWeb, anonymous].map(async (context) => {
      expect(notesMemory.scope(context)).toBeNull();
      expect(await notesMemory.provider.tools(context)).toBeNull();
    })
  );
});

it("recalls the exact active profile quote in WebChat and its read-only research workers", async () => {
  const first = await webChat("profile-first");
  const preference =
    "For earnings reviews, always compare operating margin with peers.";
  recordTurn(first.context, preference);
  const [source] = candidates.parse(
    await first.tools.sources.execute({}, first.context)
  );
  if (!source) throw new Error("Expected user evidence.");
  const created = await first.tools.save.execute(
    {
      kind: "profile",
      expectedRevision: 0,
      title: "Earnings comparisons",
      body: "Memo body with model interpretation",
      evidence: [{ sourceId: source.sourceId, quote: preference }],
    },
    { ...first.context, callId: "create-profile" }
  );
  const id = z
    .object({ id: z.uuid(), status: z.literal("saved") })
    .parse(created).id;
  const next = await webChat("profile-next");
  const current = await readIndex(next.context);
  expect(current).toContain(preference);
  expect(current).not.toContain("Memo body with model interpretation");
  const worker = {
    ...next.context,
    channel: { kind: "channel:chat-task" as const, metadata: {} },
    session: {
      ...next.context.session,
      auth: {
        current: {
          ...next.context.session.auth.current,
          authenticator: "chat-task-worker",
        },
        initiator: {
          ...next.context.session.auth.current,
          authenticator: "chat-task-worker",
        },
      },
    },
  };
  expect(notesMemory.scope(worker)).toEqual(notesMemory.scope(next.context));
  expect(await notesMemory.provider.tools(worker)).toBeNull();
  expect(await readIndex(worker)).toContain(preference);
  expect(
    await readIndex((await webChat("profile-unrelated", bob)).context)
  ).not.toContain(preference);
  await next.tools.forget.execute(
    { id, expectedRevision: 1 },
    { ...next.context, callId: "forget-profile" }
  );
  expect(await readIndex(worker)).not.toContain(preference);
});

it("keeps verified passages after source history expires, applies a correction, and forgets across WebChat sessions", async () => {
  const first = await webChat("first");
  recordTurn(first.context, question, true);
  const listed = candidates.parse(
    await first.tools.sources.execute({}, first.context)
  );
  expect(listed.map(({ kind }) => kind).toSorted()).toEqual([
    "tool_result",
    "user_message",
  ]);
  const saved = await first.tools.save.execute(
    {
      expectedRevision: 0,
      title,
      body: "The user is monitoring equipment orders; total capex alone cannot confirm them.",
      evidence: listed.map(({ kind, sourceId }) => ({
        sourceId,
        quote: kind === "user_message" ? question : passage,
      })),
    },
    { ...first.context, callId: "create" }
  );
  const { id } = z
    .object({
      id: z.uuid(),
      revision: z.literal(1),
      status: z.literal("saved"),
    })
    .parse(saved);
  histories.delete("first");

  const next = await webChat("next");
  expect(await readIndex(next.context)).toContain(title);
  expect(
    await next.tools.find.execute({ query: "suppl", offset: 0 }, next.context)
  ).toMatchObject({ items: [{ id, title }] });
  const savedNote = await next.tools.read.execute({ id }, next.context);
  expect(savedNote).toMatchObject({ id, title, revision: 1 });
  if (!savedNote || !("sources" in savedNote))
    throw new Error("Expected persisted source snapshots.");
  expect(savedNote.sources).toHaveLength(2);
  expect(savedNote.sources).toContainEqual({
    kind: "user_message",
    sessionId: "first",
    sourceId: listed.find((source) => source.kind === "user_message")?.sourceId,
    observedAt,
    text: question,
  });
  expect(savedNote.sources).toContainEqual({
    kind: "tool_result",
    sessionId: "first",
    sourceId: listed.find((source) => source.kind === "tool_result")?.sourceId,
    observedAt,
    toolName: "web_fetch",
    url,
    text: passage,
  });

  const other = await webChat("other-user", bob);
  expect(await other.tools.read.execute({ id }, other.context)).toBeNull();
  expect(
    await other.tools.find.execute({ query: title, offset: 0 }, other.context)
  ).toMatchObject({ items: [] });
  expect(await readIndex(other.context)).not.toContain(title);

  recordTurn(next.context, correction);
  const [newSource] = candidates.parse(
    await next.tools.sources.execute({}, next.context)
  );
  if (!newSource) throw new Error("Missing correction source.");
  const retainedSourceIndex = listed.findIndex(
    ({ kind }) => kind === "tool_result"
  );
  expect(
    await next.tools.save.execute(
      {
        id,
        expectedRevision: 1,
        title,
        body: correction,
        retainedSourceIndexes: [retainedSourceIndex],
        evidence: [{ sourceId: newSource.sourceId, quote: correction }],
      },
      { ...next.context, callId: "correct" }
    )
  ).toMatchObject({ revision: 2, status: "saved" });

  const last = await webChat("last");
  expect(await last.tools.read.execute({ id }, last.context)).toMatchObject({
    body: correction,
    sources: [{ text: passage }, { text: correction }],
    revision: 2,
  });
  expect(
    await last.tools.forget.execute(
      { id, expectedRevision: 2 },
      { ...last.context, callId: "forget" }
    )
  ).toMatchObject({ status: "forgotten" });
  expect(await last.tools.read.execute({ id }, last.context)).toBeNull();
  expect(
    await last.tools.find.execute({ query: "binding", offset: 0 }, last.context)
  ).toMatchObject({ items: [] });
  expect(await readIndex(last.context)).not.toContain(title);
});
