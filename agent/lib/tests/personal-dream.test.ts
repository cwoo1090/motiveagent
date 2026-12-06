import type { JsonValue } from "eve/events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewPersonalDream } from "@agent/lib/personal-dream";
import { getGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import type {
  DreamCitation,
  DreamConnection,
  DreamNote,
} from "@shared/personal-memory/dreaming";
import type * as Environment from "@shared/environment";
import type { PersonalNoteSource } from "@shared/personal-memory/schema";

vi.mock("@db/services/settings", () => ({
  getGatewayModel: vi.fn<typeof getGatewayModel>(),
}));
vi.mock("@shared/environment", async (importOriginal) => {
  const { env } = await importOriginal<typeof Environment>();
  return { env: { ...env, OPENROUTER_API_KEY: "local-dream-test-only" } };
});

const scope = { workspaceId: "isolated-owner-space", userId: "test-investor" };
const statements = [
  "A사의 설비 계획이 실제 장비 주문까지 이어졌는지 먼저 보고 싶어.",
  "B사의 장비 이야기에서도 예상액과 확정 주문을 나눠 봐줘.",
  "은행을 볼 때는 수주가 아니라 예대마진이 궁금해.",
];
function researchNote(index: number, session: string, text: string): DreamNote {
  return {
    id: `0a745ab2-8673-4711-9e37-00000000000${String(index)}`,
    revision: 2,
    kind: "research",
    title: `검토한 기업 ${String(index)}`,
    body: "에이전트가 쓴 조사 요약으로 원문 인용으로 쓸 수 없다.",
    sources: [
      {
        kind: "user_message",
        sessionId: session,
        sourceId: `message:turn-${String(index)}`,
        text,
        observedAt: `2026-11-0${String(index + 1)}T08:00:00Z`,
      },
    ],
  };
}
const first = researchNote(0, "original-first-session", statements[0] ?? "");
const second = researchNote(1, "original-second-session", statements[1] ?? "");
const counter = researchNote(2, "original-third-session", statements[2] ?? "");
const job = {
  scope,
  notes: [first, second, counter],
  changedNoteIds: [counter.id],
  connections: [],
};
function ref(
  noteIndex: number,
  role: "support" | "limit" = "support",
  excerpt = statements[noteIndex] ?? ""
) {
  return { note: noteIndex, source: 0, role, excerpt };
}
const connection = {
  title: "장비 계획과 주문 비교",
  interpretation:
    "장비 공급망을 볼 때 계획과 확정 주문을 구분하는 비교가 도움이 될 수 있다.",
  applicationScope:
    "반도체 장비 기업의 투자 계획 검토에 한정한다. 은행은 예대마진을 본다.",
  openQuestion: "두 회사가 발표한 계획이 실제 주문으로 언제 이어졌는가?",
};
const api = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal("fetch", api);
  vi.mocked(getGatewayModel).mockResolvedValue(openRouterHydrogen.id);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
function respond(partial: Record<string, JsonValue>) {
  const choice = {
    target: null,
    title: null,
    interpretation: null,
    applicationScope: null,
    openQuestion: null,
    citations: [],
    ...partial,
  };
  api.mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          message: { role: "assistant", content: JSON.stringify({ choice }) },
          finish_reason: "stop",
        },
      ],
    })
  );
}
function write(
  citations: ReturnType<typeof ref>[],
  target: number | null = null
) {
  respond({ action: "write", target, ...connection, citations });
}
function citation(note: DreamNote, role: "support" | "limit"): DreamCitation {
  return {
    noteId: note.id,
    noteRevision: note.revision,
    sourceIndex: 0,
    role,
    excerpt: note.sources[0]?.text ?? "",
  };
}
const previous: DreamConnection = {
  id: "a3e04148-5916-43b6-9b32-512e47e01454",
  revision: 3,
  ...connection,
  applicationScope: "두 회사의 투자 계획",
  citations: [citation(first, "support"), citation(second, "support")],
};

