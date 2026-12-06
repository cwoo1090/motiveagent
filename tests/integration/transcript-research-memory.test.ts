import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { SessionStreamEvent } from "eve/client";
import {
  emptySessionView,
  foldEvents,
  type Fact,
  type JsonValue,
} from "eve/events";
import type { sessions } from "eve/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";
import conversationArchive from "@agent/hooks/conversation-archive";
import { readConversationTurns } from "@db/services/conversation-turns";
import { hookContextFor } from "@tests/helpers/hook-context";
import notesMemory from "@agent/memory/notes";
import {
  captureDeliveredTelegramTurn,
  captureAfterWebChatDelivery,
} from "@agent/lib/personal-memory-delivery";
import { runtimePersonalNoteNamespace } from "@agent/lib/personal-note-namespace";
import { searchPersonalTranscript } from "@agent/lib/personal-memory-transcript";
import { runPersonalDreaming } from "@agent/lib/process-personal-dreams";
import { drainPersonalMemoryCaptures } from "@agent/lib/process-personal-memory";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  forgetPersonalNote,
  readPersonalProfile,
  savePersonalNote,
} from "@db/services/personal-notes";
import { ensureScope } from "@db/services/scope";
import { claimSession } from "@db/services/sessions";
import { selectGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import { sentMessages } from "@shared/chat/webchat-deliveries";
import type * as Environment from "@shared/environment";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { toolContextFor } from "@tests/helpers/tool-context";

const attach = vi.hoisted(() => vi.fn<typeof sessions.attach>());
vi.mock("eve/server", () => ({ sessions: { attach } }));
vi.mock("@shared/environment", async (importOriginal) => {
  const actual = await importOriginal<typeof Environment>();
  return {
    ...actual,
    env: {
      ...actual.env,
      OPENROUTER_API_KEY: "test-only",
      MOTIVE_MEMORY_DREAMING: "1",
    },
  };
});

const client = new PGlite();
const database = drizzle(client, { schema });
const owner = accessScopeForUser("better-auth:transcript-test");
const key = "test-memory";
const sessionId = "cloudflare-chat";
const conversation = [
  ["ㅎㅇ", "어떤 종목이 궁금해요?"],
  ["크라우드플레어", "보유 중이세요, 아니면 신규 진입을 검토하세요?"],
  [
    "새로 보려고 해 근데 종가 말고 지금 가격도 좀 봐줘",
    "장전 가격과 종가를 비교해 볼게요.",
  ],
  ["ㅇㅇ 그리고 차트분석도 해줘", "차트를 어느 기간으로 볼까요?"],
  ["단기 스윙", "진입가와 손절 구간을 정할까요?"],
  ["구체적으로 잡아봐", "진입과 손절, 목표 구간을 나눴어요."],
  ["계획 잘 세워봐 손익비도 같이", "두 경우의 손익비를 비교했어요."],
  ["ㅇㅇ", "다음 장 흐름도 확인할게요."],
  ["너 나에 대해 뭘알아?", "이번 크라우드플레어 조사를 기억하고 있어요."],
] as const;
const standingPreference =
  "나는 종목을 분석할 때마다 손익비를 표로 보는 걸 선호해.";
const correctedPreference =
  "이제 나는 종목을 분석할 때마다 손익비를 표 대신 문장으로 보는 걸 선호해.";
const principal = {
  principalId: owner.userId,
  principalType: "user",
  authenticator: "authjs",
  attributes: { workspaceId: owner.workspaceId },
} as const;
const context = toolContextFor({
  sessionId,
  auth: { current: principal, initiator: principal },
});
const memory = {
  slot: "notes",
  scope: {
    key,
    namespace: runtimePersonalNoteNamespace(),
    value: [owner.workspaceId, owner.userId],
  },
};
const api = vi.fn<typeof fetch>();
const events: SessionStreamEvent[] = [];
const modes: string[] = [];
const reviewedQuestions: string[][] = [];
const payload = z.object({
  mode: z.enum(["turn", "session-review"]),
  currentSourceCount: z.number(),
  sources: z.array(z.object({ text: z.string() })),
  existing: z.array(
    z.object({ title: z.string(), sources: z.array(z.unknown()) })
  ),
});
const requestBody = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  // SAFETY: Both transports implement the same Drizzle PostgreSQL query API.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Isolated, migrated PGlite test database.
  vi.spyOn(Database, "db", "get").mockReturnValue(database as never);
}, 20_000);

