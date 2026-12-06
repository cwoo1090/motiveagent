import type { SessionStreamEvent } from "eve/client";
import type { Fact, JsonObject } from "eve/events";
import type { sessions } from "eve/server";
import { beforeEach, expect, it, vi } from "vitest";
import { viewOf } from "@tests/helpers/session-view";
import {
  readConversationTurns,
  storeConversationTurns,
} from "@db/services/conversation-turns";
import {
  archiveConversationTurn,
  readMemoryTranscript,
} from "@agent/lib/personal-memory-transcript";
import { isSessionOwned } from "@db/services/sessions";
import { accessScopeForUser } from "@shared/identity/access-scope";

vi.mock("@db/services/sessions", () => ({
  isSessionOwned: vi.fn<typeof isSessionOwned>(),
}));
vi.mock("@db/services/conversation-turns", () => ({
  readConversationTurns: vi
    .fn<typeof readConversationTurns>()
    .mockResolvedValue([]),
  storeConversationTurns: vi
    .fn<typeof storeConversationTurns>()
    .mockResolvedValue(undefined),
}));
const attach = vi.hoisted(() => vi.fn<typeof sessions.attach>());
vi.mock("eve/server", () => ({ sessions: { attach } }));
const scope = accessScopeForUser("user-one");
const date = "2026-12-01T10:00:00.000Z";
const signal = new AbortController().signal;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isSessionOwned).mockResolvedValue(true);
});

function exchange(
  turnId: string,
  question = "Which sector rose?",
  answer: string | string[] = "Semiconductors.",
  owner = scope.userId,
  channel: "channel:eve" | "channel:telegram" = "channel:eve"
): Fact[] {
  const deliveryId = "delivery-" + turnId;
  const runId = "run-" + turnId;
  const callId = "call-" + turnId;
  const output: JsonObject = {
    kind: "message",
    purpose: "final",
    ...(Array.isArray(answer) ? { bubbles: answer } : { text: answer }),
  };
  return [
    {
      type: "delivery.admitted",
      data: {
        deliveryId,
        principal: { id: owner, type: "user" },
        source: { channel },
      },
    },
    {
      type: "turn.started",
      data: { turnId, cause: { deliveryId }, follows: null },
    },
    {
      type: "delivery.consumed",
      scope: { turnId },
      data: { deliveryId, turnId, parts: [{ kind: "text", text: question }] },
    },
    { type: "model.requested", data: { runId, owner: { turnId } } },
    {
      type: "call.requested",
      scope: { turnId, runId },
      data: {
        callId,
        owner: { runId },
        capability: { kind: "tool", name: "send_message" },
        input: output,
      },
    },
    { type: "call.started", scope: { turnId, runId }, data: { callId } },
    {
      type: "call.settled",
      scope: { turnId, runId },
      data: { callId, outcome: "completed", output },
    },
    { type: "turn.settled", data: { turnId, outcome: "completed" } },
  ] satisfies Fact[];
}

function stream(facts: (Fact | Fact[])[]) {
  const lines = facts.map((entry, line) => {
    const commit = Array.isArray(entry) ? entry : [entry];
    const events: SessionStreamEvent[] = [];
    for (const [index, fact] of commit.entries()) {
      events.push({
        ...fact,
        meta: {
          position: { line, index },
          at: date,
          endOfLine: index === commit.length - 1,
        },
      });
    }
    return events;
  });
  const starts: number[] = [];
  attach.mockImplementation((id) => ({
    id,
    async *stream({ startIndex = 0 } = {}) {
      starts.push(startIndex);
      yield* lines.slice(startIndex).flat();
    },
  }));
  return starts;
}

