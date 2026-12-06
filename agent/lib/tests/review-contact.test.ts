import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decideReviewContact } from "@agent/lib/review-contact";
import { getGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import type * as Environment from "@shared/environment";
import type { PersonalReviewContext } from "@shared/personal-memory/review";
import type { ReviewResearchResult } from "@shared/personal-memory/review-research";

vi.mock("@db/services/settings", () => ({
  getGatewayModel: vi.fn<typeof getGatewayModel>(),
}));
vi.mock("@shared/environment", async (importOriginal) => {
  const { env } = await importOriginal<typeof Environment>();
  return { env: { ...env, OPENROUTER_API_KEY: "review-contact-test-only" } };
});

const answer = "영업이익은 늘었어. 현금흐름은 아직 확인하지 못했어.";
const turn: PersonalReviewContext["turns"][number] = {
  sessionId: "user-private-thread",
  turnId: "origin-turn",
  originMessageIds: ["message:origin"],
  deliveredAt: "2026-11-30T01:00:00Z",
  question: "연간 영업이익이 늘었다는데 현금도 더 들어온 거야?",
  answers: [answer],
};
const sourceUrl = "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250311001085";
const observation = "2024년 연간 영업현금흐름은 전년보다 늘었다.";
const result: ReviewResearchResult = {
  status: "completed",
  summary: observation,
  limitation: "현금 증가의 지속성은 별개다.",
  baseline: {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    answerExcerpt: answer,
  },
  steps: [
    {
      tool: "filing_comparison",
      input: {
        company: "가상전자",
        fiscalYear: 2024,
        period: "annual",
        kind: "cash_conversion",
        cashMeasure: "growth_direction",
        pricingScope: null,
        asOf: "2026-11-30T01:30:00Z",
      },
      source: {
        issuer: "가상전자",
        corpCode: "00126380",
        receiptId: "20250311001085",
        url: sourceUrl,
        fiscalYear: 2024,
        period: "annual",
        periodLabel: "2024년 연간",
        previousPeriodLabel: "2023년 연간",
        filingDate: "2025-03-11",
        retrievedAt: "2026-11-30T01:31:00Z",
      },
      values: [
        {
          label: "연결 영업현금흐름",
          unit: "KRW",
          current: "40000",
          previous: "30000",
        },
      ],
      excerpts: ["영업활동현금흐름 40000 30000"],
      calculation: "당기와 전기 비교",
      observation,
    },
  ],
};
const base = {
  scope: { workspaceId: "owner-workspace", userId: "owner-internal-id" },
  turn,
  context: { turns: [turn], findings: [] },
  researchResult: result,
  researchFinishedAt: new Date("2026-11-30T01:32:00Z"),
  now: new Date("2026-11-30T01:33:00Z"),
};
const proposed = {
  action: "send_now",
  reason: "아직 답하지 못했던 현금에 관한 부분을 확인했다.",
  message: "아까 궁금했던 현금도 2024년에는 영업이익과 함께 늘었어.",
  timingTurn: 0,
  userQuote: "현금도 더 들어온 거야?",
  step: 0,
  evidenceQuote: observation,
};
const accepted = {
  supportsClaims: true,
  supportsTiming: true,
  addsToLastAnswer: true,
};
const api = vi.fn<typeof fetch>();
function reply(output: typeof proposed | typeof accepted) {
  api.mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          message: { role: "assistant", content: JSON.stringify(output) },
          finish_reason: "stop",
        },
      ],
    })
  );
}
beforeEach(() => {
  vi.mocked(getGatewayModel).mockResolvedValue(openRouterHydrogen.id);
  vi.stubGlobal("fetch", api);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("binds an evidence-checked draft to the actual question without exposing private identifiers to the model", async () => {
  reply(proposed);
  reply(accepted);
  const decision = await decideReviewContact(base);
  expect(decision).toMatchObject({
    action: "send_now",
    draft: {
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      text: proposed.message,
      sourceUrls: [sourceUrl],
    },
    timing: {
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      userQuote: proposed.userQuote,
    },
    evidence: { stepIndex: 0, quote: observation },
  });
  const request = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(request).toContain(turn.question);
  expect(request).toContain("2025-03-11");
  expect(request).toContain("2026-11-30T01:31:00Z");
  expect(request).toContain(base.researchFinishedAt.toISOString());
  expect(request).not.toContain(turn.sessionId);
  expect(request).not.toContain(base.scope.userId);
  expect(api).toHaveBeenCalledTimes(2);
});

it.each([
  ["use_on_return", "우선 다른 질문을 확인하고 있어.", "다른 주제로 넘어갔다."],
  [
    "close",
    "현금흐름은 더 이상 챙기지 않아도 돼.",
    "사용자가 관심을 철회했다.",
  ],
  ["close", "그 수치는 이미 확인했어.", "이미 판단에 반영했다."],
])(
  "consults later context and stores no candidate for %s",
  async (action, question, reason) => {
    reply({ ...proposed, action, reason });
    const latest = {
      ...turn,
      sessionId: "another-topic",
      turnId: "latest",
      question,
      deliveredAt: "2026-11-30T01:32:10Z",
      answers: ["알겠어."],
    };
    const finding = {
      id: "private-finding-id",
      sessionId: turn.sessionId,
      text: "회신으로 이미 전달된 근거",
      deliveredAt: "2026-11-30T01:32:01Z",
    };
    expect(
      await decideReviewContact({
        ...base,
        context: { turns: [latest, turn], findings: [finding] },
      })
    ).toEqual({
      action,
      reason,
      draft: null,
      timing: null,
      evidence: null,
    });
    const request = await new Response(api.mock.calls[0]?.[1]?.body).text();
    expect(request).toContain(question);
    expect(request).toContain(finding.text);
    expect(request.indexOf(turn.question)).toBeLessThan(
      request.indexOf(question)
    );
    expect(api).toHaveBeenCalledOnce();
  }
);

it.each([
  { timingTurn: 8 },
  { userQuote: "내일 발표 전 알려주세요." },
  { evidenceQuote: "오늘 발표한 실적" },
  { step: 1 },
  { message: "다른 근거 https://example.com" },
])(
  "holds a proposal with an invalid timing cue or source instead of retaining its draft",
  async (fields) => {
    reply({ ...proposed, ...fields });
    expect(await decideReviewContact(base)).toMatchObject({
      action: "use_on_return",
      draft: null,
    });
    expect(api).toHaveBeenCalledOnce();
  }
);

it.each(["supportsClaims", "supportsTiming", "addsToLastAnswer"])(
  "does not retain a draft that fails %s",
  async (key) => {
    reply(proposed);
    reply({ ...accepted, [key]: false });
    expect(await decideReviewContact(base)).toMatchObject({
      action: key === "addsToLastAnswer" ? "close" : "use_on_return",
      draft: null,
    });
    expect(api).toHaveBeenCalledTimes(2);
  }
);

it("closes an exact repeat of a published finding", async () => {
  reply(proposed);
  const finding = {
    id: "earlier-finding",
    sessionId: turn.sessionId,
    text: proposed.message,
    deliveredAt: turn.deliveredAt,
  };
  expect(
    await decideReviewContact({
      ...base,
      context: { turns: [turn], findings: [finding] },
    })
  ).toMatchObject({
    action: "close",
    draft: null,
  });
  expect(api).toHaveBeenCalledOnce();
});

it("compares 13-digit public won amounts while retaining signs, decimal precision, and source-text privacy", async () => {
  const first = result.steps[0];
  if (!first) throw new Error("Missing fixture step");
  const step = {
    ...first,
    values: [
      {
        label: "매출채권 조정",
        unit: "KRW",
        current: "-7302604000000",
        previous: "1269982000000",
      },
      {
        label: "소수 표시 예시",
        unit: "KRW",
        current: "-07302604000000.50",
        previous: "0001.20",
      },
    ],
    excerpts: ["매출채권 조정액", "제외할 원문: 990101-1234567"],
  };
  reply(proposed);
  reply(accepted);
  const input = { ...base, researchResult: { ...result, steps: [step] } };
  expect(await decideReviewContact(input)).toMatchObject({
    action: "send_now",
  });
  const prompt = await new Response(api.mock.calls[0]?.[1]?.body).text();
  for (const value of [
    "-7,302,604,000,000",
    "1,269,982,000,000",
    "-07,302,604,000,000.50",
    "0,001.20",
  ])
    expect(prompt).toContain(value);
  expect(prompt).not.toContain("990101-1234567");
  expect(prompt).not.toContain("7302604000000");
  api.mockClear();
  // The same digits in the user's free text have no source-verified numeric type.
  const latest = {
    ...turn,
    question: "개인 참고 번호 1269982000000 확인해줘.",
  };
  expect(
    await decideReviewContact({
      ...input,
      turn: latest,
      context: { turns: [latest], findings: [] },
    })
  ).toMatchObject({ action: "use_on_return", draft: null });
  expect(api).not.toHaveBeenCalled();
});

it("cannot cite a material finding using another filing’s URL or an unobserved second step", async () => {
  const first = result.steps[0];
  if (!first?.source) throw new Error("Expected the fixture's source");
  reply(proposed);
  const wrongLink = {
    ...first,
    source: {
      ...first.source,
      url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250301999999",
    },
  };
  expect(
    await decideReviewContact({
      ...base,
      researchResult: { ...result, steps: [wrongLink] },
    })
  ).toMatchObject({ action: "use_on_return", draft: null });
  reply({ ...proposed, step: 1 });
  const emptySecond = { ...first, values: [] };
  expect(
    await decideReviewContact({
      ...base,
      researchResult: {
        ...result,
        status: "held",
        steps: [first, emptySecond],
      },
    })
  ).toMatchObject({ action: "use_on_return", draft: null });
  expect(api).toHaveBeenCalledTimes(2);
});

it("skips missing, retracted or private baselines and held research without verifiable evidence", async () => {
  for (const input of [
    { ...base, context: { turns: [], findings: [] } },
    {
      ...base,
      researchResult: {
        ...result,
        baseline: { ...result.baseline, turnId: "another-turn" },
      },
    },
    {
      ...base,
      researchResult: { ...result, status: "held" as const, steps: [] },
    },
    {
      ...base,
      context: {
        turns: [{ ...turn, question: "여기 계좌번호: 012345" }],
        findings: [],
      },
    },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Exercise each independently invalid evidence boundary.
    expect(await decideReviewContact(input)).toMatchObject({
      action: "use_on_return",
      draft: null,
    });
  }
  expect(api).not.toHaveBeenCalled();
});