beforeEach(async () => {
  await database.delete(schema.workspaces);
  await ensureScope(owner);
  await claimSession(owner, sessionId);
  await database.insert(schema.chats).values({
    sessionId,
    workspaceId: owner.workspaceId,
    channel: "channel:eve",
    title: "NET",
  });
  await selectGatewayModel(owner, openRouterHydrogen.id);
  api.mockReset();
  events.length = 0;
  modes.length = 0;
  reviewedQuestions.length = 0;
  attach.mockImplementation((id) => ({
    id,
    async *stream() {
      if (id === sessionId) yield* events;
    },
  }));
  vi.stubGlobal("fetch", api);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

function modelReply(output: JsonValue) {
  return Response.json({
    choices: [
      {
        message: { role: "assistant", content: JSON.stringify(output) },
        finish_reason: "stop",
      },
    ],
  });
}

// The model can cite only actual source texts provided by the memory workers.
// It deliberately proposes a new note in both paths to exercise DB deduplication.
function modelResponse(allowTurnWrite: boolean) {
  api.mockImplementation(async (_url, init) => {
    const { messages } = requestBody.parse(
      JSON.parse(z.string().parse(init?.body))
    );
    const message = messages.findLast((item) => item.role === "user");
    const { mode, sources, existing, currentSourceCount } = payload.parse(
      JSON.parse(z.string().parse(message?.content))
    );
    modes.push(mode);
    const current = sources[0]?.text;
    const title = "크라우드플레어 단기 스윙";
    const priorIndex = existing.findIndex((note) => note.title === title);
    const prior = existing[priorIndex];
    const scopeEvidence = [
      conversation[1][0],
      conversation[2][0],
      conversation[4][0],
    ];
    let requested: string[] = [];
    let target: number | null = null;
    if (mode === "session-review") {
      const fresh = sources
        .slice(0, currentSourceCount)
        .map((source) => source.text);
      reviewedQuestions.push(fresh);
      if (fresh.includes(conversation[6][0]))
        requested = [...scopeEvidence, conversation[3][0], conversation[6][0]];
    } else if (allowTurnWrite && current === conversation[4][0]) {
      requested = scopeEvidence;
    } else if (allowTurnWrite && current === conversation[6][0] && prior) {
      requested = [conversation[6][0]];
      target = priorIndex;
    }
    const evidence = requested.flatMap((excerpt) => {
      const sourceIndex = sources.findIndex(
        (source) => source.text === excerpt
      );
      return sourceIndex < 0 ? [] : [{ sourceIndex, excerpt }];
    });
    const proposedResearch =
      requested.length && evidence.length === requested.length
        ? {
            target,
            title,
            body: requested.includes(conversation[6][0])
              ? "크라우드플레어 신규 진입을 단기 스윙 관점에서 검토하며 손익비를 비교한다."
              : "크라우드플레어 신규 진입을 단기 스윙 관점에서 검토한다.",
            evidence,
            keep:
              target !== null && prior
                ? prior.sources.map((_, index) => index)
                : [],
          }
        : null;
    // Deliberately propose a profile even for the original ticker-scoped request.
    // Only a verified, standing user preference may reach the next chat.
    const profileTarget = existing.findIndex(
      (note) => note.title === standingPreference
    );
    const profiles = sources
      .slice(0, currentSourceCount)
      .flatMap((source, sourceIndex) => {
        const { text } = source;
        if (text === conversation[4][0]) {
          return [
            {
              dimension: "투자 기간",
              target: null,
              standingCue: text,
              evidence: { sourceIndex, excerpt: text },
            },
          ];
        }
        if (
          text !== conversation[6][0] &&
          text !== standingPreference &&
          text !== correctedPreference
        )
          return [];
        return [
          {
            dimension: "종목 분석의 손익비 표시 방식",
            target:
              text === correctedPreference && profileTarget >= 0
                ? profileTarget
                : null,
            standingCue:
              text === conversation[6][0]
                ? "손익비도 같이"
                : "종목을 분석할 때마다",
            evidence: { sourceIndex, excerpt: text },
          },
        ];
      });
    return mode === "session-review"
      ? modelReply({
          research: proposedResearch ? [proposedResearch] : [],
          profiles,
        })
      : modelReply({
          choice: proposedResearch
            ? { action: "research", ...proposedResearch }
            : { action: "skip", reason: "routine_request" },
        });
  });
}

function captureDeliveredTurn(sequence: number) {
  const turnId = `turn_${String(sequence)}`;
  return captureAfterWebChatDelivery({
    ...context,
    memory,
    operationId: turnId,
    turn: { id: turnId, sequence, input: [] },
  });
}

async function deliverConversation(
  messages: readonly (readonly [string, string])[] = conversation,
  telegram?: ReturnType<typeof telegramSession>,
  failedHandoff = false,
  extraTool?: { input: JsonValue; output: JsonValue }
) {
  const start = Date.now() - 60_000;
  const sequenceStart = events.filter(
    (event) => event.type === "turn.started"
  ).length;
  for (const [index, [question, answer]] of messages.entries()) {
    const sequence = sequenceStart + index;
    const turnId = `turn_${String(sequence)}`,
      deliveryId = `d-${String(sequence)}`,
      runId = `r-${String(sequence)}`,
      callId = `c-${String(sequence)}`;
    const scope = { turnId, runId };
    const output = { kind: "message", purpose: "final", text: answer };
    const facts: Fact[] = [
      {
        type: "delivery.admitted",
        data: {
          deliveryId,
          principal: {
            id: telegram?.owner.userId ?? owner.userId,
            type: "user",
          },
          source: { channel: telegram ? "channel:telegram" : "channel:eve" },
        },
      },
      {
        type: "turn.started",
        data: { turnId, cause: { deliveryId }, follows: null },
      },
      {
        type: "delivery.consumed",
        scope: { turnId },
        data: { turnId, deliveryId, parts: [{ kind: "text", text: question }] },
      },
      { type: "model.requested", data: { runId, owner: { turnId } } },
      ...(extraTool
        ? ([
            {
              type: "call.requested",
              scope,
              data: {
                callId: "portfolio",
                owner: { runId },
                capability: { kind: "tool", name: "read_portfolio" },
                input: extraTool.input,
              },
            },
            { type: "call.started", scope, data: { callId: "portfolio" } },
            {
              type: "call.settled",
              scope,
              data: {
                callId: "portfolio",
                outcome: "completed",
                output: extraTool.output,
              },
            },
          ] satisfies Fact[])
        : []),
      ...(failedHandoff
        ? ([
            {
              type: "call.requested",
              scope,
              data: {
                callId: "handoff",
                owner: { runId },
                capability: { kind: "tool", name: "start-chat-task" },
                input: { title: "Check evidence" },
              },
            },
            { type: "call.started", scope, data: { callId: "handoff" } },
            {
              type: "call.settled",
              scope,
              data: {
                callId: "handoff",
                outcome: "completed",
                output: { status: "not_started" },
              },
            },
          ] satisfies Fact[])
        : []),
      {
        type: "call.requested",
        scope,
        data: {
          callId,
          owner: { runId },
          capability: { kind: "tool", name: "send_message" },
          input: output,
        },
      },
      { type: "call.started", scope, data: { callId } },
      {
        type: "call.settled",
        scope,
        data: { callId, outcome: "completed", output },
      },
      {
        type: "turn.settled",
        scope: { turnId },
        data: { turnId, outcome: "completed" },
      },
    ];
    for (const fact of facts) {
      events.push({
        ...fact,
        meta: {
          at: new Date(start + sequence * 1000).toISOString(),
          endOfLine: true,
          position: { line: events.length, index: 0 },
        },
      });
    }
    const captured = telegram
      ? captureDeliveredTelegramTurn(
          {
            session: { ...telegram.session, turn: { id: turnId, sequence } },
            view: foldEvents(emptySessionView(), events),
          },
          turnId
        )
      : captureDeliveredTurn(sequence);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each delivered turn is recorded before the next is processed.
    await captured;
  }
}

function telegramSession(id: string, conversationId: string) {
  const investor = accessScopeForUser(`telegram:${id}`);
  const caller = {
    authenticator: "telegram-pilot",
    principalType: "user",
    principalId: investor.userId,
    attributes: {
      workspaceId: investor.workspaceId,
      conversationChannel: "telegram",
    },
  };
  const toolContext = toolContextFor({
    sessionId: conversationId,
    channel: { kind: "channel:telegram", metadata: {} },
    auth: { current: caller, initiator: caller },
  });
  return {
    ...toolContext,
    owner: investor,
    operationId: conversationId,
    memory: {
      slot: "notes",
      scope: {
        namespace: runtimePersonalNoteNamespace(),
        key: "eve-resolved",
        value: [investor.workspaceId, investor.userId],
      },
    },
    turn: { ...toolContext.session.turn, input: [] },
  };
}

it("keeps a delivered Telegram fallback after failed delegation out of the memory queue", async () => {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "1001");
  try {
    const chat = telegramSession("1001", "failed-handoff");
    await ensureScope(chat.owner);
    await claimSession(chat.owner, chat.session.id);
    await deliverConversation(
      [[standingPreference, "조사를 시작하지 못했어요."]],
      chat,
      true
    );
    expect(
      await database.select().from(schema.personalMemoryCaptures)
    ).toHaveLength(0);
    expect(api).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("recalls Telegram research and a stated profile after a dream review in a new conversation only for the invited owner", async () => {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "1001,2002");
  try {
    const first = telegramSession("1001", "first-telegram");
    const later = telegramSession("1001", "new-telegram");
    const other = telegramSession("2002", "another-user");
    const uninvited = telegramSession("3003", "uninvited");
    await ensureScope(first.owner);
    await claimSession(first.owner, first.session.id);
    await database.insert(schema.chats).values({
      sessionId: first.session.id,
      workspaceId: first.owner.workspaceId,
      channel: "channel:telegram",
      title: "NET",
    });
    attach.mockImplementation((id) => ({
      id,
      async *stream() {
        if (id === first.session.id) yield* events;
      },
    }));
    expect(notesMemory.scope(first)).toEqual(notesMemory.scope(later));
    expect(notesMemory.scope(other)).not.toEqual(notesMemory.scope(first));
    expect(notesMemory.scope(uninvited)).toBeNull();
    modelResponse(false);
    await deliverConversation(
      [...conversation.slice(0, 7), [standingPreference, "표로 볼게요."]],
      first
    );
    expect(await activeNotes()).toHaveLength(0);
    finishQuietPeriod();
    await runPersonalDreaming();
    const reviewed = await activeNotes();
    expect(reviewed).toHaveLength(2);
    expect(reviewed.map((note) => note.kind)).toEqual(
      expect.arrayContaining(["profile", "research"])
    );
    const { id } = z
      .object({ id: z.uuid() })
      .parse(reviewed.find((n) => n.kind === "research"));
    const recall = notesMemory.provider.recall["turn.started"];
    const read = async (session: ReturnType<typeof telegramSession>) =>
      (await recall(session))?.messages[0]?.content;
    const ownerIndex = await read(later);
    expect(ownerIndex).toContain(standingPreference);
    expect(ownerIndex).toContain("크라우드플레어 단기 스윙");
    expect(await read(other)).not.toContain(standingPreference);
    const ownerTools = await notesMemory.provider.tools(later);
    const foreignTools = await notesMemory.provider.tools(other);
    expect(await ownerTools?.read.execute({ id }, later)).toMatchObject({ id });
    expect(await foreignTools?.read.execute({ id }, other)).toBeNull();
    expect(await notesMemory.provider.tools(uninvited)).toBeNull();
    expect(await recall({ ...later, memory: other.memory })).toBeNull();

    await ensureScope(other.owner);
    await claimSession(other.owner, other.session.id);
    const otherPreference =
      "나는 기업 실적을 분석할 때마다 영업이익률 추이를 먼저 보고 싶어.";
    events.length = 0;
    api.mockResolvedValueOnce(
      modelReply({
        choice: {
          action: "profile",
          target: null,
          evidence: { sourceIndex: 0, excerpt: otherPreference },
        },
      })
    );
    await deliverConversation(
      [[otherPreference, "영업이익률부터 볼게요."]],
      other
    );
    expect(await read(telegramSession("2002", "second-fresh-chat"))).toContain(
      otherPreference
    );
    expect(await read(later)).not.toContain(otherPreference);
  } finally {
    vi.unstubAllEnvs();
  }
});

async function activeNotes() {
  const rows = await database.select().from(schema.personalNotes);
  return rows.flatMap((note) =>
    note.content
      ? [{ ...note.content, id: note.id, revision: note.revision }]
      : []
  );
}

function finishQuietPeriod() {
  if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 20 * 60_000);
}

it("records why each ordinary turn was skipped and logs only committed skip metadata", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const price = "NET의 현재가만 확인해 줘.";
  const scoped = "이번 분석에서만 손익비를 표로 보여줘.";
  const answer = "종목과 관련한 테스트 답변입니다.";
  const profile = (excerpt: string) =>
    modelReply({
      choice: {
        action: "profile",
        target: null,
        evidence: { sourceIndex: 0, excerpt },
      },
    });
  try {
    api
      .mockResolvedValueOnce(
        modelReply({ choice: { action: "skip", reason: "price_lookup" } })
      )
      .mockResolvedValueOnce(profile(scoped))
      .mockResolvedValueOnce(profile(standingPreference))
      .mockResolvedValueOnce(profile(standingPreference));
    await deliverConversation([
      [price, answer],
      [scoped, answer],
      [standingPreference, answer],
      [standingPreference, answer],
    ]);
    expect(api).toHaveBeenCalledTimes(4);
    const rows = await database
      .select()
      .from(schema.personalMemoryCaptures)
      .orderBy(schema.personalMemoryCaptures.turnSequence);
    expect(
      rows.map(({ disposition, skipReason }) => [disposition, skipReason])
    ).toEqual([
      ["skipped", "model.price_lookup"],
      ["skipped", "code.ineligible_profile"],
      ["applied", null],
      ["skipped", "code.duplicate"],
    ]);
    const prefix = "[personal-memory] ";
    const logged = info.mock.calls.map((args) => {
      const [line] = z.tuple([z.string().startsWith(prefix)]).parse(args);
      expect(line.split("\n")).toHaveLength(1);
      return z.json().parse(JSON.parse(line.slice(prefix.length)));
    });
    const messages = [
      "건너뜀 · 단순 시세 조회로 판단",
      "저장 제외 · 프로필에 필요한 직접 발언 조건을 충족하지 않음",
      "저장 제외 · 같은 내용이 기존 노트에 있음",
    ];
    // Exact equality excludes raw messages and all extra provider fields.
    expect(logged).toEqual(
      rows
        .filter((row) => row.disposition === "skipped")
        .map((row, index) => ({
          sessionId: row.sessionId,
          turnId: row.turnId,
          captureId: row.id,
          reason: row.skipReason,
          message: messages[index],
        }))
    );
    await captureDeliveredTurn(0);
    await captureDeliveredTurn(2);
    await drainPersonalMemoryCaptures();
    expect(api).toHaveBeenCalledTimes(4);
    expect(info).toHaveBeenCalledTimes(3);
    expect(await activeNotes()).toHaveLength(1);
  } finally {
    info.mockRestore();
  }
});

it("keeps the delivered reply when the immediate writer fails and applies the due retry once", async () => {
  const answer = "앞으로 손익비는 표로 정리할게요.";
  api
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      modelReply({
        choice: {
          action: "profile",
          target: null,
          evidence: { sourceIndex: 0, excerpt: standingPreference },
        },
      })
    );
  await expect(
    deliverConversation([[standingPreference, answer]])
  ).resolves.toBeUndefined();
  const view = foldEvents(emptySessionView(), events);
  expect(sentMessages(view).get("turn_0:assistant")).toMatchObject([
    { parts: [{ type: "text", text: answer }] },
  ]);
  const [pending] = await database.select().from(schema.personalMemoryCaptures);
  expect(pending).toMatchObject({
    disposition: "pending",
    attempts: 1,
    skipReason: null,
  });
  if (!pending) throw new Error("Missing retryable capture.");
  expect(await activeNotes()).toHaveLength(0);
  await captureDeliveredTurn(0);
  await drainPersonalMemoryCaptures();
  expect(api).toHaveBeenCalledTimes(1);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(pending.availableAt.getTime() + 1);
  await drainPersonalMemoryCaptures();
  await captureDeliveredTurn(0);
  await drainPersonalMemoryCaptures();
  expect(api).toHaveBeenCalledTimes(2);
  const rows = await database.select().from(schema.personalMemoryCaptures);
  expect(
    rows.map(({ id, disposition, attempts }) => ({ id, disposition, attempts }))
  ).toEqual([{ id: pending.id, disposition: "applied", attempts: 2 }]);
  expect(
    (await readPersonalProfile(owner, key)).items.map((note) => note.statement)
  ).toEqual([standingPreference]);
});