it("reads earlier admissions across pages, returns exact chronological user evidence and only the displayed answer", async () => {
  const old = exchange("old");
  const admission = old.splice(0, 1);
  const padding: Fact[] = Array.from({ length: 650 }, (_, i) => ({
    type: "delivery.admitted",
    data: { deliveryId: "unrelated-" + String(i) },
  }));
  const starts = stream([
    ...admission,
    ...padding,
    ...old,
    ...exchange("unselected"),
    ...exchange("recent", "What drove that?", "Chip demand improved."),
  ]);
  const result = await readMemoryTranscript(
    scope,
    "session",
    [
      { turnId: "recent", turnSequence: 5 },
      { turnId: "old", turnSequence: 3 },
    ],
    signal
  );
  expect(starts.length).toBeGreaterThan(1);
  expect(result).toEqual([
    {
      turnId: "old",
      turnSequence: 3,
      users: [
        {
          kind: "user_message",
          sessionId: "session",
          sourceId: "message:delivery-old",
          observedAt: date,
          text: "Which sector rose?",
        },
      ],
      answer: "Semiconductors.",
    },
    {
      turnId: "recent",
      turnSequence: 5,
      users: [
        {
          kind: "user_message",
          sessionId: "session",
          sourceId: "message:delivery-recent",
          observedAt: date,
          text: "What drove that?",
        },
      ],
      answer: "Chip demand improved.",
    },
  ]);
});

it("keeps Telegram answer bubbles and the follow-up in order as context, with evidence from the user only", async () => {
  const investor = accessScopeForUser("telegram:123");
  const question = "공급계약의 공시 금액을 알고 싶어.";
  const answer = [
    "공시에는 계약 총액이 나와 있어요.",
    "공급 기간별 금액은 공개되지 않았어요.",
    "이전 계약과 비교해 볼까요?",
  ];
  const restricted = [...answer, "Please do not retain this conversation."];
  stream([
    ...exchange(
      "turn_0",
      question,
      answer,
      investor.userId,
      "channel:telegram"
    ),
    ...exchange(
      "turn_1",
      question,
      restricted,
      investor.userId,
      "channel:telegram"
    ),
  ]);
  const result = await readMemoryTranscript(
    investor,
    "telegram-session",
    [
      { turnId: "turn_0", turnSequence: 0 },
      { turnId: "turn_1", turnSequence: 1 },
    ],
    signal
  );
  expect(result).toEqual([
    {
      turnId: "turn_0",
      turnSequence: 0,
      answer: answer.join("\n\n"),
      users: [
        {
          kind: "user_message",
          sessionId: "telegram-session",
          sourceId: "message:delivery-turn_0",
          observedAt: date,
          text: question,
        },
      ],
    },
  ]);
});

it("retains a direct request to remember a preference when no memory edit occurred", async () => {
  const request = "앞으로 단기 진입 계획에는 손익비를 먼저 보여줘. 기억해줘.";
  stream(exchange("preference", request, "알겠어요."));
  const transcript = await readMemoryTranscript(
    scope,
    "session",
    [{ turnId: "preference", turnSequence: 0 }],
    signal
  );
  expect(transcript[0]?.users.map((source) => source.text)).toEqual([request]);
});

it("never reuses opted-out, edited, non-owner or mixed-private exchanges", async () => {
  const foreign = exchange(
    "foreign",
    "Which sector rose?",
    "Semiconductors.",
    "another-user"
  );
  const edit = exchange("edit");
  edit.splice(4, 0, {
    type: "call.requested",
    scope: { turnId: "edit", runId: "run-edit" },
    data: {
      callId: "edit-note",
      owner: { runId: "run-edit" },
      capability: { kind: "tool", name: "notes__save" },
      input: {},
    },
  });
  stream([
    ...foreign,
    ...edit,
    ...exchange("private", "Don't remember this."),
    ...exchange(
      "unsafe",
      "Tell me the result.",
      "Review https://example.com/file?token=secret"
    ),
    ...exchange("correction", "내가 보려던 건 지주회사였어.", "확인했어요."),
  ]);
  const origins = ["private", "edit", "foreign", "unsafe", "correction"].map(
    (turnId, turnSequence) => ({ turnId, turnSequence })
  );
  expect(await readMemoryTranscript(scope, "session", origins, signal)).toEqual(
    []
  );
});

