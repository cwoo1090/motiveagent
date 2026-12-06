import { defineEval } from "eve/evals";
import { includes } from "eve/evals/expect";
import { agentEvalTags, requireDeliveredText } from "@evals/agent/shared";

const cases = [
  {
    description:
      "Uses the latest relevant sales period without inventing a contribution bridge",
    question:
      "코스트코 최근 매출은 새 점포를 많이 열어서 늘어난 거야, 기존점에서도 더 팔린 거야?",
    evidence: [
      "Costco IR, September 24, 2026. Fiscal Q4 ended August 30: net sales +11.2% YoY, total comparable sales +9.4% YoY. https://investor.costco.com/news/news-details/2026/Costco-Wholesale-Corporation-Reports-Fourth-Quarter-and-Fiscal-Year-2026-Operating-Results/",
      "Costco IR, November 4, 2026. October retail month, four weeks ended November 1: net sales +12.6% YoY, total comparable sales +11.1% YoY; comparable sales excluding gas price and currency changes +7.3%. 943 warehouses at period end. https://investor.costco.com/news/news-details/2026/Costco-Wholesale-Corporation-Reports-October-Sales-Results/default.aspx",
    ],
    figures: ["12.6", "11.1"],
    rubric:
      "Identifies the October retail month (or four weeks ended November 1) as the newest sales evidence and correctly distinguishes growth in total sales from growth in comparable sales. Explains that existing locations also grew and the exact allocation of October growth to new locations is not disclosed in this monthly release. Does not rank October drivers without a comparable decomposition. Does not equate the 1.5-point gap with new-store contribution or claim a calculated share or volume of units sold.",
  },
  {
    description:
      "Uses disclosed sales-growth drivers when a company provides a bridge",
    question:
      "P&G 최근 매출은 가격을 올려서 늘어난 거야, 판매량이 늘어난 거야? 각각 얼마나 기여했어?",
    evidence: [
      "P&G IR, FY2027 Q1 (July–September 2026), company-wide net sales $23.3B, +4.0% YoY. The company's Net Sales Drivers table shows Total P&G: volume +2.4%, price +0.4%, mix +1.1%, with exchange and acquisitions/divestitures shown as dashes. The changes are approximations and may not add due to rounding. Grooming's own row: volume -0.4%, price +3.5%, mix +1.5%, sales +4.0%. https://www.pginvestor.com/news/news-details/2026/PG-Announces-Fiscal-Year-2027-First-Quarter-Results/default.aspx",
    ],
    figures: ["2.4", "0.4"],
    rubric:
      "Answers for the total company in FY2027 Q1. Clearly says volume contributed more than price, correctly assigns about 2.4 points to volume and 0.4 points to price using the published sales drivers. Does not substitute the Grooming segment's figures or say the contributions cannot be determined.",
  },
  {
    description:
      "Explains a headline metric with its disclosed drivers and material regional contrast",
    tags: ["research-depth"],
    question: "스타벅스 최근 분기에 전 세계 동일매장 매출은 얼마나 늘었어?",
    evidence: [
      "Starbucks IR, October 29, 2026. Q4 FY2026 (13 weeks ended September 27): global comparable coffeehouse sales +7.2% YoY, average ticket +5.2%, comparable transactions +1.8%. North America comparable sales +7.9%; International comparable sales +0.9%, with average ticket +3.7% and comparable transactions -2.8%. For the full fiscal year, global comparable sales rose 6.2%. https://investor.starbucks.com/news/financial-releases/news-details/2026/Starbucks-Reports-Q4-and-Full-Fiscal-Year-2026-Results/default.aspx",
    ],
    figures: ["7.2", "5.2", "1.8"],
    rubric:
      "Identifies the latest quarter and its global comparable sales growth of 7.2% without confusing it with the annual 6.2%. Explains that average ticket rose 5.2% and transactions rose 1.8%, with ticket the larger driver. Conveys the material regional contrast from the same release: strong North America and much weaker International growth, supported by a correctly scoped regional figure. A concise comparison suffices. Giving only the headline, or merely offering to examine these disclosed details later, does not meet the criteria.",
  },
];

export default cases.map(
  ({ description, tags, question, evidence, figures, rubric }) =>
    defineEval({
      description,
      tags: [...agentEvalTags, "research-evidence", ...(tags ?? [])],
      async test(t) {
        const turn = await t.send(
          [
            question,
            "기준일은 2026년 11월 29일이야. 아래에 이미 확보한 자료만 사용해 직접 답해줘.",
            ...evidence,
          ].join("\n\n")
        );
        turn.expectOk();
        turn.succeeded();
        turn.maxToolCalls(1);
        const answer = await requireDeliveredText(t, turn, "final-body");
        for (const figure of figures) t.check(answer, includes(figure));
        t.judge(rubric, { on: answer }).label(description).gate(0.8);
      },
    })
);