it("does not emit a skip line if the transaction fails at commit", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  await client.exec(`
    CREATE FUNCTION reject_test_skip() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'simulated commit failure'; END $$;
    CREATE CONSTRAINT TRIGGER reject_test_skip
      AFTER UPDATE ON personal_memory_captures DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.disposition = 'skipped') EXECUTE FUNCTION reject_test_skip();
  `);
  try {
    api.mockResolvedValueOnce(
      modelReply({ choice: { action: "skip", reason: "acknowledgment" } })
    );
    await deliverConversation([conversation[7]]);
    const [capture] = await database
      .select()
      .from(schema.personalMemoryCaptures);
    expect(capture).toMatchObject({
      disposition: "pending",
      attempts: 1,
      skipReason: null,
    });
    expect(info).not.toHaveBeenCalled();
    expect(api).toHaveBeenCalledTimes(1);
  } finally {
    info.mockRestore();
    await client.exec(
      "DROP TRIGGER reject_test_skip ON personal_memory_captures; DROP FUNCTION reject_test_skip();"
    );
  }
});

it.each([false, true])(
  "recovers one research note from the raw NET transcript, respecting earlier turn writes (%s)",
  async (allowTurnWrite) => {
    modelResponse(allowTurnWrite);
    await deliverConversation();
    const captures = await database
      .select()
      .from(schema.personalMemoryCaptures);
    expect(captures).toHaveLength(9);
    expect(
      captures.filter((row) => row.disposition === "skipped")
    ).toHaveLength(allowTurnWrite ? 7 : 9);
    const turnNotes = await activeNotes();
    expect(
      turnNotes.map((note) => ({
        kind: note.kind,
        includesRiskReward: note.body.includes("손익비"),
      }))
    ).toEqual(
      allowTurnWrite ? [{ kind: "research", includesRiskReward: true }] : []
    );
    expect(modes).not.toContain("session-review");
    finishQuietPeriod();
    await runPersonalDreaming();
    await runPersonalDreaming();
    expect(reviewedQuestions).toEqual([
      conversation.slice(0, 8).map(([question]) => question),
      [conversation[8][0]],
    ]);
    const [checkpoint] = await database
      .select()
      .from(schema.personalTranscriptReviews);
    expect(checkpoint?.throughOrdinal).toBe(
      Math.max(...captures.map((row) => row.ordinal))
    );
    await runPersonalDreaming();
    expect(reviewedQuestions).toHaveLength(2);
    const notes = await activeNotes();
    expect(notes).toHaveLength(1);
    expect((await readPersonalProfile(owner, key)).items).toHaveLength(0);
    expect(notes[0]).toMatchObject({
      kind: "research",
      title: "크라우드플레어 단기 스윙",
    });
    expect(notes[0]?.sources.map((source) => source.text)).toEqual(
      expect.arrayContaining([
        conversation[1][0],
        conversation[3][0],
        conversation[4][0],
        conversation[6][0],
      ])
    );
    expect(
      await database.select().from(schema.personalDreamInsights)
    ).toHaveLength(0);
  }
);

