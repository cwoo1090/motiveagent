import { modelSkipReasons } from "@shared/personal-memory/skip-reason";
import type { JsonValue } from "eve/events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type * as Environment from "@shared/environment";
import { openRouterHydrogen } from "@shared/chat/models";
import type { PersonalNoteSource } from "@shared/personal-memory/schema";
import { getGatewayModel } from "@db/services/settings";
import { getChatFinding } from "@db/services/chat-findings";
import {
  listPersonalMemoryCandidates,
  readPersonalNote,
} from "@db/services/personal-notes";
import {
  distillPersonalMemory,
  reviewTranscriptMemory,
} from "@agent/lib/distill-personal-memory";

vi.mock("@db/services/settings", () => ({
  getGatewayModel: vi.fn<typeof getGatewayModel>(),
}));
vi.mock("@db/services/chat-findings");
vi.mock("@db/services/personal-notes", () => ({
  listPersonalMemoryCandidates: vi.fn<typeof listPersonalMemoryCandidates>(),
  readPersonalNote: vi.fn<typeof readPersonalNote>(),
}));
vi.mock("@shared/environment", async (importOriginal) => {
  const { env } = await importOriginal<typeof Environment>();
  return { env: { ...env, OPENROUTER_API_KEY: "distiller-test-only" } };
});

const scope = { workspaceId: "private-workspace", userId: "private-investor" };
const user = {
  kind: "user_message",
  sessionId: "s",
  sourceId: "msg-4",
  observedAt: "2026-11-30T11:00:00Z",
  text: "앞으로 장비 회사를 볼 때는 계약과 납품을 구분해줘.",
} satisfies PersonalNoteSource;
const source = {
  kind: "tool_result",
  sessionId: "s",
  sourceId: "fetch-4",
  toolName: "web_fetch",
  url: "https://example.com/disclosure",
  observedAt: user.observedAt,
  text: "The order remains unsigned.",
} satisfies PersonalNoteSource;
const job = { scope, scopeKey: "scope-key", sources: [user, source] };
const prior = {
  id: "135bd5bf-b38c-4fe3-a057-5d6aa851acd5",
  title: "장비 비교",
  body: "사용자가 계약에 관심이 있다.",
  kind: "research" as const,
  revision: 3,
  sources: [user],
};
const api = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", api);
  vi.mocked(getGatewayModel).mockResolvedValue(openRouterHydrogen.id);
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([prior]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function respond(choice: JsonValue, profiles?: JsonValue[]) {
  const decisions = z.array(z.json()).safeParse(choice);
  const output =
    profiles === undefined
      ? { choice }
      : {
          research: (decisions.success ? decisions.data : [choice]).map(
            (proposal) => {
              const parsed = z
                .looseObject({ action: z.literal("research") })
                .safeParse(proposal);
              if (!parsed.success) return proposal;
              const { action: _action, ...fields } = parsed.data;
              return fields;
            }
          ),
          profiles,
        };
  api.mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          message: {
            role: "assistant",
            content: JSON.stringify(output),
          },
          finish_reason: "stop",
        },
      ],
    })
  );
}
const quoteUser = { sourceIndex: 0, excerpt: user.text };
const quotePublic = { sourceIndex: 1, excerpt: "remains unsigned" };