it("grounds an inferred connection and its different-company exception in actual conversations", async () => {
  write([
    ref(0, "support", "실제 장비 주문"),
    ref(1),
    ref(2, "limit", "예대마진이 궁금해."),
  ]);
  const result = await reviewPersonalDream(job);
  expect(result).toEqual({
    action: "write",
    target: null,
    ...connection,
    citations: [
      citation(first, "support"),
      citation(second, "support"),
      citation(counter, "limit"),
    ],
  });
  const request = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(request).toContain("json_schema");
  expect(request).not.toContain(scope.userId);
  expect(request).not.toContain(first.id);
  expect(request).not.toContain("original-first-session");
});

it("does not treat a single conversation or two copies of one quote as independent experience", async () => {
  const copied = { ...second, sources: first.sources };
  expect(
    await reviewPersonalDream({
      ...job,
      notes: [first, copied],
      changedNoteIds: [copied.id],
    })
  ).toBeNull();
  expect(api).not.toHaveBeenCalled();
  write([ref(0), ref(1, "support", statements[0])]);
  await expect(
    reviewPersonalDream({
      ...job,
      notes: [first, copied, counter],
      changedNoteIds: [first.id],
    })
  ).rejects.toThrow("independent user evidence");
});

it("uses separate Telegram investigations in one room and rejects a follow-up to the same investigation", async () => {
  const sameChat = researchNote(
    1,
    "original-first-session",
    statements[1] ?? ""
  );
  const telegramJob = {
    ...job,
    scope: { ...scope, userId: "telegram:1001" },
    notes: [first, sameChat],
    changedNoteIds: [sameChat.id],
  };
  write([ref(0), ref(1)]);
  await expect(reviewPersonalDream(telegramJob)).resolves.toMatchObject({
    action: "write",
    citations: [citation(first, "support"), citation(sameChat, "support")],
  });
  const request = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(request).toContain("telegram");
  expect(request).not.toContain(telegramJob.scope.userId);
  const firstSource = first.sources[0];
  if (firstSource?.kind !== "user_message")
    throw new Error("Missing user case.");
  await expect(
    reviewPersonalDream({
      ...telegramJob,
      notes: [first, { ...sameChat, questionOrigin: firstSource }],
    })
  ).resolves.toBeNull();
  await expect(
    reviewPersonalDream({
      ...telegramJob,
      notes: [first, { ...sameChat, sources: first.sources }],
    })
  ).resolves.toBeNull();
  await expect(
    reviewPersonalDream({ ...telegramJob, scope })
  ).resolves.toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
});

it("rejects purported evidence from a summary, unseen source, tool-only preference or unrelated checkpoint", async () => {
  write([ref(0), ref(2, "limit", counter.body)]);
  await expect(reviewPersonalDream(job)).rejects.toThrow(
    "quote an available original"
  );
  const long = "x".repeat(810) + "hidden after prompt budget";
  write([ref(0), ref(2, "support", "hidden after prompt budget")]);
  await expect(
    reviewPersonalDream({
      ...job,
      notes: [first, second, researchNote(2, "third", long)],
    })
  ).rejects.toThrow("quote an available original");
  const publicSource: PersonalNoteSource = {
    kind: "tool_result",
    sourceId: "call:fetch",
    sessionId: "third",
    observedAt: "2026-11-20T00:00:00Z",
    url: "https://example.test/disclosure",
    toolName: "web_fetch",
    text: "A customer contract was signed.",
  };
  write([ref(0), ref(2, "support", publicSource.text)]);
  await expect(
    reviewPersonalDream({
      ...job,
      notes: [first, second, { ...counter, sources: [publicSource] }],
    })
  ).rejects.toThrow("independent user evidence");
  write([ref(0), ref(1)]);
  await expect(reviewPersonalDream(job)).rejects.toThrow("from a changed note");
});