it("recovers an explicitly stated preference alongside research, then revises and forgets the same profile", async () => {
  modelResponse(false);
  await deliverConversation([
    ...conversation.slice(0, 7),
    [standingPreference, "표로 볼게요."],
  ]);
  expect(await activeNotes()).toHaveLength(0);
  finishQuietPeriod();
  await runPersonalDreaming();
  expect(
    (await activeNotes()).filter((note) => note.kind === "research")
  ).toHaveLength(1);
  const first = await readPersonalProfile(owner, key);
  expect(first.items.map((note) => note.statement)).toEqual([
    standingPreference,
  ]);

  await deliverConversation([
    [correctedPreference, "앞으로 문장으로 정리할게요."],
  ]);
  finishQuietPeriod();
  await runPersonalDreaming();
  await runPersonalDreaming();
  const updated = await readPersonalProfile(owner, key);
  expect(updated.items.map((note) => note.statement)).toEqual([
    correctedPreference,
  ]);
  const current = updated.items[0];
  if (!current) throw new Error("Missing revised preference.");
  expect(current.id).toBe(first.items[0]?.id);
  expect(
    (await activeNotes()).filter((note) => note.kind === "research")
  ).toHaveLength(1);
  await forgetPersonalNote(
    owner,
    key,
    { id: current.id, expectedRevision: current.revision },
    "forget-profile"
  );
  finishQuietPeriod();
  await runPersonalDreaming();
  expect((await readPersonalProfile(owner, key)).items).toHaveLength(0);
  expect((await activeNotes()).map((note) => note.kind)).toEqual(["research"]);
});

