import { beforeEach, expect, it, vi } from "vitest";
import { executeReviewResearch } from "./execute";
import {
  readFilingComparison,
  readCashFlowBridge,
  type FilingObservation,
} from "./filing-observations";
import type {
  PersonalReviewContext,
  PersonalReviewCheckPlan,
  PersonalReviewDecision,
} from "@shared/personal-memory/review";
import type { ReviewFilingSource } from "@shared/personal-memory/review-research";

vi.mock("./filing-observations", () => ({
  readFilingComparison: vi.fn<typeof readFilingComparison>(),
  readCashFlowBridge: vi.fn<typeof readCashFlowBridge>(),
}));
beforeEach(() => vi.resetAllMocks());
const turn: PersonalReviewContext["turns"][number] = {
  sessionId: "chat-a",
  turnId: "turn-a",
  originMessageIds: ["message:origin"],
  question:
    "예시전자 2024년 연간 실적이 올랐다는데 현금도 늘었어? 모델 P-900은 어때?",
  answers: ["영업이익은 개선됐지만 현금 증가는 확인하지 못했다."],
  deliveredAt: "2025-04-30T00:00:00.000Z",
};
const asOf = new Date("2025-05-02T00:00:00.000Z");
const plan: PersonalReviewCheckPlan = {
  kind: "cash_conversion",
  cashMeasure: "growth_direction",
  stopRule: "cash_and_profit_grew",
  pricingScope: null,
  issuer: "예시전자",
  period: "2024년 연간",
  firstComparison:
    "같은 기간의 연결 영업이익과 영업현금흐름의 증감을 비교한다.",
  stopWhen: "두 금액 모두 늘면 종료한다.",
  followUp: {
    when: "영업이익이 늘고 영업현금흐름이 줄었을 때",
    check: "매출채권 조정액 한 건을 확인한다.",
    kind: "cash_bridge_if_profit_rises_while_cash_falls",
  },
  unavailableWhen: "금액의 기간이나 회사를 확인할 수 없으면 보류한다.",
  userExcerpt: "현금도 늘었어?",
  answerExcerpt: "현금 증가는 확인하지 못했다.",
};
const source: ReviewFilingSource = {
  issuer: "예시전자",
  corpCode: "00000001",
  receiptId: "20250301000001",
  url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250301000001",
  fiscalYear: 2024,
  period: "annual",
  periodLabel: "2024-01-01 ~ 2024-12-31",
  previousPeriodLabel: "2023-01-01 ~ 2023-12-31",
  retrievedAt: "2025-05-02T00:00:00.000Z",
  filingDate: "2025-03-01",
};
function run(
  changes: Partial<PersonalReviewCheckPlan> = {},
  conversation = turn
) {
  const decision: Extract<PersonalReviewDecision, { action: "investigate" }> = {
    action: "investigate",
    origin: { sessionId: turn.sessionId, turnId: turn.turnId },
    reason: "직전 답에는 현금흐름이 빠졌다.",
    question: turn.question,
    method: plan.firstComparison,
    stopCondition: plan.stopWhen,
    checkPlan: { ...plan, ...changes },
  };
  return executeReviewResearch({ decision, turn: conversation, asOf });
}
function observed(
  profit: [string, string],
  cash: [string, string]
): FilingObservation {
  return {
    status: "observed",
    source,
    excerpts: ["연결 영업이익 및 영업활동현금흐름 전년 동기·당기"],
    comparison: {
      kind: "cash_conversion",
      currency: "KRW",
      basis: "consolidated_annual",
      operatingIncome: { current: profit[1], previous: profit[0] },
      operatingCashFlow: { current: cash[1], previous: cash[0] },
    },
  };
}
const ratio: Partial<PersonalReviewCheckPlan> = {
  cashMeasure: "conversion_ratio",
  stopRule: "cash_conversion_stable_or_higher",
  followUp: {
    kind: "cash_bridge_if_conversion_falls",
    when: "영업현금흐름/영업이익이 하락하면",
    check: "매출채권의 현금흐름 기여액을 확인한다.",
  },
};