it("binds deferred feedback to the quoted note even when the user's new words omit its title", async () => {
  const findingId = "07f1a39b-ef31-49f0-95ba-e68c79c64149";
  const clarification = {
    ...user,
    text: "좁혀서 보면 본딩 장비 쪽이 내가 원하던 범위에 가까워.",
    findingReply: { findingId, noteId: prior.id, noteRevision: prior.revision },
  };
  const current = { ...prior, updatedAt: user.observedAt };
  vi.mocked(getChatFinding).mockResolvedValue({
    id: findingId,
    noteId: prior.id,
    noteRevision: prior.revision,
    scopeKey: job.scopeKey,
    title: prior.title,
    text: "장비 공급계약을 확인했다.",
    createdAt: user.observedAt,
    originText: "장비 수주가 궁금해",
    originMessageId: "old-message",
    sourceUrl: source.url,
    sourceLabel: "공시",
  });
  vi.mocked(readPersonalNote).mockResolvedValue(current);
  const scoped = { ...job, sources: [clarification] };
  const decision = {
    action: "research",
    target: 0,
    title: "본딩 장비의 수주",
    body: clarification.text,
    evidence: [{ sourceIndex: 0, excerpt: clarification.text }],
    keep: [0],
  };
  respond(decision);
  expect(await distillPersonalMemory(scoped)).toMatchObject({
    id: prior.id,
    kind: "research",
    expectedRevision: prior.revision,
    retainedSourceIndexes: [0],
    sources: [clarification],
  });
  expect(listPersonalMemoryCandidates).not.toHaveBeenCalled();

  respond({ ...decision, target: null });
  expect(await distillPersonalMemory(scoped)).toEqual({
    action: "skip",
    reason: "code.unavailable_target",
  });
  respond({
    action: "profile",
    target: 0,
    evidence: { sourceIndex: 0, excerpt: clarification.text },
  });
  expect(await distillPersonalMemory(scoped)).toEqual({
    action: "skip",
    reason: "code.unavailable_target",
  });
  vi.mocked(readPersonalNote).mockResolvedValue({
    ...current,
    revision: prior.revision + 1,
  });
  expect(await distillPersonalMemory(scoped)).toEqual({
    action: "skip",
    reason: "code.unavailable_target",
  });
  vi.mocked(getChatFinding).mockResolvedValue(null);
  expect(await distillPersonalMemory(scoped)).toEqual({
    action: "skip",
    reason: "code.unavailable_target",
  });
  expect(api).toHaveBeenCalledTimes(3);
});