it("backfills a missed standing preference after the prior release already reviewed research", async () => {
  modelResponse(true);
  await deliverConversation([
    ...conversation.slice(0, 7),
    [standingPreference, "알겠어요."],
  ]);
  const before = await activeNotes();
  expect(before.map((note) => note.kind)).toEqual(["research"]);
  const captures = await database.select().from(schema.personalMemoryCaptures);
  const latest = Math.max(...captures.map((row) => row.ordinal));
  // An installed research-only release left this cursor at the end of the session.
  // The new profile cursor defaults to zero when the schema is migrated.
  await database.insert(schema.personalTranscriptReviews).values({
    ...owner,
    scopeKey: key,
    sessionId,
    throughOrdinal: latest,
    availableAt: new Date(),
  });
  finishQuietPeriod();
  await runPersonalDreaming();
  expect(
    (await readPersonalProfile(owner, key)).items.map((note) => note.statement)
  ).toEqual([standingPreference]);
  expect(
    (await activeNotes()).filter((note) => note.kind === "research")
  ).toEqual(before);
  const [checkpoint] = await database
    .select()
    .from(schema.personalTranscriptReviews);
  expect(checkpoint).toMatchObject({
    throughOrdinal: latest,
    profileThroughOrdinal: latest,
  });
  await runPersonalDreaming();
  expect(reviewedQuestions).toHaveLength(1);
});