it("stops after both amounts rise even if their ratio falls and retains the actual answer excerpt", async () => {
  vi.mocked(readFilingComparison).mockResolvedValue(
    observed(["6", "33"], ["44", "73"])
  );
  const result = await run();
  expect(result).toMatchObject({
    status: "completed",
    baseline: { answerExcerpt: plan.answerExcerpt },
    steps: [
      {
        tool: "filing_comparison",
        input: {
          fiscalYear: 2024,
          period: "annual",
          cashMeasure: "growth_direction",
        },
        source,
        values: [
          { previous: "6", current: "33" },
          { previous: "44", current: "73" },
        ],
      },
    ],
  });
  expect(result.summary).toContain("영업현금흐름 금액도 늘었다");
  expect(result.summary).not.toContain("%");
  expect(readCashFlowBridge).not.toHaveBeenCalled();
});
it.each([
  ["130", "completed"],
  ["60", "held"],
] as const)(
  "decides the first stop independently of an unsupported possible follow-up (%s)",
  async (cash, status) => {
    vi.mocked(readFilingComparison).mockResolvedValue(
      observed(["100", "130"], ["100", cash])
    );
    const result = await run({
      followUp: {
        kind: "other",
        when: "이익이 늘어도 현금이 줄 때",
        check: "법인세 및 이자 전체 내역 확인",
      },
    });
    expect(result.status).toBe(status);
    expect(readCashFlowBridge).not.toHaveBeenCalled();
  }
);
it("holds when the model did not establish any supported stopping rule or trigger", async () => {
  vi.mocked(readFilingComparison).mockResolvedValue(
    observed(["100", "130"], ["100", "130"])
  );
  const result = await run({ stopRule: null, followUp: null });
  expect(result.status).toBe("held");
});
it("reads just one verified adverse movement on the absolute trigger and explains its signed change", async () => {
  vi.mocked(readFilingComparison).mockResolvedValue(
    observed(["100", "130"], ["100", "60"])
  );
  vi.mocked(readCashFlowBridge).mockResolvedValue({
    status: "observed",
    source,
    label: "매출채권의 증감",
    amount: { previous: "-5", current: "-35" },
    currency: "KRW",
    excerpts: ["매출채권의 증감 (35) (5)"],
  });
  const result = await run();
  expect(readCashFlowBridge).toHaveBeenCalledOnce();
  expect(result).toMatchObject({
    status: "completed",
    steps: [
      { tool: "filing_comparison" },
      {
        tool: "cash_flow_bridge",
        input: { receiptId: source.receiptId, focus: "receivables" },
        values: [{ label: "매출채권의 증감" }],
      },
    ],
  });
  expect(result.summary).toContain("기여액을 30 KRW 낮춘");
  expect(result.limitation).toContain("전체를 설명할 수 없다");
});
it.each([
  ["-4", "기여액을 1 KRW 높여"],
  ["-5", "기여액이 같아"],
])(
  "reports a targeted adjustment that counters the adverse explanation (%s)",
  async (current, expected) => {
    vi.mocked(readFilingComparison).mockResolvedValue(
      observed(["100", "130"], ["100", "60"])
    );
    vi.mocked(readCashFlowBridge).mockResolvedValue({
      status: "observed",
      source,
      label: "매출채권 증감",
      amount: { previous: "-5", current },
      currency: "KRW",
      excerpts: ["매출채권 증감"],
    });
    const result = await run();
    expect(result.status).toBe("completed");
    expect(result.summary).toContain(expected);
    expect(result.summary).toContain("낮춘 항목이라는 설명을 지지하지 않는다");
  }
);
it("uses an explicitly selected ratio trigger when OCF rises more slowly than profit, and preserves a missing bridge", async () => {
  vi.mocked(readFilingComparison).mockResolvedValue(
    observed(["6", "33"], ["44", "73"])
  );
  vi.mocked(readCashFlowBridge).mockResolvedValue({
    status: "unavailable",
    source,
    excerpts: [],
    reason: "연결 명세에서 매출채권 조정액을 찾을 수 없다.",
  });
  const result = await run(ratio);
  expect(result.status).toBe("held");
  expect(result.summary).toContain("733.33%→221.21%");
  expect(result.summary).toContain("금액 자체는 증가");
  expect(result.steps[1]?.source).toEqual(source);
  expect(readCashFlowBridge).toHaveBeenCalledOnce();
});
it("holds a zero-denominator ratio but still compares absolute amounts with an operating loss", async () => {
  vi.mocked(readFilingComparison).mockResolvedValue(
    observed(["0", "8"], ["-3", "-1"])
  );
  expect((await run(ratio)).status).toBe("held");
  const levels = await run();
  expect(levels.status).toBe("completed");
  expect(levels.summary).toContain("순현금유출");
  expect(readCashFlowBridge).not.toHaveBeenCalled();
});
it("retains source/limitation when price evidence lacks matching volumes and never investigates further", async () => {
  vi.mocked(readFilingComparison).mockResolvedValue({
    status: "unavailable",
    source,
    excerpts: ["P-900 2024년 판매단가 500원"],
    reason: "동일 모델의 비교 판매량을 확인할 수 없다.",
  });
  const result = await run({
    kind: "pricing_power",
    cashMeasure: null,
    pricingScope: "P-900",
    followUp: null,
  });
  expect(result).toMatchObject({
    status: "held",
    limitation: "동일 모델의 비교 판매량을 확인할 수 없다.",
    steps: [{ excerpts: ["P-900 2024년 판매단가 500원"] }],
  });
  expect(readCashFlowBridge).not.toHaveBeenCalled();
});
it("confines verified price-volume findings to the original SKU and never substitutes a different SKU or a whole company", async () => {
  vi.mocked(readFilingComparison).mockResolvedValue({
    status: "observed",
    source,
    excerpts: ["모델별 단가와 판매량"],
    comparison: {
      kind: "pricing_power",
      scope: "P-900",
      price: { previous: "12.50", current: "13.75" },
      quantity: { previous: "9007199254740992", current: "9007199254740993" },
      priceUnit: "USD/대",
      quantityUnit: "대",
    },
  });
  const p = {
    kind: "pricing_power",
    stopRule: "comparison_observed",
    cashMeasure: null,
    pricingScope: "P-900",
    followUp: null,
  } as const;
  expect((await run(p)).summary).toContain("단가를 올리면서 판매량을 유지");
  expect((await run({ ...p, pricingScope: null })).status).toBe("held");
  expect(
    (
      await run(
        { ...p, pricingScope: "P-901" },
        { ...turn, question: turn.question + " P-901" }
      )
    ).status
  ).toBe("held");
});
it.each([
  ["100", "completed"],
  ["90", "held"],
] as const)(
  "only triggers a pricing follow-up when the same SKU gains price and loses volume (%s)",
  async (currentQuantity, status) => {
    vi.mocked(readFilingComparison).mockResolvedValue({
      status: "observed",
      source,
      excerpts: ["동일 모델의 단가 및 수량"],
      comparison: {
        kind: "pricing_power",
        scope: "P-900",
        price: { previous: "12", current: "13" },
        quantity: { previous: "100", current: currentQuantity },
        priceUnit: "USD/대",
        quantityUnit: "대",
      },
    });
    const result = await run({
      kind: "pricing_power",
      stopRule: "price_up_volume_stable_or_higher",
      cashMeasure: null,
      pricingScope: "P-900",
      followUp: {
        kind: "pricing_if_price_rises_and_volume_falls",
        when: "단가는 오르고 수량은 줄면",
        check: "고객 이탈로 인한 감소인지 확인",
      },
    });
    expect(result.status).toBe(status);
    expect(result.steps).toHaveLength(1);
    expect(result.limitation.includes("수량 감소가 함께 관측")).toBe(
      status === "held"
    );
    expect(readCashFlowBridge).not.toHaveBeenCalled();
  }
);
it.each([
  "2024년 연간 연결",
  "연결 기준 2024년 연간",
  "2024 회계연도",
  "FY2024 annual",
  "2024년 연간 연결재무제표 기준",
])(
  "accepts an explicitly grounded consolidated annual period (%s)",
  async (period) => {
    vi.mocked(readFilingComparison).mockResolvedValue(
      observed(["100", "130"], ["100", "120"])
    );
    const result = await run(
      { period },
      { ...turn, question: turn.question + " " + period }
    );
    expect(result.status).toBe("completed");
    expect(result.steps[0]?.input).toMatchObject({
      period: "annual",
      fiscalYear: 2024,
    });
  }
);
it.each(["2024년 연간 별도", "2024년 연간 개별", "2024년 3분기"])(
  "does not substitute its consolidated YTD basis for a different or ambiguous period (%s)",
  async (period) => {
    const result = await run(
      { period },
      { ...turn, question: turn.question + " " + period }
    );
    expect(result.status).toBe("held");
    expect(readFilingComparison).not.toHaveBeenCalled();
  }
);
it.each(["2021년", null])(
  "grounds a shortened fiscal-period locator in the issuer's actual original exchange (%s)",
  async (period) => {
    const fy21 = {
      ...turn,
      question:
        "예시전자 2021년 연간 연결 실적에서 영업이익이 늘었다는데 현금도 늘었어?",
      answers: [
        "예시전자의 2021년 연간 연결 영업이익은 증가했다. 현금 증가는 확인하지 못했다.",
      ],
    };
    const comparison = observed(["10", "20"], ["15", "30"]);
    vi.mocked(readFilingComparison).mockResolvedValue({
      ...comparison,
      source: { ...source, fiscalYear: 2021 },
    });
    const result = await run({ period }, fy21);
    expect(result.status).toBe("completed");
    expect(result.steps[0]?.input).toMatchObject({
      fiscalYear: 2021,
      period: "annual",
    });
  }
);
it.each([
  ["2021년", "예시전자 2021년 영업이익이 늘었는데 현금도 늘었어?"],
  [
    "2021년",
    "예시전자 2021년 연간 및 예시전자 2021년 상반기를 보자. 현금도 늘었어?",
  ],
  [
    "2021년",
    "예시전자 2021년 연간 연결. 예시전자 2021년 3분기는? 현금도 늘었어?",
  ],
  ["2021년", "예시전자 2021년 연간과 3분기 비교. 현금도 늘었어?"],
  ["2021년", "예시전자와 다른회사 2021년 연간. 현금도 늘었어?"],
  ["2021년", "다른회사와 예시전자 2021년 연간. 현금도 늘었어?"],
  ["2021년", "가짜예시전자 2021년 연간. 현금도 늘었어?"],
  ["2021년", "예시전자 2021년 연간 별도 실적. 현금도 늘었어?"],
  [null, "예시전자 2020년 연간, 예시전자 2021년 연간. 현금도 늘었어?"],
])(
  "declines an unsupported or unbound period in the actual exchange: %s %s",
  async (period, question) => {
    expect(
      (
        await run(
          { period },
          { ...turn, question, answers: ["현금 증가는 확인하지 못했다."] }
        )
      ).status
    ).toBe("held");
    expect(readFilingComparison).not.toHaveBeenCalled();
  }
);
it("holds unknown checks, calendar ambiguities and missing original evidence without attempting IO", async () => {
  expect((await run({ kind: "other" })).status).toBe("held");
  expect((await run({ period: "이번 분기" })).status).toBe("held");
  expect(
    (
      await run(
        { period: "2024년 2분기" },
        { ...turn, question: turn.question + " 2024년 2분기" }
      )
    ).status
  ).toBe("held");
  expect((await run({ issuer: "임의회사" })).status).toBe("held");
  await expect(run({}, { ...turn, answers: ["다른 응답"] })).rejects.toThrow(
    "verified"
  );
  expect(readFilingComparison).not.toHaveBeenCalled();
});
it("leaves transport failure retryable", async () => {
  vi.mocked(readFilingComparison).mockRejectedValue(new Error("offline"));
  await expect(run()).rejects.toThrow("offline");
});