it("can narrow a prior inference or retire it on a new direct correction and never rewrites a base note", async () => {
  write([ref(0), ref(1), ref(2, "limit")], 0);
  const scoped = { ...job, connections: [previous] };
  const updated = await reviewPersonalDream(scoped);
  expect(updated).toMatchObject({
    action: "write",
    target: { id: previous.id, revision: 3 },
    applicationScope: connection.applicationScope,
  });
  const correction =
    "최근 두 회사만 장비사를 공부했어. 내 일반적인 투자 기준으로 쓰지 마.";
  const corrected = {
    ...scoped,
    notes: [first, second, researchNote(2, "correction-turn", correction)],
  };
  respond({
    action: "retire",
    target: 0,
    citations: [ref(2, "limit", correction)],
  });
  expect(await reviewPersonalDream(corrected)).toMatchObject({
    action: "retire",
    target: { id: previous.id, revision: 3 },
    citations: [{ noteId: counter.id, role: "limit", excerpt: correction }],
  });
  respond({ action: "retire", target: 0, citations: [ref(0, "limit")] });
  await expect(reviewPersonalDream(corrected)).rejects.toThrow("changed note");
  respond({ action: "retire", target: 6, citations: [ref(0, "limit")] });
  await expect(reviewPersonalDream(corrected)).rejects.toThrow(
    "target unavailable"
  );
});

it("cannot retire a connection using an old source copied into a newly edited note", async () => {
  const copied = { ...counter, sources: second.sources };
  respond({
    action: "retire",
    target: 0,
    citations: [ref(2, "limit", statements[1])],
  });
  await expect(
    reviewPersonalDream({
      ...job,
      notes: [first, second, copied],
      connections: [previous],
    })
  ).rejects.toThrow("new limiting statement");
});

it("requires complete interpretation fields and two supporting original conversations", async () => {
  respond({
    action: "write",
    target: null,
    citations: [ref(0), ref(1), ref(2, "limit")],
  });
  await expect(reviewPersonalDream(job)).rejects.toThrow("explicit scope");
  write([ref(0), ref(2, "limit")]);
  await expect(reviewPersonalDream(job)).rejects.toThrow(
    "independent user evidence"
  );
});

it("skips routine output and avoids creating duplicate connections from unchanged supporting passages", async () => {
  respond({ action: "skip" });
  expect(await reviewPersonalDream(job)).toBeNull();
  write([ref(0), ref(1)]);
  expect(
    await reviewPersonalDream({
      ...job,
      changedNoteIds: [first.id],
      connections: [previous],
    })
  ).toBeNull();
});

const limitedStatements = [
  [
    "삼성전자 건에서 내가 궁금했던 건 장비사 발주가 아니야. 이번에는 D램 재고 회전일수만 확인하고 싶어.",
    "삼성전자 건에서 내가 궁금했던 건 장비사 발주가 아니야.",
  ],
  [
    "For this company only, I want to see inventory turnover.",
    "inventory turnover",
  ],
];

it.each(limitedStatements)(
  "keeps an expressly one-off request out of supporting cross-conversation evidence (%s)",
  async (text, quote) => {
    const localNote = researchNote(2, "local-turn", text);
    const caseJob = { ...job, notes: [first, second, localNote] };
    write([ref(0), ref(1, "limit"), ref(2, "support", quote)]);
    expect(await reviewPersonalDream(caseJob)).toBeNull();
    write([ref(0), ref(1), ref(2, "limit", quote)]);
    expect(await reviewPersonalDream(caseJob)).toMatchObject({
      action: "write",
      citations: [
        { role: "support" },
        { role: "support" },
        { role: "limit", noteId: localNote.id },
      ],
    });
  }
);

it.each([
  [
    "실적을 볼 때는 항상 원문 공시를 먼저 열어줘. 이번에는 손익계산서만 보면 돼.",
    "실적을 볼 때는 항상 원문 공시를 먼저 열어줘.",
  ],
  [
    "I always check reported margins first. For this quarter only, check inventory too.",
    "I always check reported margins first.",
  ],
  [
    "이번 분기에도 늘 쓰던 기준으로 계약과 납품을 구분해서 봐줘.",
    "이번 분기에도 늘 쓰던 기준으로 계약과 납품을 구분해서 봐줘.",
  ],
])(
  "allows separately expressed durable guidance or a current reference without an exclusive scope (%s)",
  async (text, quote) => {
    const standing = researchNote(1, "standing-turn", text);
    write([ref(0), ref(1, "support", quote)]);
    expect(
      await reviewPersonalDream({
        ...job,
        notes: [first, standing],
        changedNoteIds: [standing.id],
      })
    ).toMatchObject({
      action: "write",
      citations: [{ role: "support" }, { role: "support", excerpt: quote }],
    });
  }
);