it("retries a failed transcript review without advancing the cursor or duplicating the recovered note", async () => {
  modelResponse(false);
  await deliverConversation();
  finishQuietPeriod();
  api.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await runPersonalDreaming();
  const [retry] = await database
    .select()
    .from(schema.personalTranscriptReviews);
  expect(retry).toMatchObject({
    throughOrdinal: 0,
    attempts: 1,
    leaseToken: null,
  });
  expect(await activeNotes()).toHaveLength(0);
  if (!retry) throw new Error("Missing transcript retry.");
  vi.setSystemTime(retry.availableAt.getTime() + 1);
  await runPersonalDreaming();
  await runPersonalDreaming();
  await runPersonalDreaming();
  expect(reviewedQuestions).toEqual([
    conversation.slice(0, 8).map(([question]) => question),
    [conversation[8][0]],
  ]);
  expect(await activeNotes()).toHaveLength(1);
});

it("finds owned user messages in an earlier chat even when automatic capture skipped the research note", async () => {
  modelResponse(false);
  await deliverConversation();
  expect(await activeNotes()).toHaveLength(0);
  const result = await searchPersonalTranscript(
    owner,
    key,
    "later-chat",
    "크라우드플레어",
    context.abortSignal
  );
  expect(result).toMatchObject({ sessionId });
  expect(JSON.stringify(result)).toContain(conversation[4][0]);
  expect(JSON.stringify(result)).not.toContain(conversation[4][1]);
  await expect(
    searchPersonalTranscript(
      accessScopeForUser("better-auth:other-user"),
      key,
      "later-chat",
      "크라우드플레어",
      context.abortSignal
    )
  ).resolves.toBeNull();
  await expect(
    searchPersonalTranscript(
      owner,
      key,
      sessionId,
      "크라우드플레어",
      context.abortSignal
    )
  ).resolves.toBeNull();
});

