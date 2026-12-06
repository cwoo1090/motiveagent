import { visibleInterviewText, type InterviewEvidence } from "./evidence";

const driver =
  /\b(?:driven|supported|led|helped|boosted|offset|affected|impacted)\s+(?:primarily\s+|largely\s+|in part\s+)?by\b|\b(?:led to|result(?:ed|ing) in|because of|due to|as a result of|attributable to|including [^.,;\n]{1,65} contribution|contribut(?:ed|ing) to|on the back of|benefit(?:ed|ted)? from|as demand for|thanks to)\b|힘입어|힘입은|영향으로|영향을 (?:받|미)|영향이|견인|기인|덕분|때문|주된 요인|실적을 이끈|수요.{0,24}(?:늘|증가|확대|회복|감소|둔화).{0,24}(?:면서|따라|힘입|영향)/iu;
const priority =
  /\b(?:prioriti[sz](?:e|es|ing)|our priorit(?:y|ies)|our focus is|our (?:strategy|growth|momentum) is (?:built|based|centered) (?:around|on)|we are investing|focus(?:ed|ing)? on|strategic priorit(?:y|ies)|plans? to|aims? to|will (?:continue|expand|accelerate|invest|strengthen|pursue)|continue to invest)\b|집중(?:할|하겠|하고|한다)|중점|주력(?:할|하겠|한다)|우선순위|확대할 계획|강화할 계획|추진할 계획|중요하게 보|가장 신경|투자를? (?:확대|지속|강화)|역점/iu;
const statedPlan =
  /\b(?:will|intend|plan|aim|priorit(?:y|ies))\b|계획|예정|우선순위|하겠/iu;
const boilerplate =
  /forward[- ]looking statements|could differ materially|risk factors|undue reliance|safe harbor|investor relations contact|(?:host|join|participate in) (?:a |an |the )?(?:live |earnings |conference )*(?:webcast|webinar|call)|webcast and replay|면책|유의사항|실제 (?:결과|실적).{0,30}(?:달라질|다를 수)/iu;
const hypothetical =
  /\b(?:may|might|could) (?:fluctuate|vary|differ|change|affect)\b|변동될 수|달라질 수/iu;
const businessContext =
  /demand|orders?|volume|capacity|mix|pricing|costs?|customers?|production|products?|investment|margin|공급|수요|수주|생산|제품|판매|원가|고객|투자|마진/iu;
const numbers =
  /매출|영업이익|영업손실|revenue|net sales|operating (?:income|profit|loss)|earnings per share/iu;
const operatingOutcome =
  /\b(?:revenues?|sales|profit|loss|income|margins?|cash flow|selling prices?|unit costs?|shipments?|bookings?|orders?|occupancy|retention|renewals?|volumes?|yields?|subscribers?|(?:share )?repurchases?|buybacks?)\b|매출|이익|손실|마진|판매량|판매가|출하|원가|수주|가입자|갱신율|가동률|방문객|자사주\s*매입/iu;
const operatingChange =
  /\b(?:increased?|decreased?|grew|growth|declined?|fell|rose|up|down)\b|증가|감소|성장|하락|상승|개선|악화/iu;
const decline = /\b(?:decreased?|declined?|fell|down)\b|감소|하락|악화/iu;
const businessBreakdown =
  /\brevenue (?:in|from|for)\b|\b[\w-]+ (?:revenue|sales) (?:increased|decreased|grew|declined|fell|rose)\b|\b(?:orders|units sold|same.store sales|renewal rate|shipments)\b|사업부|부문|판매량|출하량|수주액|갱신율/iu;
const sentences = new Intl.Segmenter("ko", { granularity: "sentence" });

function reportedDriver(excerpt: string) {
  return Array.from(sentences.segment(excerpt), ({ segment }) => segment).some(
    (sentence) => driver.test(sentence) && operatingOutcome.test(sentence)
  );
}
export function supportsBriefingContext(
  text: string,
  excerpt: string,
  purpose?: InterviewEvidence["topic"]
) {
  return (
    ((purpose !== "driver" && !driver.test(text)) || reportedDriver(excerpt)) &&
    ((purpose !== "priority" && !priority.test(text)) || priority.test(excerpt))
  );
}

// Scan the selected release itself. A short results excerpt often ends before
// management discusses the business or the next quarter.
export function interviewBriefingPassages(
  content: string,
  excerpts: readonly string[]
) {
  const paragraphs = visibleInterviewText(content)
    .split(/\n\s*\n|\n(?=[ \t]*[-*][ \t]+)/u)
    .flatMap((block) =>
      block.length <= 1_400
        ? [block]
        : Array.from(sentences.segment(block), (part) => part.segment)
    )
    .map((block) => block.trim())
    .filter(
      (block) =>
        block.length >= 12 &&
        block.length <= 1_400 &&
        !boilerplate.test(block) &&
        !block.startsWith("|")
    );
  const selection: {
    topic: NonNullable<InterviewEvidence["topic"]>;
    excerpt: string;
  }[] = [];
  for (const [topic, signal] of [
    ["driver", driver],
    ["priority", priority],
  ] as const) {
    const candidates = [
      ...new Set(
        paragraphs.filter(
          (block) =>
            signal.test(block) &&
            (topic !== "driver" ||
              (!hypothetical.test(block) && reportedDriver(block)))
        )
      ),
    ];
    candidates.sort(
      (a, b) =>
        (topic === "priority"
          ? Number(statedPlan.test(b)) - Number(statedPlan.test(a))
          : 0) ||
        Number(businessContext.test(b)) - Number(businessContext.test(a))
    );
    for (const excerpt of candidates.slice(0, 2))
      selection.push({ topic, excerpt });
  }
  const visible = excerpts.map(visibleInterviewText);
  const resultLines = visible
    .flatMap((excerpt) => excerpt.split(/\n\s*\n/u))
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length >= 30 &&
        line.length <= 350 &&
        /\d/u.test(line) &&
        numbers.test(line)
    );
  const headlineResults = [
    ...new Set(resultLines.length ? resultLines : visible),
  ].slice(0, 3);
  // Focus excerpts may contain only consolidated totals. Include operational
  // changes from the release body, including a business moving the other way.
  const operatingResults = paragraphs
    .flatMap((block) => block.split(/\n/u))
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length <= 350 &&
        /\d/u.test(line) &&
        operatingOutcome.test(line) &&
        operatingChange.test(line) &&
        !headlineResults.includes(line) &&
        !hypothetical.test(line)
    )
    .toSorted(
      (left, right) =>
        Number(businessBreakdown.test(right)) -
        Number(businessBreakdown.test(left))
    );
  const resultPool = new Set([
    ...headlineResults,
    ...operatingResults.filter((line) => !decline.test(line)).slice(0, 3),
    ...operatingResults.filter((line) => decline.test(line)).slice(0, 2),
  ]);
  for (const excerpt of resultPool)
    selection.push({ topic: "result", excerpt });
  return selection;
}