it("reports missing authorized turns or admissions so a worker cannot finish a partial scan", async () => {
  stream(exchange("known").slice(1));
  await expect(
    readMemoryTranscript(
      scope,
      "session",
      [{ turnId: "known", turnSequence: 2 }],
      signal
    )
  ).rejects.toThrow("unavailable");
  await expect(
    readMemoryTranscript(
      scope,
      "session",
      [{ turnId: "absent", turnSequence: 1 }],
      signal
    )
  ).rejects.toThrow("unavailable");
  vi.mocked(isSessionOwned).mockResolvedValue(false);
  attach.mockClear();
  await expect(
    readMemoryTranscript(
      scope,
      "session",
      [{ turnId: "known", turnSequence: 2 }],
      signal
    )
  ).rejects.toThrow("workspace");
  expect(attach).not.toHaveBeenCalled();
});

it("finishes historical gaps only after a complete scan finds a later committed turn", async () => {
  stream([...exchange("turn_1").slice(1), ...exchange("turn_4")]);
  const origins = [0, 1, 4].map((n) => ({
    turnId: `turn_${String(n)}`,
    turnSequence: n,
  }));
  const result = await readMemoryTranscript(scope, "session", origins, signal);
  expect(result.map((t) => t.turnId)).toEqual(["turn_4"]);
  expect(
    await readMemoryTranscript(scope, "session", origins.slice(0, 2), signal)
  ).toEqual([]);
  await expect(
    readMemoryTranscript(
      scope,
      "session",
      [{ turnId: "turn_5", turnSequence: 5 }],
      signal
    )
  ).rejects.toThrow("unavailable");
});

it("propagates transport failure even when a later turn has already been seen", async () => {
  const failure = new Error("History transport interrupted.");
  attach.mockImplementation((id) => ({
    id,
    async *stream() {
      yield* [];
      throw failure;
    },
  }));
  await expect(
    readMemoryTranscript(
      scope,
      "session",
      [{ turnId: "turn_0", turnSequence: 0 }],
      signal
    )
  ).rejects.toBe(failure);
});

it("keeps a delegated research question whose eventual child response has no parent answer bubble", async () => {
  const facts = exchange("delegated");
  for (const [index, event] of facts.entries()) {
    if (event.type === "call.requested")
      facts[index] = {
        ...event,
        data: {
          ...event.data,
          capability: { kind: "tool", name: "start-chat-task" },
          input: { title: "Research", acknowledgement: "Working on it." },
        },
      };
    if (event.type === "call.settled")
      facts[index] = {
        ...event,
        data: {
          ...event.data,
          output: { status: "running", taskId: "task-123" },
        },
      };
  }
  stream(facts);
  const result = await readMemoryTranscript(
    scope,
    "session",
    [{ turnId: "delegated", turnSequence: 1 }],
    signal
  );
  expect(result[0]?.answer).toBe("");
  expect(result[0]?.users[0]?.text).toBe("Which sector rose?");
});

it("reconstructs real Eve commits with multiple facts on both admission and settlement lines", async () => {
  const facts = exchange("turn_0");
  const settlement = facts.pop();
  if (!settlement) throw new Error("Missing settlement fixture.");
  const commit: Fact[] = [
    settlement,
    {
      type: "delivery.settled",
      data: {
        deliveryId: "delivery-turn_0",
        turnId: "turn_0",
        outcome: "handled",
      },
    },
  ];
  stream([facts.slice(0, 3), ...facts.slice(3), commit, ...exchange("turn_1")]);
  const result = await readMemoryTranscript(
    scope,
    "session",
    [
      { turnId: "turn_0", turnSequence: 0 },
      { turnId: "turn_1", turnSequence: 1 },
    ],
    signal
  );
  expect(result.map((turn) => turn.answer)).toEqual([
    "Semiconductors.",
    "Semiconductors.",
  ]);
});