it("pages through a single Telegram chat to find an older research question", async () => {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "1001");
  try {
    const chat = telegramSession("1001", "long-telegram-chat");
    await ensureScope(chat.owner);
    await claimSession(chat.owner, chat.session.id);
    await database.insert(schema.chats).values({
      sessionId: chat.session.id,
      workspaceId: chat.owner.workspaceId,
      channel: "channel:telegram",
      title: "Telegram",
    });
    attach.mockImplementation((id) => ({
      id,
      async *stream() {
        if (id === chat.session.id) yield* events;
      },
    }));
    modelResponse(false);
    await deliverConversation(
      [
        conversation[1],
        conversation[2],
        ...Array.from(
          { length: 50 },
          (_, i) =>
            [`잠깐 확인하는 질문 ${String(i + 1)}`, "확인했어요."] as const
        ),
      ],
      chat
    );
    expect(await activeNotes()).toHaveLength(0);
    const tools = await notesMemory.provider.tools(chat);
    if (!tools || !("search_history" in tools))
      throw new Error("Missing Telegram history tool.");
    const query = "크라우드플레어";
    const first = await tools.search_history.execute({ query }, chat);
    const { nextBefore } = z
      .object({ nextBefore: z.int().positive() })
      .parse(first);
    expect(first).toMatchObject({ turns: [] });
    const older = await tools.search_history.execute(
      { query, before: nextBefore },
      chat
    );
    expect(older).toMatchObject({ sessionId: chat.session.id });
    expect(JSON.stringify(older)).toContain(conversation[2][0]);

    const reset = telegramSession("1001", "after-reset");
    const resetTools = await notesMemory.provider.tools(reset);
    if (!resetTools || !("search_history" in resetTools))
      throw new Error("Missing Telegram history tool.");
    await expect(
      resetTools.search_history.execute({ query }, reset)
    ).resolves.toBeNull();
  } finally {
    vi.unstubAllEnvs();
  }
}, 20_000);

it.each(["corrected", "forgotten"] as const)(
  "fences %s evidence in both history search and dreaming",
  async (edit) => {
    modelResponse(true);
    await deliverConversation();
    const [note] = await activeNotes();
    if (!note) throw new Error("Expected the turn worker to create a note.");
    const target = { id: note.id, expectedRevision: note.revision };
    const result =
      edit === "forgotten"
        ? await forgetPersonalNote(owner, key, target, "explicit-forget")
        : await savePersonalNote(
            owner,
            key,
            {
              ...target,
              kind: "research",
              title: note.title,
              body: "이전 단기 진입 계획을 철회하고 다음 실적 발표만 지켜보기로 정정했다.",
              sources: [],
              retainedSourceIndexes: [0],
            },
            "explicit-correction"
          );
    expect(result.status).toBe(edit === "forgotten" ? "forgotten" : "saved");
    await expect(
      searchPersonalTranscript(
        owner,
        key,
        "later-chat",
        "크라우드플레어",
        context.abortSignal
      )
    ).resolves.toBeNull();
    finishQuietPeriod();
    await runPersonalDreaming();
    await runPersonalDreaming();
    expect(await activeNotes()).toHaveLength(edit === "forgotten" ? 0 : 1);
    expect(
      await database.select().from(schema.personalDreamInsights)
    ).toHaveLength(0);
  }
);