it("updates the old note selected from a direct revisit, leading with the current finding and keeping one history boundary", async () => {
  const query = { ...user, text: "하이닉스 다시 봐줘" };
  const note = {
    ...prior,
    title: "하이닉스 장비 발주",
    body: "### 2026-08-01\n\n당시 발주는 미확인.\n\n---\n\n### 이전 기록\n\n사용자가 장비 수주에 관심을 보였다.",
  };
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([note]);
  const direct = { ...job, sources: [query, source] };
  const fact = {
    action: "append",
    target: 0,
    finding: "서명은 아직 공시되지 않았다.",
    stillOpen: "발주가 실제 매출로 이어지는지는 미확인이다.",
    evidence: [quotePublic],
  };
  respond(fact);
  const result = await distillPersonalMemory(direct);
  expect(listPersonalMemoryCandidates).toHaveBeenCalledWith(
    scope,
    job.scopeKey,
    query.text,
    { id: query.sessionId, sourceIds: [query.sourceId], reviewOnly: false }
  );
  expect(readPersonalNote).not.toHaveBeenCalled();
  if (!("body" in result)) throw new Error("Expected direct research update.");
  expect(result.id).toBe(note.id);
  const [current, previous] = result.body.split("### 이전 기록");
  expect(current).toContain(fact.finding);
  expect(current).toContain(fact.stillOpen);
  expect(current).not.toContain("당시 발주는 미확인");
  expect(previous).toContain("당시 발주는 미확인");
  expect(result.body.match(/### 이전 기록/gu)).toHaveLength(1);
  respond({
    action: "research",
    target: 0,
    title: note.title,
    body: fact.finding,
    keep: [],
    evidence: [{ sourceIndex: 0, excerpt: query.text }, quotePublic],
  });
  const fallback = await distillPersonalMemory(direct);
  if (!("body" in fallback)) throw new Error("Expected grounded update.");
  expect(fallback.body.split("### 이전 기록")[0]).toContain(fact.finding);
  expect(fallback).toMatchObject({
    kind: "research",
    retainedSourceIndexes: [0],
  });
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([
    { ...note, sources: [user, source] },
  ]);
  respond(fact);
  await expect(distillPersonalMemory(direct)).resolves.toEqual({
    action: "skip",
    reason: "code.duplicate",
  });
});

it("consolidates a full note using its cited prior basis and preserves the investor's rationale", async () => {
  const old = Array.from({ length: 7 }, (_, i) => ({
    ...source,
    sourceId: `old-${String(i)}`,
    url: `https://issuer.example/${String(i)}`,
  }));
  vi.mocked(readPersonalNote).mockResolvedValue({
    ...prior,
    updatedAt: user.observedAt,
    sources: [user, ...old],
  });
  const linked = {
    ...job,
    researchNotes: [{ id: prior.id, revision: prior.revision }],
  };
  const finding = {
    action: "consolidate",
    target: 0,
    priorBasis: "장비사 계약 전환을 확인하는 중이다.",
    finding: "서명은 아직 안 됐다.",
    stillOpen: "서명일 미확인",
    evidence: [quotePublic],
  };
  respond({ ...finding, keep: [0, 2] });
  await expect(distillPersonalMemory(linked)).resolves.toMatchObject({
    id: prior.id,
    title: prior.title,
    expectedRevision: prior.revision,
    retainedSourceIndexes: [0, 2],
    sources: [{ ...source, text: quotePublic.excerpt }],
    body: `### ${source.observedAt.slice(0, 10)}\n\n${finding.finding}\n\n${finding.stillOpen}\n\n---\n\n### 이전 기록\n\n${finding.priorBasis}`,
  });
  respond({ ...finding, keep: [2] });
  await expect(distillPersonalMemory(linked)).rejects.toThrow(
    "user's rationale"
  );
});

it("adds the worker's verified finding and remaining gap to its exact old note, preserving the investor's original rationale", async () => {
  vi.mocked(readPersonalNote).mockResolvedValue({
    ...prior,
    updatedAt: user.observedAt,
  });
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([]);
  respond({
    action: "append",
    target: 0,
    finding: "발주 계약은 아직 서명되지 않았다.",
    stillOpen: "실제 수주 전환 시점은 미확인이다.",
    evidence: [quotePublic],
  });
  const result = await distillPersonalMemory({
    ...job,
    researchNotes: [{ id: prior.id, revision: prior.revision }],
  });
  expect(listPersonalMemoryCandidates).not.toHaveBeenCalled();
  expect(readPersonalNote).toHaveBeenCalledWith(scope, job.scopeKey, prior.id);
  expect(result).toMatchObject({
    kind: "research",
    id: prior.id,
    expectedRevision: prior.revision,
    title: prior.title,
    retainedSourceIndexes: [0],
    sources: [{ ...source, text: quotePublic.excerpt }],
  });
  if (!("body" in result)) throw new Error("Expected research update.");
  expect(result.body).toContain(prior.body);
  expect(result.body).toContain("실제 수주 전환 시점은 미확인이다.");
  const request = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(request).toContain(prior.body);
  expect(request).toContain(source.url);
  expect(request).not.toContain(prior.id);
});

it("skips withdrawn, corrected or redundant work and rejects an unsupported worker citation", async () => {
  const linked = {
    ...job,
    researchNotes: [{ id: prior.id, revision: prior.revision }],
  };
  vi.mocked(readPersonalNote).mockResolvedValue(null);
  await expect(distillPersonalMemory(linked)).resolves.toEqual({
    action: "skip",
    reason: "code.unavailable_target",
  });
  vi.mocked(readPersonalNote).mockResolvedValue({
    ...prior,
    revision: 4,
    updatedAt: user.observedAt,
  });
  await expect(distillPersonalMemory(linked)).resolves.toEqual({
    action: "skip",
    reason: "code.unavailable_target",
  });
  expect(api).not.toHaveBeenCalled();
  vi.mocked(readPersonalNote).mockResolvedValue({
    ...prior,
    updatedAt: user.observedAt,
    sources: [user, source],
  });
  const record = {
    action: "append",
    target: 0,
    finding: "미서명 계약",
    stillOpen: null,
  };
  respond({ ...record, evidence: [quotePublic] });
  await expect(distillPersonalMemory(linked)).resolves.toEqual({
    action: "skip",
    reason: "code.duplicate",
  });
  respond({ ...record, evidence: [quoteUser] });
  await expect(distillPersonalMemory(linked)).rejects.toThrow("public passage");
  respond({
    ...record,
    evidence: [{ ...quotePublic, excerpt: "signed agreement" }],
  });
  await expect(distillPersonalMemory(linked)).rejects.toThrow(
    "outside its source"
  );
});

it("builds a standing profile directly from the user's scoped statement and trusted target revision", async () => {
  respond({
    action: "profile",
    target: 0,
    evidence: { sourceIndex: 0, excerpt: "계약과 납품을 구분해줘" },
  });
  await expect(distillPersonalMemory(job)).resolves.toEqual({
    kind: "profile",
    id: prior.id,
    expectedRevision: prior.revision,
    title: user.text,
    body: user.text,
    sources: [user],
  });
  expect(getGatewayModel).toHaveBeenCalledWith(scope);
  expect(listPersonalMemoryCandidates).toHaveBeenCalledWith(
    scope,
    job.scopeKey,
    user.text,
    { id: user.sessionId, sourceIds: [user.sourceId], reviewOnly: false }
  );
  const body = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(body).toContain(openRouterHydrogen.modelId);
  expect(body).toContain("json_schema");
  expect(body).not.toContain(scope.userId);
  expect(body).not.toContain(prior.id);
});

it("grounds a note in the user's message and the exact observed web excerpt", async () => {
  respond({
    action: "research",
    target: null,
    title: "계약 확인",
    body: "계약 체결은 미확인.",
    evidence: [quoteUser, quotePublic],
    keep: [],
  });
  await expect(distillPersonalMemory(job)).resolves.toMatchObject({
    expectedRevision: 0,
    kind: "research",
    body: "계약 체결은 미확인.",
    sources: [user, { ...source, text: quotePublic.excerpt }],
  });
});

it("rejects fabricated quotes, public claims about preferences, and unknown target identifiers", async () => {
  respond({
    action: "profile",
    target: null,
    evidence: { sourceIndex: 0, excerpt: "매수 기준" },
  });
  await expect(distillPersonalMemory(job)).rejects.toThrow(
    "outside its source"
  );
  respond({ action: "profile", target: null, evidence: quotePublic });
  await expect(distillPersonalMemory(job)).rejects.toThrow("direct statement");
  respond({ action: "profile", target: 4, evidence: quoteUser });
  await expect(distillPersonalMemory(job)).rejects.toThrow(
    "target unavailable"
  );
});

it("skips without a user source and admits no writes for a routine turn or an explicit opt-out", async () => {
  await expect(
    distillPersonalMemory({ ...job, sources: [source] })
  ).resolves.toEqual({ action: "skip", reason: "code.insufficient_evidence" });
  expect(api).not.toHaveBeenCalled();
  respond({ action: "skip", reason: "routine_request" });
  await expect(distillPersonalMemory(job)).resolves.toEqual({
    action: "skip",
    reason: "model.routine_request",
  });
  respond({
    action: "suppress",
    evidence: { sourceIndex: 0, excerpt: "Please forget this." },
  });
  await expect(
    distillPersonalMemory({
      ...job,
      sources: [{ ...user, text: "Please forget this." }],
    })
  ).resolves.toEqual({ action: "suppress" });
  respond({ action: "suppress", evidence: quotePublic });
  await expect(distillPersonalMemory(job)).rejects.toThrow("user's message");
});

it("won't rewrite a long note from a truncated prompt", async () => {
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([
    { ...prior, body: "가".repeat(4_000) },
  ]);
  respond({ action: "profile", target: 0, evidence: quoteUser });
  await expect(distillPersonalMemory(job)).resolves.toEqual({
    action: "skip",
    reason: "code.unavailable_target",
  });
});

const investigation = [
  { ...user, sourceId: "message:issuer", text: "크라우드플레어" },
  { ...user, sourceId: "message:entry", text: "새로 보려고 해" },
  { ...user, sourceId: "message:horizon", text: "단기 스윙" },
  { ...user, sourceId: "message:ratio", text: "계획 잘 세워봐 손익비도 같이" },
] as const;
const exampleTurns = investigation.map((message, turnSequence) => ({
  turnId: `turn_${String(turnSequence)}`,
  turnSequence,
  users: [message],
  answer: turnSequence === 1 ? "보유 기간을 얼마로 보세요?" : "",
}));
const topic = {
  action: "research",
  target: null,
  title: "크라우드플레어 신규 진입 검토",
  body: "단기 스윙의 손익비를 검토 중.",
  evidence: [
    { sourceIndex: 1, excerpt: investigation[0].text },
    { sourceIndex: 0, excerpt: investigation[3].text },
  ],
  keep: [],
};

it("uses the earlier ticker and current constraint as distinct evidence without citing the assistant", async () => {
  const current = {
    ...job,
    sources: [investigation[3]],
    transcript: exampleTurns.slice(0, -1),
  };
  respond(topic);
  await expect(distillPersonalMemory(current)).resolves.toMatchObject({
    kind: "research",
    expectedRevision: 0,
    sources: [investigation[0], investigation[3]],
  });
  const prompt = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(prompt).toContain("보유 기간을 얼마로 보세요?");
  respond({
    ...topic,
    evidence: [{ sourceIndex: 1, excerpt: investigation[0].text }],
  });
  await expect(distillPersonalMemory(current)).resolves.toEqual({
    action: "skip",
    reason: "code.insufficient_evidence",
  });
  respond({
    ...topic,
    evidence: [{ sourceIndex: 0, excerpt: "보유 기간을 얼마로 보세요?" }],
  });
  await expect(distillPersonalMemory(current)).rejects.toThrow(
    "outside its source"
  );
  respond({
    action: "profile",
    target: null,
    evidence: { sourceIndex: 1, excerpt: investigation[0].text },
  });
  await expect(distillPersonalMemory(current)).resolves.toEqual({
    action: "skip",
    reason: "code.ineligible_profile",
  });
});

it("reviews skipped turns as a scoped investigation once, then retains its origin when the goal changes", async () => {
  const revisit = {
    ...job,
    sources: [investigation[3]],
    transcript: exampleTurns,
  };
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([]);
  const review = async () =>
    (await reviewTranscriptMemory(revisit)).research[0];
  const researchResponse = (choice: JsonValue) => {
    respond(choice, []);
  };
  researchResponse(topic);
  await expect(review()).resolves.toMatchObject({
    kind: "research",
    expectedRevision: 0,
    sources: [investigation[0], investigation[3]],
  });
  expect(listPersonalMemoryCandidates).toHaveBeenLastCalledWith(
    scope,
    job.scopeKey,
    expect.any(String),
    {
      id: user.sessionId,
      reviewOnly: true,
      sourceIds: [
        investigation[3].sourceId,
        ...investigation.slice(0, -1).map((s) => s.sourceId),
      ],
    }
  );
  const note = {
    ...prior,
    title: topic.title,
    sources: [investigation[0], investigation[3]],
  };
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([note]);
  researchResponse({ ...topic, title: "다른 말로 작성한 기존 관심사" });
  await expect(review()).resolves.toBeUndefined();
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([
    { ...note, sources: [investigation[0], investigation[1]] },
  ]);
  researchResponse({ ...topic, target: 0, keep: [1] });
  await expect(review()).resolves.toMatchObject({
    id: note.id,
    expectedRevision: note.revision,
    retainedSourceIndexes: [1, 0],
    sources: [investigation[3]],
  });
  researchResponse({
    ...topic,
    evidence: [{ sourceIndex: 1, excerpt: investigation[0].text }],
  });
  await expect(review()).resolves.toBeUndefined();
  researchResponse({
    action: "profile",
    target: null,
    evidence: { sourceIndex: 0, excerpt: investigation[3].text },
  });
  await expect(review()).rejects.toThrow(/No object generated/u);
});

it("keeps separately grounded investigations from one reviewed turn", async () => {
  const first = "은하정밀은 최종 검수일이 매출 인식 기준인지 확인하고 싶어.";
  const second = "다온모터스는 딜러 재고일수와 인센티브를 비교하고 싶어.";
  const combined = { ...user, text: `${first} ${second}` };
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([]);
  respond(
    [
      {
        ...topic,
        title: "은하정밀 검수일",
        body: first,
        evidence: [{ sourceIndex: 0, excerpt: first }],
        keep: [],
      },
      {
        ...topic,
        title: "다온모터스 재고",
        body: second,
        evidence: [{ sourceIndex: 0, excerpt: second }],
        keep: [],
      },
    ],
    []
  );
  const result = await reviewTranscriptMemory({
    ...job,
    sources: [combined],
    transcript: [
      {
        turnId: "turn_0",
        turnSequence: 0,
        users: [combined],
        answer: "두 질문을 확인했어요.",
      },
    ],
  });
  expect(result.research).toMatchObject([
    { title: "은하정밀 검수일", sources: [{ ...combined, text: first }] },
    { title: "다온모터스 재고", sources: [{ ...combined, text: second }] },
  ]);
});

it("rejects an explicitly one-time profile proposal even when quoted around its qualifier", async () => {
  const temporary = { ...user, text: "이번 종목에서만 단기 스윙으로 봐줘." };
  respond({
    action: "profile",
    target: null,
    evidence: { sourceIndex: 0, excerpt: "단기 스윙으로 봐줘" },
  });
  await expect(
    distillPersonalMemory({ ...job, sources: [temporary] })
  ).resolves.toEqual({ action: "skip", reason: "code.ineligible_profile" });
});

it("can recover independent first-person rules alongside a research note in one review", async () => {
  const direct = {
    ...user,
    sourceId: "message:profile",
    text: "나는 표로 정리한 답변을 선호한다. 나는 레버리지를 사용하지 않는다.",
  };
  const focus = [investigation[3], direct];
  const inputs = {
    ...job,
    sources: focus,
    transcript: [
      ...exampleTurns,
      {
        turnId: "more",
        turnSequence: 5,
        users: [direct],
        answer: "당신은 단타를 좋아하죠.",
      },
    ],
  };
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([]);
  const choose = {
    dimension: "format",
    target: null,
    evidence: { sourceIndex: 1, excerpt: "표로 정리한 답변을" },
    standingCue: "선호한다",
  };
  respond(
    {
      ...topic,
      evidence: [
        { sourceIndex: 2, excerpt: investigation[0].text },
        { sourceIndex: 0, excerpt: investigation[3].text },
      ],
    },
    [
      choose,
      {
        dimension: "leverage",
        target: null,
        evidence: { sourceIndex: 1, excerpt: "레버리지를 사용하지 않는다" },
        standingCue: "사용하지 않는다",
      },
      {
        dimension: "ticker",
        target: null,
        evidence: { sourceIndex: 2, excerpt: investigation[0].text },
        standingCue: investigation[0].text,
      },
      {
        dimension: "horizon",
        target: null,
        evidence: { sourceIndex: 1, excerpt: "당신은 단타를 좋아하죠" },
        standingCue: "좋아하죠",
      },
    ]
  );
  const reviewed = await reviewTranscriptMemory(inputs);
  expect(reviewed.research[0]?.kind).toBe("research");
  expect(reviewed.profiles.map((p) => p.body)).toEqual([
    "나는 레버리지를 사용하지 않는다.",
    "나는 표로 정리한 답변을 선호한다.",
  ]);
  expect(
    reviewed.profiles.every(
      (p) =>
        p.sources.length === 1 && p.sources[0]?.sourceId === direct.sourceId
    )
  ).toBe(true);
  expect(api).toHaveBeenCalledTimes(1);
});

it("targets only the current profile and the newest statement for a criterion, preserving corrections and later reaffirmations", async () => {
  const initial = { ...user, text: "나는 평소 손익비를 먼저 보는 편이야." };
  const old = {
    ...prior,
    kind: "profile" as const,
    body: initial.text,
    sources: [initial],
  };
  const first = {
    ...user,
    sourceId: "message:p1",
    observedAt: "2026-12-01T11:00:00Z",
    text: "앞으로 변동성을 먼저 보여줘.",
  };
  const latest = {
    ...user,
    sourceId: "message:p2",
    observedAt: "2026-12-01T11:01:00Z",
    text: "이제 손익비보다 최대 손실을 먼저 보여줘",
  };
  const entries = [first, latest];
  const inputs = {
    ...job,
    profilesOnly: true,
    sources: entries,
    transcript: entries.map((m, i) => ({
      turnId: `t${String(i)}`,
      turnSequence: i,
      users: [m],
      answer: "",
    })),
  };
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([prior, old]);
  const updates = [
    {
      dimension: "risk metric order",
      target: 1,
      evidence: { sourceIndex: 0, excerpt: first.text },
      standingCue: "앞으로",
    },
    {
      dimension: "risk metric order",
      target: 1,
      evidence: { sourceIndex: 1, excerpt: latest.text },
      standingCue: "이제 손익비보다",
    },
    {
      dimension: "invalid target",
      target: 0,
      evidence: { sourceIndex: 0, excerpt: first.text },
      standingCue: "앞으로",
    },
  ];
  respond(topic, updates);
  const result = await reviewTranscriptMemory(inputs);
  expect(result.research).toEqual([]);
  expect(result.profiles).toEqual([
    {
      kind: "profile",
      title: latest.text,
      body: latest.text,
      id: old.id,
      expectedRevision: 3,
      sources: [latest],
    },
  ]);
  vi.mocked(listPersonalMemoryCandidates).mockResolvedValue([
    prior,
    { ...old, body: latest.text, sources: [latest] },
  ]);
  respond([], updates);
  expect((await reviewTranscriptMemory(inputs)).profiles).toEqual([]);
});

it.each(modelSkipReasons)(
  "records the model's single supplied skip classification: %s",
  async (reason) => {
    respond({ action: "skip", reason });
    await expect(distillPersonalMemory(job)).resolves.toEqual({
      action: "skip",
      reason: `model.${reason}`,
    });
    expect(api).toHaveBeenCalledTimes(1);
  }
);

it("requires an enumerated reason for ordinary and completed-research model skips", async () => {
  const linked = {
    ...job,
    researchNotes: [{ id: prior.id, revision: prior.revision }],
  };
  vi.mocked(readPersonalNote).mockResolvedValue({
    ...prior,
    updatedAt: user.observedAt,
  });
  respond({ action: "skip", reason: "already_covered" });
  await expect(distillPersonalMemory(linked)).resolves.toEqual({
    action: "skip",
    reason: "model.already_covered",
  });
  respond({ action: "skip" });
  await expect(distillPersonalMemory(linked)).rejects.toThrow(
    /No object generated/u
  );
  respond({ action: "skip", reason: "Free text must not be retained." });
  await expect(distillPersonalMemory(job)).rejects.toThrow(
    /No object generated/u
  );
  await expect(
    distillPersonalMemory({ ...linked, sources: [user] })
  ).resolves.toEqual({ action: "skip", reason: "code.insufficient_evidence" });
  expect(api).toHaveBeenCalledTimes(3);
});