it("archives full referenced tool values and a failed call without recording another owner's data or opted-out messages", async () => {
  const origin = { turnId: "test", turnSequence: 1 };
  const facts = exchange("test");
  const scopeIds = { turnId: "test", runId: "run-test" };
  const input = { original: "a".repeat(9000), clientSecret: "hidden-value" };
  const output = {
    page: "p".repeat(10000),
    liveViewUrl: "https://test.kernel.sh/browser/live/token",
  };
  const requested = {
    callId: "lookup",
    owner: { runId: "run-test" },
    capability: { kind: "tool", name: "lookup" },
  } as const;
  const live: Fact[] = [
    { type: "call.requested", scope: scopeIds, data: { ...requested, input } },
    { type: "call.started", scope: scopeIds, data: { callId: "lookup" } },
    {
      type: "call.settled",
      scope: scopeIds,
      data: { callId: "lookup", outcome: "completed", output },
    },
    {
      type: "call.requested",
      scope: scopeIds,
      data: { ...requested, callId: "failed", input: null },
    },
    {
      type: "call.settled",
      scope: scopeIds,
      data: {
        callId: "failed",
        outcome: "failed",
        error: { code: "NO_DATA", message: "Missing ticker" },
      },
    },
  ];
  facts.splice(4, 0, ...live);
  stream(facts);
  const projected = facts.map((f): Fact => {
    if (f.type === "call.requested" && f.data.callId === "lookup")
      return {
        type: f.type,
        scope: f.scope,
        data: { ...requested, inputRef: { ref: "input-ref" } },
      };
    if (f.type === "call.settled" && f.data.callId === "lookup")
      return {
        type: f.type,
        scope: f.scope,
        data: {
          callId: "lookup",
          outcome: "completed",
          outputRef: { ref: "output-ref" },
        },
      } as const;
    return f;
  });
  await archiveConversationTurn(
    scope,
    "session",
    origin,
    viewOf(projected.map((f) => [f])),
    signal
  );
  const stored = vi.mocked(storeConversationTurns).mock.calls[0]?.[2][0]
    ?.transcript;
  expect(stored?.toolCalls).toContainEqual(
    expect.objectContaining({
      name: "lookup",
      input: { ...input, clientSecret: "[redacted]" },
      output: { ...output, liveViewUrl: "[redacted]" },
    })
  );
  expect(stored?.toolCalls).toContainEqual(
    expect.objectContaining({
      callId: "failed",
      input: null,
      outcome: "failed",
      error: { code: "NO_DATA", message: "Missing ticker" },
    })
  );
  vi.mocked(storeConversationTurns).mockClear();
  for (const conversation of [
    exchange("test", "이건 저장하지 마"),
    exchange("test", "Other user", "Hello", "another"),
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Verify both excluded origins.
    await archiveConversationTurn(
      scope,
      "session",
      origin,
      viewOf(conversation.map((f) => [f])),
      signal
    );
  }
  expect(storeConversationTurns).not.toHaveBeenCalled();
});

it("still returns archived evidence when a legacy turn in the same batch has expired", async () => {
  vi.mocked(readConversationTurns).mockResolvedValueOnce([
    {
      turnId: "saved",
      turnSequence: 1,
      transcript: {
        outcome: "completed",
        users: [],
        answers: ["Saved answer"],
        attachments: [],
        progress: [],
        toolCalls: [],
        reviewable: true,
      },
    },
  ]);
  attach.mockImplementation(() => {
    throw Object.assign(new Error("expired"), { status: 410 });
  });
  const turns = await readMemoryTranscript(
    scope,
    "session",
    [
      { turnId: "missing", turnSequence: 0 },
      { turnId: "saved", turnSequence: 1 },
    ],
    signal
  );
  expect(turns.map((t) => t.answer)).toEqual(["Saved answer"]);
});