it.each(["web", "telegram"] as const)(
  "reviews a %s conversation and original tool data from Postgres eight days after capture",
  async (channel) => {
    vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "1001");
    const telegram =
      channel === "telegram"
        ? telegramSession("1001", "archive-telegram")
        : undefined;
    const subject = telegram?.owner ?? owner;
    const id = telegram?.session.id ?? sessionId;
    if (telegram) {
      await ensureScope(subject);
      await claimSession(subject, id);
      await database.insert(schema.chats).values({
        sessionId: id,
        workspaceId: subject.workspaceId,
        channel: "channel:telegram",
        title: "Archive",
      });
      await selectGatewayModel(subject, openRouterHydrogen.id);
    }
    modelResponse(false);
    attach.mockImplementation((requestedSession) => ({
      id: requestedSession,
      async *stream({ startIndex = 0 } = {}) {
        yield* events.slice(startIndex);
      },
    }));
    const answer = "과거 조회 결과입니다. ".repeat(290).trim();
    const original = {
      symbol: "005930",
      result: "observed-at-the-time",
      page: "evidence".repeat(3000) + "archived-tail-marker",
    };
    await deliverConversation(
      [["내 보유 종목을 확인해줘", answer]],
      telegram,
      false,
      {
        input: { symbol: "005930", accessToken: "test-secret-never-archive" },
        output: original,
      }
    );
    const view = foldEvents(emptySessionView(), events);
    const ctx = hookContextFor({
      sessionId: id,
      turnId: "turn_0",
      view,
      auth: (telegram ?? context).session.auth,
      channel: {
        kind: telegram ? "channel:telegram" : "channel:eve",
        metadata: {},
      },
    });
    const event = {
      type: "turn.settled",
      data: { turnId: "turn_0", outcome: "completed" },
    } as const;
    await conversationArchive.events["turn.settled"]?.(event, ctx);
    await conversationArchive.events["turn.settled"]?.(event, ctx);
    const [stored] = await readConversationTurns(subject, id, ["turn_0"]);
    expect(stored?.transcript.answers.join(" ").replace(/\s+/gu, " ")).toBe(
      answer
    );
    expect(
      stored?.transcript.toolCalls.find((call) => call.name === "send_message")
        ?.input
    ).toMatchObject({ text: answer });
    expect(stored?.transcript.toolCalls).toContainEqual(
      expect.objectContaining({
        name: "read_portfolio",
        input: { symbol: "005930", accessToken: "[redacted]" },
        output: original,
      })
    );
    expect(JSON.stringify(stored)).not.toContain("test-secret-never-archive");
    expect(
      await readConversationTurns({ ...subject, userId: "other" }, id, [
        "turn_0",
      ])
    ).toEqual([]);
    expect(await database.select().from(schema.conversationTurns)).toHaveLength(
      1
    );
    events.length = 0;
    attach.mockClear();
    attach.mockImplementation(() => {
      throw new Error("Eve history expired");
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);
    api.mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "read-result-tail",
                  type: "function",
                  function: {
                    name: "read_archived_evidence",
                    arguments: JSON.stringify({
                      turnSequence: 0,
                      part: "result",
                      callId: "portfolio",
                      offset: 23500,
                    }),
                  },
                },
              ],
            },
          },
        ],
      })
    );
    await runPersonalDreaming();
    expect(attach).not.toHaveBeenCalled();
    expect(reviewedQuestions).toContainEqual(["내 보유 종목을 확인해줘"]);
    const bodies = api.mock.calls.map(([, init]) =>
      z.string().parse(init?.body)
    );
    expect(
      bodies.some(
        (body) =>
          body.includes("archived-tail-marker") &&
          body.includes("read-result-tail")
      )
    ).toBe(true);
    expect(
      bodies.some(
        (body) =>
          body.includes("observed-at-the-time") &&
          body.includes("read_portfolio")
      )
    ).toBe(true);
  }
);

it("backfills an unarchived legacy turn before the next dream and clears the pending receipt", async () => {
  modelResponse(false);
  await deliverConversation([
    ["지난주에 어떤 차트를 봤지?", "주간 차트를 봤어요."],
  ]);
  expect(await database.select().from(schema.conversationTurns)).toHaveLength(
    0
  );
  // The owner is still active, so only the archive recovery should read this turn.
  await runPersonalDreaming();
  const [row] = await readConversationTurns(owner, sessionId, ["turn_0"]);
  expect(row?.transcript.users[0]?.text).toBe("지난주에 어떤 차트를 봤지?");
  const [receipt] = await database.select().from(schema.personalMemoryCaptures);
  expect(receipt?.archiveCheckAt).toBeNull();
  expect(reviewedQuestions).toHaveLength(0);
  await database.delete(schema.agentSessions);
  expect(await database.select().from(schema.conversationTurns)).toHaveLength(
    0
  );
});
