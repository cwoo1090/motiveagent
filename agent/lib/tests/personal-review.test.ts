import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decidePersonalReview as reviewBatch } from "@agent/lib/personal-review";
import { getGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import type * as Environment from "@shared/environment";
import {
  personalReviewDecisionSchema,
  type PersonalReviewCheckPlan,
  type PersonalReviewContext,
} from "@shared/personal-memory/review";
import type { ReviewResearchStep } from "@shared/personal-memory/review-research";

vi.mock("@db/services/settings", () => ({
  getGatewayModel: vi.fn<typeof getGatewayModel>(),
}));
vi.mock("@shared/environment", async (importOriginal) => {
  const { env } = await importOriginal<typeof Environment>();
  return { env: { ...env, OPENROUTER_API_KEY: "personal-review-test-only" } };
});

const scope = { userId: "test-investor", workspaceId: "isolated-workspace" };
const now = new Date("2026-12-01T01:30:00Z");
const turn = {
  sessionId: "private-investment-thread",
  turnId: "private-question-turn",
  originMessageIds: ["message:private-origin"],
  deliveredAt: "2026-11-30T01:30:00Z",
  question: "실적은 괜찮아 보였는데 발표 뒤 왜 하락했을까?",
  answers: ["실적과 발표 직후의 회사 주가만 확인했어."],
};
const context: PersonalReviewContext = {
  turns: [turn],
  notes: [],
  dreams: [],
  findings: [],
  previous: [],
};
const origin = { sessionId: turn.sessionId, turnId: turn.turnId };
const candidate = {
  action: "investigate" as const,
  origin,
  question: "비슷한 기업도 그 시점에 하락했는가?",
  reason: "이전 답은 회사 지표만 사용해 시장 공통 반응과 구분하지 못했다.",
  method: "같은 거래일의 동종사 수익률을 비교한다.",
  stopCondition: "회사와 동종사 주가가 비슷한 폭으로 하락했을 때.",
};
const plan: PersonalReviewCheckPlan = {
  kind: "other",
  cashMeasure: null,
  pricingScope: null,
  stopRule: null,
  issuer: null,
  period: null,
  firstComparison: candidate.method,
  stopWhen: candidate.stopCondition,
  followUp: {
    when: "같은 거래일에 회사만 하락했을 때",
    check: "회사의 실적 발표문에서 직전 전망이 바뀐 부분을 대조한다.",
    kind: "other",
  },
  unavailableWhen: "동일한 거래일로 비교할 동종사 수익률이 없을 때.",
  userExcerpt: "발표 뒤 왜 하락했을까?",
  answerExcerpt: "회사 주가만 확인했어.",
};
const choice = {
  action: candidate.action,
  turn: 0,
  question: candidate.question,
  checkPlan: plan,
  reason: candidate.reason,
  condition: null,
  differenceFromPrior: null,
  noteIndexes: [],
  dreamIndexes: [],
};
const api = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.mocked(getGatewayModel).mockResolvedValue(openRouterHydrogen.id);
  vi.stubGlobal("fetch", api);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
function answer(content: string) {
  return Response.json({
    choices: [
      {
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
  });
}

async function decidePersonalReview(input: Parameters<typeof reviewBatch>[0]) {
  const decisions = await reviewBatch(input);
  expect(decisions).toHaveLength(1);
  return decisions[0];
}

function respond(
  fields: {
    action?: string;
    reason?: string;
    turn?: number | null;
    question?: string | null;
    checkPlan?: PersonalReviewCheckPlan | null;
    differenceFromPrior?: string | null;
  } = {}
) {
  const reply = { ...choice, ...fields };
  const selected = reply.checkPlan;
  if (!selected) {
    api.mockResolvedValueOnce(answer(JSON.stringify({ choices: [reply] })));
    return;
  }
  const {
    kind,
    cashMeasure = null,
    pricingScope = null,
    stopRule = null,
    followUp,
    ...observation
  } = selected;
  const check = followUp && { when: followUp.when, check: followUp.check };
  api.mockResolvedValueOnce(
    answer(
      JSON.stringify({
        choices: [{ ...reply, checkPlan: { ...observation, followUp: check } }],
      })
    )
  );
  if (reply.action === "investigate")
    api.mockResolvedValueOnce(
      answer(
        JSON.stringify({
          kind,
          cashMeasure,
          pricingScope,
          stopRule,
          followUpKind: followUp?.kind ?? null,
        })
      )
    );
}

it("anchors an independently proposed check in a delivered exchange without any notes", async () => {
  respond();
  await expect(decidePersonalReview({ scope, context, now })).resolves.toEqual({
    ...candidate,
    checkPlan: plan,
  });
  const payload = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(payload).toContain(turn.question);
  expect(payload).toContain(turn.answers[0]);
  expect(payload).not.toContain(turn.sessionId);
  expect(payload).not.toContain(scope.userId);
  expect(payload).not.toContain("cash_conversion");
  expect(payload).not.toContain("pricing_power");
  expect(api.mock.calls.length).toBe(2);
  const routing = await new Response(api.mock.calls[1]?.[1]?.body).text();
  expect(routing).toContain(plan.firstComparison);
  expect(routing).toContain("cash_conversion");
});

it("returns both independent checks from a single exchange in priority order", async () => {
  const { kind, cashMeasure, pricingScope, stopRule, followUp, ...first } =
    plan;
  const observation = { ...first, followUp: null };
  const second = {
    ...choice,
    question: "공시가 나왔는가?",
    checkPlan: {
      ...observation,
      firstComparison: "공시 접수 여부를 확인한다.",
    },
  };
  api.mockResolvedValueOnce(
    answer(
      JSON.stringify({
        choices: [{ ...choice, checkPlan: observation }, second],
      })
    )
  );
  const route = {
    kind,
    cashMeasure,
    pricingScope,
    stopRule,
    followUpKind: followUp?.kind ?? null,
  };
  api
    .mockResolvedValueOnce(answer(JSON.stringify(route)))
    .mockResolvedValueOnce(answer(JSON.stringify(route)));
  const results = await reviewBatch({ scope, context, now });
  expect(results).toMatchObject([
    { action: "investigate", question: choice.question },
    { action: "investigate", question: second.question },
  ]);
});

it.each([
  { checkPlan: { ...plan, userExcerpt: "다른 투자자가 물은 질문" } },
  { checkPlan: { ...plan, answerExcerpt: "아직 전달하지 않은 내부 메모" } },
  {
    checkPlan: {
      ...plan,
      followUp: {
        when: plan.stopWhen,
        check: "추가 조사",
        kind: "other" as const,
      },
    },
  },
  { turn: 1 },
  { checkPlan: null },
])("rejects an ungrounded or incomplete proposal", async (invalid) => {
  respond(invalid);
  await expect(decidePersonalReview({ scope, context, now })).rejects.toThrow(
    /Personal review/u
  );
});

it("keeps historical investigative decisions readable without assigning executable checks", () => {
  expect(personalReviewDecisionSchema.parse(candidate)).toEqual(candidate);
});

it("allows a new staged check for an older proposal that could not execute", async () => {
  respond();
  await expect(
    decidePersonalReview({
      scope,
      context: { ...context, previous: [candidate] },
      now,
    })
  ).resolves.toMatchObject({ action: "investigate", checkPlan: plan });
});

it.each(["growth_direction", "conversion_ratio"] as const)(
  "retains the selected cash measure %s during classification",
  async (measure) => {
    const growth = measure === "growth_direction";
    const userText = growth
      ? "우리기업의 2024년 연간 실적에서 이익이 늘면서 실제 현금 유입액도 늘었을까?"
      : "우리기업의 2024년 연간 영업현금흐름을 영업이익으로 나눈 전환율은 전년보다 어때?";
    const delivered =
      "같은 기간 영업이익만 확인했고 현금흐름은 아직 살펴보지 않았어.";
    const when = growth
      ? "이익은 늘고 영업현금흐름은 줄었을 때"
      : "영업현금흐름을 영업이익으로 나눈 비율이 낮아졌을 때";
    const stop = growth
      ? "영업이익과 영업현금흐름 금액이 모두 늘었을 때"
      : "전환율이 유지되거나 높아졌을 때";
    const followKind = growth
      ? "cash_bridge_if_profit_rises_while_cash_falls"
      : "cash_bridge_if_conversion_falls";
    const first = growth
      ? "전년과 당년의 영업이익 및 영업현금흐름 절대액의 증감 방향을 비교한다."
      : "전년과 당년의 영업현금흐름을 각 기간의 양의 영업이익으로 나눈다.";
    const target: PersonalReviewCheckPlan = {
      ...plan,
      userExcerpt: userText,
      answerExcerpt: delivered,
      kind: "cash_conversion",
      cashMeasure: measure,
      stopRule: growth
        ? "cash_and_profit_grew"
        : "cash_conversion_stable_or_higher",
      issuer: "우리기업",
      period: "2024년 연간",
      firstComparison: first,
      stopWhen: stop,
      followUp: {
        kind: followKind,
        when,
        check: "공시된 운전자본 조정 항목 한 개를 확인한다.",
      },
    };
    respond({ question: userText, checkPlan: target });
    const inputs = {
      ...context,
      turns: [{ ...turn, question: userText, answers: [delivered] }],
    };
    await expect(
      decidePersonalReview({ scope, context: inputs, now })
    ).resolves.toMatchObject({
      action: "investigate",
      checkPlan: {
        ...target,
        stopWhen: growth ? stop : "OCF(t) / OP(t) ≥ OCF(t−1y) / OP(t−1y)",
        followUp: {
          ...target.followUp,
          when: growth ? when : "OCF(t) / OP(t) < OCF(t−1y) / OP(t−1y)",
        },
      },
    });
  }
);

it.each([
  { issuer: "실제로 언급되지 않은 회사" },
  { period: "2026년 3분기 누적" },
])(
  "holds when the proposed public issuer or period has no basis in the exchange",
  async (target) => {
    respond({ checkPlan: { ...plan, ...target } });
    await expect(
      decidePersonalReview({ scope, context, now })
    ).resolves.toMatchObject({
      action: "wait",
      origin,
    });
  }
);

it.each([
  {
    product: "스탠더드",
    kind: "pricing_power",
    followKind: "pricing_if_price_rises_and_volume_falls",
  },
  { product: "언급되지 않은 별도 상품", kind: "other", followKind: "other" },
])(
  "matches a price/volume branch only for the requested product $product",
  async ({ product, kind, followKind }) => {
    const user =
      "우리기업 스탠더드 제품은 2024년 연간 가격을 올리고도 판매량을 유지했어?";
    const baseline = "단가만 확인했어.";
    const check: PersonalReviewCheckPlan = {
      ...plan,
      userExcerpt: user,
      answerExcerpt: baseline,
      issuer: "우리기업",
      period: "2024년 연간",
      kind: "pricing_power",
      pricingScope: product,
      firstComparison: "같은 제품의 실현단가와 판매량을 작년과 비교한다.",
      stopWhen: "단가가 올랐고 판매량이 유지되거나 늘었을 때.",
      followUp: {
        when: "단가는 올랐는데 판매량이 줄었을 때",
        check: "기존 고객의 주문량이 달라졌는지 확인한다.",
        kind: "pricing_if_price_rises_and_volume_falls",
      },
    };
    respond({ question: user, checkPlan: check });
    const inputs = {
      ...context,
      turns: [{ ...turn, question: user, answers: [baseline] }],
    };
    await expect(
      decidePersonalReview({ scope, context: inputs, now })
    ).resolves.toMatchObject({
      action: "investigate",
      checkPlan: { kind, followUp: { kind: followKind } },
    });
  }
);

it("requires genuine user and answer evidence before any model call", async () => {
  const revised = {
    ...context,
    turns: [{ ...turn, originMessageIds: [], answers: [] }],
  };
  await expect(
    decidePersonalReview({ scope, context: revised, now })
  ).resolves.toMatchObject({ action: "wait", origin: null });
  expect(api).not.toHaveBeenCalled();
});

it("grounds an untargeted close only when exactly one original exchange exists", async () => {
  const untargeted = {
    action: "close",
    turn: null,
    reason: "이전 답에서 사용자의 질문을 충분히 해결했다.",
    question: null,
    checkPlan: null,
  };
  respond(untargeted);
  await expect(decidePersonalReview({ scope, context, now })).resolves.toEqual({
    action: "close",
    origin,
    reason: untargeted.reason,
  });
  const revised = { ...context, turns: [turn, { ...turn, turnId: "other" }] };
  respond(untargeted);
  await expect(
    decidePersonalReview({ scope, context: revised, now })
  ).resolves.toMatchObject({
    action: "wait",
    origin: null,
  });
});

it("does not send a sensitive mix of personal notes and chat data to the reviewer", async () => {
  const revised = {
    ...context,
    notes: [
      {
        id: "private-note",
        revision: 2,
        kind: "profile" as const,
        title: "비공개 메모",
        body: "계좌번호: 0123456789",
      },
    ],
  };
  await expect(
    decidePersonalReview({ scope, context: revised, now })
  ).resolves.toMatchObject({ action: "wait", origin: null });
  expect(api).not.toHaveBeenCalled();
});

it("holds the same method even if the model labels it a new discovery", async () => {
  respond({ differenceFromPrior: "아직 조사하지 않았다." });
  const revised = { ...context, previous: [{ ...candidate, checkPlan: plan }] };
  await expect(
    decidePersonalReview({ scope, context: revised, now })
  ).resolves.toMatchObject({ action: "wait", origin });
});

it("considers withheld research separately from delivered findings and holds a repeated method", async () => {
  const revised: PersonalReviewContext = {
    ...context,
    research: [
      {
        origin,
        question: candidate.question,
        method: candidate.method,
        result: {
          status: "held",
          summary: "동일 기간 판매량이 공개되지 않아 비교를 보류했다.",
          limitation: "실현 단가만으로는 두 설명을 구분할 수 없다.",
          baseline: { ...origin, answerExcerpt: plan.answerExcerpt },
          steps: [],
        },
      },
    ],
  };
  respond({ differenceFromPrior: "자료를 다시 읽는다." });
  await expect(
    decidePersonalReview({ scope, context: revised, now })
  ).resolves.toMatchObject({
    action: "wait",
    origin,
  });
  const payload = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(payload).toContain("동일 기간 판매량이 공개되지 않아");
  expect(payload).not.toContain(turn.sessionId);
});

it.each([
  {
    secondary: "재고 변동을 확인한다.",
    reachedBridge: true,
    expected: "investigate",
  },
  {
    secondary: "receivables 변동을 확인한다.",
    reachedBridge: true,
    expected: "wait",
  },
  {
    secondary: "재고 변동을 확인한다.",
    reachedBridge: false,
    expected: "wait",
  },
])(
  "reopens an unresolved bridge for new evidence, $secondary ($reachedBridge)",
  async ({ secondary, reachedBridge, expected }) => {
    const question = "영업이익이 늘었는데 현금은 줄어든 이유가 뭘까?";
    const baseline = "영업이익과 영업현금흐름의 방향만 확인했어.";
    const first = "전년 동기 영업이익과 현금흐름 원금액의 방향을 비교한다.";
    const oldFollow = {
      when: "이익은 늘고 현금은 줄었다.",
      check: "매출채권 변동을 확인한다.",
      kind: "cash_bridge_if_profit_rises_while_cash_falls" as const,
    };
    const oldPlan: PersonalReviewCheckPlan = {
      ...plan,
      kind: "cash_conversion",
      cashMeasure: "growth_direction",
      userExcerpt: question,
      answerExcerpt: baseline,
      firstComparison: first,
      stopWhen: "이익과 현금이 모두 늘었다.",
      stopRule: "cash_and_profit_grew",
      followUp: oldFollow,
    };
    const past = { ...candidate, question, method: first, checkPlan: oldPlan };
    const observation: ReviewResearchStep = {
      tool: "filing_comparison",
      input: {
        company: "가상기업",
        fiscalYear: 2024,
        period: "annual",
        kind: "cash_conversion",
        cashMeasure: "growth_direction",
        pricingScope: null,
        asOf: now.toISOString(),
      },
      source: null,
      excerpts: [],
      values: [],
      calculation: null,
      observation: "이익은 늘고 현금은 줄었다.",
    };
    const steps: ReviewResearchStep[] = [observation];
    if (reachedBridge)
      steps.push({
        ...observation,
        tool: "cash_flow_bridge",
        observation: "매출채권 조정값이 없다.",
      });
    const inputs: PersonalReviewContext = {
      ...context,
      turns: [{ ...turn, question, answers: [baseline] }],
      previous: [past],
      research: [
        {
          origin,
          question,
          method: first,
          checkPlan: oldPlan,
          result: {
            status: "held",
            summary: "자료가 부족하다.",
            limitation: "차이의 원인은 모른다.",
            baseline: { ...origin, answerExcerpt: baseline },
            steps,
          },
        },
      ],
    };
    respond({
      question,
      checkPlan: { ...oldPlan, followUp: { ...oldFollow, check: secondary } },
      differenceFromPrior:
        "다른 운전자본 항목이 현금 차이에 기여했는지 확인한다.",
    });
    await expect(
      decidePersonalReview({ scope, context: inputs, now })
    ).resolves.toMatchObject({ action: expected });
  }
);

it("shows a later correction and delivered findings to the model when it closes a topic", async () => {
  const revised = {
    ...context,
    turns: [
      {
        ...turn,
        turnId: "later-turn",
        question: "주가 쪽은 그만 보자.",
        answers: ["알겠어."],
        deliveredAt: now.toISOString(),
      },
      turn,
    ],
    findings: [
      {
        id: "finding-id",
        sessionId: turn.sessionId,
        deliveredAt: turn.deliveredAt,
        text: "이미 전달된 비교야.",
      },
    ],
  };
  respond({
    action: "close",
    turn: 1,
    reason: "사용자가 이 조사를 그만 보자고 했다.",
    question: null,
    checkPlan: null,
  });
  await expect(
    decidePersonalReview({ scope, context: revised, now })
  ).resolves.toMatchObject({ action: "close", origin });
  const payload = await new Response(api.mock.calls[0]?.[1]?.body).text();
  expect(payload).toContain("주가 쪽은 그만 보자.");
  expect(payload).toContain("이미 전달된 비교야.");
  expect(payload).not.toContain("finding-id");
});
