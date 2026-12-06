import { expect, it } from "vitest";
import { interviewBriefingPassages, supportsBriefingContext } from "./briefing";

it("includes a reported cause and an explicit priority outside the headline snippets", () => {
  const result =
    "Revenue was $12 billion and quarterly operating profit was $2 billion.";
  const cause =
    "The profit improvement was driven by lower production costs after the new factory opened.";
  const plan =
    "Our priority is expanding production capacity to meet the orders already on hand.";
  const disclaimer =
    "Our plans are forward-looking statements and actual results could differ materially.";
  const selected = interviewBriefingPassages(
    [result, cause, plan, disclaimer].join("\n\n"),
    [result]
  );
  expect(selected).toEqual([
    { topic: "driver", excerpt: cause },
    { topic: "priority", excerpt: plan },
    { topic: "result", excerpt: result },
  ]);
  expect(
    supportsBriefingContext(
      "생산 원가가 낮아진 덕분에 이익이 늘었습니다.",
      cause
    )
  ).toBe(true);
  expect(
    supportsBriefingContext("생산 능력 확대가 저희 우선순위입니다.", plan)
  ).toBe(true);
  expect(supportsBriefingContext("원가가 낮아진 덕분입니다.", result)).toBe(
    false
  );
  expect(
    supportsBriefingContext("공장 투자가 저희 우선순위입니다.", result)
  ).toBe(false);
});

it("keeps numeric-only releases factual and finds qualitative Korean commentary", () => {
  const sales =
    "연결 기준으로 이번 분기 매출은 10조 원, 영업이익은 1조 원을 기록했습니다.";
  expect(
    interviewBriefingPassages(sales, [sales]).map((row) => row.topic)
  ).toEqual(["result"]);
  const driver =
    "신규 고객 주문이 늘어난 데 힘입어 기업용 제품의 판매가 개선됐습니다.";
  const priority =
    "확보한 주문을 제때 공급하기 위해 생산 설비 투자를 확대할 계획입니다.";
  const found = interviewBriefingPassages(
    [sales, driver, priority].join("\n\n"),
    [sales]
  );
  expect(found).toContainEqual({ topic: "driver", excerpt: driver });
  expect(found).toContainEqual({ topic: "priority", excerpt: priority });
});

it("recognizes a past business driver and prefers a stated plan for the outlook", () => {
  const cause =
    "We had a focus on premium products. Strong demand led to higher selling prices.";
  const plan = "We will expand production to meet orders from new customers.";
  const calendar =
    "We plan to host a live earnings webcast to discuss our products.";
  const evidence = interviewBriefingPassages(
    [calendar, cause, plan].join("\n\n"),
    []
  );
  expect(evidence.some((item) => item.excerpt === calendar)).toBe(false);
  expect(evidence.find((item) => item.topic === "driver")?.excerpt).toBe(cause);
  expect(evidence.find((item) => item.topic === "priority")?.excerpt).toBe(
    plan
  );
  expect(
    supportsBriefingContext("수요 증가에 힘입어 가격이 올랐습니다.", cause)
  ).toBe(true);
});

it("prefers concrete business changes and excludes product publicity as an earnings cause", () => {
  const total = "Revenue was $20 billion and increased 8%.";
  const promotion =
    "These product launches are driven by years of research investment to offer customers greater value.";
  const gain = "Wholesale revenue increased 18%.";
  const loss = "Retail revenue decreased 4%.";
  const choices = interviewBriefingPassages(
    [total, promotion, gain, loss].join("\n\n"),
    [total]
  );
  expect(choices).toContainEqual({ topic: "result", excerpt: gain });
  expect(choices).toContainEqual({ topic: "result", excerpt: loss });
  expect(choices.some(({ excerpt }) => excerpt === promotion)).toBe(false);
  expect(
    supportsBriefingContext(
      "연구개발 투자 덕분에 전사 매출이 늘었습니다.",
      promotion,
      "driver"
    )
  ).toBe(false);
});
