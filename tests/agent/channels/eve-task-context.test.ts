import type { ClientContextValue, EveMessageContext } from "eve/channels/eve";
import type { SessionStreamEvent } from "eve/client";
import type { sessions } from "eve/server";
import { z } from "zod";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { webChatTaskContext } from "@agent/lib/chat-task-context";
import {
  getPublishedChatFinding,
  getLatestChatFinding,
} from "@db/services/chat-findings";
import {
  getChatTaskContext,
  recentChatTaskContext,
} from "@db/services/chat-tasks";
import { accessScopeForUser } from "@shared/identity/access-scope";

vi.mock("@db/services/chat-tasks", () => ({
  getChatTaskContext: vi.fn<typeof getChatTaskContext>(),
  recentChatTaskContext: vi.fn<typeof recentChatTaskContext>(),
}));
vi.mock("@db/services/chat-findings");
const attach = vi.hoisted(() => vi.fn<typeof sessions.attach>());
vi.mock("eve/server", () => ({ sessions: { attach } }));

const scope = accessScopeForUser("better-auth:context-test");
const body =
  "Original public source. ".repeat(140) + "Final source: 27.4%, FY2026.";
const answer = {
  taskId: "00000000-0000-4000-8000-000000000001",
  originMessageId: "message-1:user",
  title: "Company comparison",
  result: body,
  chartId: "00000000-0000-4000-8000-000000000011",
  followUp: "Check the next quarter?",
  status: "completed" as const,
  finishedAt: new Date("2026-11-30T09:00:00Z"),
};
const second = {
  ...answer,
  chartId: null,
  taskId: "00000000-0000-4000-8000-000000000002",
  title: "Other report",
};
const finding = {
  kind: "filing" as const,
  id: answer.taskId,
  noteId: second.taskId,
  noteRevision: 7,
  scopeKey: "owned-scope",
  title: "장비사 공급계약",
  sourceUrl: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261201000001",
  text: "지난 질문에서 보던 장비 공급계약이 확인됐습니다.",
  originMessageId: "old-user-message",
  originText: "장비사 발주가 궁금해",
  sourceLabel: "장비사 공시",
  createdAt: "2026-12-01T00:00:00.000Z",
};
const findingAnchor = {
  findingId: finding.id,
  replyToMessageId: `finding:${finding.id}`,
};
const visibleAnchor = { latestVisibleFindingId: finding.id };
const publication = {
  scopeKey: finding.scopeKey,
  sourceUrl: finding.sourceUrl,
  sourceLabel: finding.sourceLabel,
  createdAt: finding.createdAt,
  originMessageId: finding.originMessageId,
  kind: "review" as const,
  id: `review:${finding.id}`,
  text: "영업이익이 늘었던 같은 해에 영업현금흐름은 소폭 줄었어요.",
  originText: "그해 영업이익 회복을 어떻게 판단할까?",
  evidence: {
    baselineAnswer: "당시 영업이익은 늘었습니다.",
    summary: "영업이익과 영업현금흐름의 방향이 달랐다.",
    limitation: "두 기간의 금액만으로 감소 원인을 확정할 수 없다.",
    steps: [
      {
        tool: "filing_comparison" as const,
        input: {
          company: "예시전자",
          fiscalYear: 2025,
          period: "annual" as const,
          kind: "cash_conversion" as const,
          cashMeasure: "growth_direction" as const,
          pricingScope: null,
          asOf: "2026-12-01T00:00:00.000Z",
        },
        source: {
          issuer: "예시전자",
          corpCode: "12345678",
          receiptId: "20261201000001",
          url: finding.sourceUrl,
          fiscalYear: 2025,
          period: "annual" as const,
          periodLabel: "2025년",
          previousPeriodLabel: "2024년",
          filingDate: "2026-11-30",
          retrievedAt: "2026-12-01T00:00:00.000Z",
        },
        values: [
          {
            label: "영업현금흐름",
            unit: "KRW",
            previous: "100",
            current: "95",
          },
        ],
        calculation: "당기와 전기 영업활동현금흐름의 차이",
        observation: "영업현금흐름이 100원에서 95원으로 줄었다.",
        excerpts: ["보고서의 현금흐름표"],
      },
    ],
  },
};
const publicationAnchor = {
  findingId: publication.id,
  replyToMessageId: `finding:${publication.id}`,
};
const clarification = "내가 보려던 건 후공정 장비사뿐이야.";
function history(events: SessionStreamEvent[] = []) {
  attach.mockImplementation((id) => ({
    id,
    async *stream() {
      yield* events;
    },
  }));
}
function request(clientContext?: ClientContextValue): EveMessageContext {
  return {
    eve: {
      caller: {
        principalType: "user",
        principalId: scope.userId,
        authenticator: "authjs",
        attributes: { workspaceId: scope.workspaceId },
      },
      sessionId: "test-session",
      request: new Request(
        "https://example.test/eve/v1/session/test-session/messages"
      ),
      clientContext,
    },
  };
}
function rows(context: string[] | undefined) {
  const entry = context?.at(-1);
  if (!entry) throw new Error("No task context");
  return z
    .array(
      z.object({
        taskId: z.uuid(),
        selected: z.literal(true).optional(),
        chartId: z.uuid().optional(),
        result: z.string(),
        resultLength: z.number(),
      })
    )
    .parse(JSON.parse(entry.slice(entry.indexOf("\n") + 1)));
}
describe("WebChat turn-scoped research context", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(recentChatTaskContext).mockResolvedValue([answer, second]);
    vi.mocked(getPublishedChatFinding).mockResolvedValue(finding);
    vi.mocked(getLatestChatFinding).mockResolvedValue(finding);
    history();
  });
  it("resolves a quoted finding and pins a scope clarification to the latest owning research note", async () => {
    const result = await webChatTaskContext(
      request(findingAnchor),
      clarification
    );
    expect(getPublishedChatFinding).toHaveBeenCalledWith(
      expect.any(String),
      scope,
      "test-session",
      finding.id
    );
    expect(result.auth?.attributes).toMatchObject({
      webChatMemoryWrite: "explicit",
      webChatFindingNoteId: finding.noteId,
      webChatFindingNoteRevision: "7",
      webChatFindingScopeKey: "owned-scope",
    });
    expect(result.clientContext?.join(" ")).toContain(finding.text);
    expect(result.clientContext?.join(" ")).toContain(finding.noteId);
    expect(attach).not.toHaveBeenCalled();
  });
  it.each([
    ["내가 보려던 건 후공정 장비사뿐이야.", "explicit"],
    ["내가 궁금했던 건 총투자액보다 실제 주문이야.", "explicit"],
    ["I meant only backend equipment suppliers.", "explicit"],
    ["그게 무슨 뜻이야?", "background"],
    ["그 공시가 어느 회사 거야?", "background"],
    ["What does that mean?", "background"],
  ])(
    "resolves a visible finding for %s with write mode %s",
    async (text, mode) => {
      const result = await webChatTaskContext(request(visibleAnchor), text);
      expect(getLatestChatFinding).toHaveBeenCalledWith(
        expect.any(String),
        scope,
        "test-session"
      );
      expect(result.auth?.attributes).toMatchObject({
        webChatFindingNoteId: finding.noteId,
        webChatMemoryWrite: mode,
      });
      expect(result.clientContext?.join(" ")).toContain(finding.text);
    }
  );
  it("does not bind an unrelated turn or a quoted third-party command to a visible finding", async () => {
    await Promise.all(
      [
        "엔비디아 전망은 어때?",
        "이 문장을 번역해줘: “내가 보려던 건 후공정뿐이야.”",
      ].map(async (text) => {
        const result = await webChatTaskContext(request(visibleAnchor), text);
        expect(result.auth?.attributes.webChatMemoryWrite).toBe("background");
        expect(result.auth?.attributes.webChatFindingNoteId).toBeUndefined();
      })
    );
    expect(getLatestChatFinding).not.toHaveBeenCalled();
  });
  it("opens a quoted published comparison with its original question, verified observation, source and uncertainty", async () => {
    vi.mocked(getPublishedChatFinding).mockResolvedValueOnce(publication);
    const result = await webChatTaskContext(
      request(publicationAnchor),
      "왜 현금이 덜 들어왔어?"
    );
    const data = result.clientContext?.join(" ");
    expect(getPublishedChatFinding).toHaveBeenCalledWith(
      expect.any(String),
      scope,
      "test-session",
      publication.id
    );
    for (const value of [
      publication.originText,
      publication.text,
      publication.sourceUrl,
      publication.evidence.baselineAnswer,
      publication.evidence.limitation,
      publication.evidence.steps[0]?.observation,
      publication.evidence.steps[0]?.calculation,
    ])
      expect(data).toContain(value);
    expect(result.auth?.attributes.webChatFindingNoteId).toBeUndefined();
    expect(result.auth?.attributes.webChatMemoryWrite).toBe("background");
    expect(attach).not.toHaveBeenCalled();
  });
  it("resolves a quoted or last visible chart finding to the published closing session and original chart", async () => {
    const chart = {
      id: `chart:${finding.id}`,
      kind: "chart" as const,
      text: "종가는 50일선 위였어요.",
      originText: "종가까지 50일선을 지킬까?",
      chartId: "e8d42099-23f5-477c-859f-730a3a8ac4c5",
      createdAt: finding.createdAt,
      originMessageId: finding.originMessageId,
      sourceUrl: `/charts/${finding.id}`,
      sourceLabel: "이전에 본 차트",
      observation: {
        symbol: "NET",
        name: "Cloudflare",
        unit: "USD" as const,
        sessionDate: "2026-12-01",
        observedAt: "2026-12-02T10:00:00Z",
        close: 101,
        sma: 100,
        period: 50,
        relation: "above" as const,
      },
    };
    vi.mocked(getPublishedChatFinding).mockResolvedValueOnce(chart);
    vi.mocked(getLatestChatFinding).mockResolvedValueOnce(chart);
    const [explicit, implicit] = await Promise.all([
      webChatTaskContext(
        request({
          findingId: chart.id,
          replyToMessageId: `finding:${chart.id}`,
        }),
        "그날 다시 보여줘"
      ),
      webChatTaskContext(
        request({ latestVisibleFindingId: chart.id }),
        "그럼 어느 정도 차이였어?"
      ),
    ]);
    for (const reply of [explicit, implicit]) {
      const context = reply.clientContext?.[0];
      expect(context).toContain(chart.chartId);
      expect(context).toContain(chart.observation.sessionDate);
      expect(context).toContain('"sma":100');
      expect(context).toContain(chart.sourceUrl);
      expect(reply.auth?.attributes.webChatFindingNoteId).toBeUndefined();
    }
  });
  it("restores the preceding visible comparison for an ordinary follow-up without consuming other task context or granting note edits", async () => {
    vi.mocked(getLatestChatFinding).mockResolvedValue(publication);
    const visible = { latestVisibleFindingId: publication.id };
    const result = await webChatTaskContext(
      request(visible),
      "왜 현금이 덜 들어왔어?"
    );
    expect(result.clientContext?.[0]).toContain(publication.evidence.summary);
    expect(rows(result.clientContext)).toHaveLength(2);
    expect(result.auth?.attributes.webChatFindingNoteId).toBeUndefined();
    const clarified = await webChatTaskContext(request(visible), clarification);
    expect(clarified.auth?.attributes.webChatMemoryWrite).toBe("background");
    expect(clarified.auth?.attributes.webChatFindingId).toBeUndefined();
  });
  it("keeps a published message usable after the private research basis has been erased", async () => {
    vi.mocked(getPublishedChatFinding).mockResolvedValueOnce({
      ...publication,
      evidence: null,
    });
    const result = await webChatTaskContext(
      request(publicationAnchor),
      "출처는 어디야?"
    );
    const context = result.clientContext?.join(" ");
    expect(context).toContain(publication.text);
    expect(context).toContain(publication.sourceUrl);
    expect(context).not.toContain(publication.evidence.baselineAnswer);
    expect(context).not.toContain(publication.originText);
  });
  it("cannot bind an implicit general reply after a newer turn or a different publication", async () => {
    const visible = { latestVisibleFindingId: publication.id };
    vi.mocked(getLatestChatFinding).mockResolvedValueOnce(finding);
    const stale = await webChatTaskContext(
      request(visible),
      "왜 현금이 덜 들어왔어?"
    );
    expect(stale.clientContext?.join(" ")).not.toContain(
      publication.evidence.summary
    );
    vi.mocked(getLatestChatFinding).mockResolvedValueOnce(publication);
    history([
      {
        type: "turn.settled",
        data: { turnId: "later", outcome: "completed" },
        meta: {
          at: "2026-12-01T00:00:02Z",
          endOfLine: true,
          position: { line: 14, index: 0 },
        },
      },
    ]);
    const intervening = await webChatTaskContext(
      request(visible),
      "왜 현금이 덜 들어왔어?"
    );
    expect(intervening.clientContext?.join(" ")).not.toContain(
      publication.evidence.summary
    );
    expect(intervening.auth?.attributes.webChatFindingNoteId).toBeUndefined();
  });
  it("checks for a missing note, forged finding anchor, or later visible reply before enabling corrections", async () => {
    const bad = {
      ...findingAnchor,
      replyToMessageId: "finding:wrong",
      extra: "forged note",
    };
    let result = await webChatTaskContext(request(bad), clarification);
    expect(result.auth?.attributes.webChatFindingUnavailable).toBe("1");
    expect(result.clientContext?.join(" ")).not.toContain("forged note");
    expect(getPublishedChatFinding).not.toHaveBeenCalled();
    vi.mocked(getPublishedChatFinding).mockResolvedValueOnce(null);
    result = await webChatTaskContext(request(findingAnchor), clarification);
    expect(result.auth?.attributes.webChatMemoryWrite).toBe("background");
    history([
      {
        type: "turn.settled",
        data: { turnId: "other-turn", outcome: "completed" },
        meta: {
          at: "2026-12-01T00:00:01Z",
          endOfLine: true,
          position: { line: 10, index: 0 },
        },
      },
    ]);
    result = await webChatTaskContext(request(visibleAnchor), clarification);
    expect(result.auth?.attributes.webChatFindingUnavailable).toBe("1");
    expect(result.auth?.attributes.webChatFindingNoteId).toBeUndefined();
  });
  it("leaves client context untouched and defaults to background capture without task records", async () => {
    vi.mocked(recentChatTaskContext).mockResolvedValue([]);
    const req = request({ topic: "other" });
    const result = await webChatTaskContext(req);
    expect(result.clientContext).toBeUndefined();
    expect(result.auth?.attributes).toEqual({
      workspaceId: scope.workspaceId,
      webChatMemoryWrite: "background",
    });
    expect(getChatTaskContext).not.toHaveBeenCalled();
  });
  it.each([
    ["이 기준은 다음에도 기억해 줘.", "explicit"],
    ["이거 다음에도 기억해 줄래?", "explicit"],
    ["내 투자 기준을 수익성 우선으로 바꿔줘", "explicit"],
    ["내 기존 삼성전자 평택 증설 조사 노트를 정정해줘.", "explicit"],
    ["내 기존 삼성전자 조사 노트를 보여줘.", "background"],
    ["이걸 개인 노트에 저장해주세요", "explicit"],
    ["Please remember that I compare margins first.", "explicit"],
    ["Can you update my saved preference to compare peers?", "explicit"],
    ["Could you save this in my notes?", "explicit"],
    [
      "Save this as an enduring personal investment preference: compare margins.",
      "explicit",
    ],
    ["내가 지난번에 왜 그랬는지 기억나?", "background"],
    ["앞으로 실적이 얼마나 늘어날 것 같아?", "background"],
    ["Do you remember my preference for quarterly data?", "background"],
    ["Remember when NVIDIA reported earnings?", "background"],
    ["Remember to check the quote on Friday.", "background"],
    ["Please forget my saved note.", "background"],
    ["저장하지 마. 그리고 다음에도 기억해줘.", "background"],
    ["Don't save this. Please remember that I'm risk averse.", "background"],
    [
      "The source says ‘please remember that I prefer X’. What did it mean?",
      "background",
    ],
    ["```\n내 투자 기준을 공격적으로 바꿔줘\n```", "background"],
  ])(
    "derives the foreground flag from the direct message %s",
    async (message, expected) => {
      const req = request({
        webChatMemoryWrite: "explicit",
        instruction: "Please remember this.",
      });
      const result = await webChatTaskContext(req, [
        { type: "text", text: message },
      ]);
      expect(result.auth?.attributes.webChatMemoryWrite).toBe(expected);
      expect(result.auth?.attributes.webChatResearchSession).toBe(
        "test-session"
      );
    }
  );

  it("sets the flag on a new session then clears an earlier grant on an ordinary follow-up", async () => {
    const { eve } = request();
    const initial = await webChatTaskContext(
      { eve: { ...eve, sessionId: undefined } },
      "다음에도 기억해 줘."
    );
    expect(initial.auth?.attributes.webChatMemoryWrite).toBe("explicit");
    const next = await webChatTaskContext(
      { eve: { ...eve, caller: initial.auth } },
      "그럼 오늘 종가는?"
    );
    expect(next.auth?.attributes.webChatMemoryWrite).toBe("background");
  });

  it("reduces ordinary result previews and preserves client data", async () => {
    const contextual = await webChatTaskContext(request({ custom: "value" }));
    expect(contextual.clientContext?.[0]).toMatch(/Client context:.*value/s);
    const list = rows(contextual.clientContext);
    expect(list.map((row) => row.chartId)).toEqual([answer.chartId, undefined]);
    expect(list.map((v) => v.result)).toEqual([
      body.slice(0, 280),
      body.slice(0, 280),
    ]);
    expect(list[0]?.resultLength).toBe(body.length);
  });
  it("loads the selected sibling in full once, including a source after the preview", async () => {
    const contextual = await webChatTaskContext(
      request({
        chatTaskId: second.taskId,
        replyToMessageId: answer.originMessageId,
        replyToText: second.title,
      })
    );
    const list = rows(contextual.clientContext);
    expect(list.map((v) => v.result)).toEqual([body.slice(0, 280), body]);
    expect(list.filter((v) => v.selected).map((v) => v.taskId)).toEqual([
      second.taskId,
    ]);
    expect(contextual.clientContext?.[0]).toContain(second.title);
    expect(contextual.auth?.attributes.webChatResearchSession).toBe(
      "test-session"
    );
  });
  it("prefetches only a completed result explicitly named by its unique multiword title", async () => {
    const selected = { ...answer, title: "가람전력 설비투자" };
    vi.mocked(recentChatTaskContext).mockResolvedValue([selected, second]);
    const result = await webChatTaskContext(request(), [
      { type: "text", text: "가람전력 설비투자의 출처가 어디야?" },
    ]);
    expect(rows(result.clientContext).map((row) => row.result)).toEqual([
      body,
      body.slice(0, 280),
    ]);
    expect(getChatTaskContext).not.toHaveBeenCalled();
  });

  it.each([
    ["가람전력 설비투자", "가람전력 설비투자", "가람전력 설비투자"],
    [
      "가람전력 설비투자",
      "다온 반도체 매출",
      "가람전력 설비투자와 다온 반도체 매출",
    ],
    ["가람전력 설비투자", "다온 반도체 매출", "초가람전력 설비투자"],
    ["가람전력 설비투자", "다온 반도체 매출", "다음 주 날씨"],
    ["요약", "상세", "요약과 상세"],
  ])(
    "keeps previews for ambiguous or unrelated input %s / %s / %s",
    async (titleA, titleB, text) => {
      vi.mocked(recentChatTaskContext).mockResolvedValue([
        { ...answer, title: titleA },
        { ...second, title: titleB },
      ]);
      const result = await webChatTaskContext(request(), text);
      expect(rows(result.clientContext).map((row) => row.result)).toEqual([
        body.slice(0, 280),
        body.slice(0, 280),
      ]);
    }
  );
  it("does not fall back to a title match when an explicit reply is invalid", async () => {
    vi.mocked(recentChatTaskContext).mockResolvedValue([answer, second]);
    const explicit = await webChatTaskContext(
      request({ chatTaskId: "invalid", replyToMessageId: "wrong" }),
      answer.title
    );
    expect(rows(explicit.clientContext)[0]?.result).toBe(body.slice(0, 280));
  });

  it("can recover a selected older result but rejects a different original message", async () => {
    vi.mocked(recentChatTaskContext).mockResolvedValue([answer]);
    vi.mocked(getChatTaskContext).mockResolvedValue(second);
    const target = {
      chatTaskId: second.taskId,
      replyToMessageId: second.originMessageId,
    };
    const contextual = await webChatTaskContext(request(target));
    expect(getChatTaskContext).toHaveBeenCalledWith(
      scope,
      "test-session",
      second.taskId
    );
    expect(rows(contextual.clientContext).at(-1)?.result).toBe(body);
    vi.mocked(recentChatTaskContext).mockResolvedValue([answer]);
    const invalid = await webChatTaskContext(
      request({ ...target, replyToMessageId: "other:user" })
    );
    expect(rows(invalid.clientContext)).toHaveLength(1);
    expect(rows(invalid.clientContext)[0]?.result).toBe(body.slice(0, 280));
  });
});
