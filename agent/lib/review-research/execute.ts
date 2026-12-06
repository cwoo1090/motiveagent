import {
  readFilingComparison,
  readCashFlowBridge,
  type FilingPeriod,
} from "./filing-observations";
import { mayRetainWebChatText } from "@shared/personal-memory/retention";
import type {
  PersonalReviewContext,
  PersonalReviewDecision,
} from "@shared/personal-memory/review";
import {
  cashBridgeFocus,
  reviewResearchResultSchema,
  type ReviewResearchResult,
  type ReviewResearchStep,
} from "@shared/personal-memory/review-research";

// Only named fiscal periods may be resolved. A standalone Q2/Q3 flow is
// different from a half-year/nine-month cumulative cash-flow statement.
function filingPeriod(text: string | null) {
  if (!text) return null;
  // The model may quote the accounting basis together with the year. Remove
  // only an outer qualifier, never an arbitrary substring of a period.
  const leadingBasis =
    /^(?:연결(?:재무제표(?:기준)?|기준|실적)?|consolidated)/u;
  const trailingBasis =
    /(?:연결(?:재무제표(?:기준)?|기준|실적)?|consolidated)$/u;
  const label = text
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(/\s+/gu, "")
    .replace(leadingBasis, "")
    .replace(trailingBasis, "");
  const year = /(?:19|20)\d{2}/gu;
  const years = label.match(year);
  if (years?.length !== 1) return null;
  const marker = label
    .replace(year, "")
    .replace(/^년(?:도)?/u, "")
    .replace(leadingBasis, "");
  let period: FilingPeriod;
  if (
    /^(?:연간|사업연도|회계연도|annual|fullyear|fy|fyannual|fy연간|사업보고서)$/u.test(
      marker
    )
  )
    period = "annual";
  else if (/^(?:1분기(?:누적)?|q1(?:ytd)?|1q)$/u.test(marker)) period = "q1";
  else if (
    /^(?:반기|상반기(?:누적)?|반기보고서|2분기누적|h1|1h|q2ytd)$/u.test(marker)
  )
    period = "half";
  else if (/^(?:3분기누적|9개월(?:누적)?|q3ytd|9m(?:ytd)?)$/u.test(marker))
    period = "q3";
  else return null;
  return { fiscalYear: Number(years[0]), period };
}

// A shortened model locator can be completed from the original exchange only.
// Require an explicit issuer/year/period phrase. Independently mentioned
// quarters, other issuers' periods, separate accounts and conflicting years
// remain ambiguous; a year by itself never implies an annual report.
function groundedFilingPeriod(
  locator: string | null,
  issuer: string,
  basis: string[]
) {
  if (locator && !basis.some((text) => text.includes(locator))) return null;
  const exact = filingPeriod(locator);
  if (exact) return exact;
  const bareYear = locator?.trim().match(/^((?:19|20)\d{2})(?:년(?:도)?)?$/u);
  if (locator && !bareYear) return null;
  const anchored = new Map<
    string,
    { fiscalYear: number; period: FilingPeriod }
  >();
  const seenYears = new Set<string>();
  const namedTerm =
    /연간|회계연도|사업연도|사업보고서|(?:상)?반기(?:보고서|\s*누적)?|[1-4]\s*분기(?:\s*누적)?|9\s*개월(?:\s*누적)?|annual|full\s*year|q[1-4](?:\s*ytd)?|[1-4]q|h1|1h|9m(?:\s*ytd)?/iu;
  const mentions = new RegExp(
    String.raw`(?<![0-9])(?:FY\s*)?((?:19|20)\d{2})(?![0-9])(?:\s*년(?:도)?)?(?:\s*(?:연결(?:재무제표(?:\s*기준)?|\s*기준|실적)?|consolidated))?(?:\s*(?:${namedTerm.source}))?(?:\s*(?:연결(?:재무제표(?:\s*기준)?|\s*기준|실적)?|별도|개별|consolidated|separate|standalone))?`,
    "giu"
  );
  for (const text of basis) {
    if (namedTerm.test(text.replace(mentions, ""))) return null;
    for (const match of text.matchAll(mentions)) {
      const year = match[1];
      if (!year) return null;
      seenYears.add(year);
      if (bareYear && year !== bareYear[1]) continue;
      const candidateText = match[0].trim();
      if (!namedTerm.test(candidateText) && !/^fy/iu.test(candidateText))
        continue;
      const candidate = filingPeriod(candidateText);
      if (!candidate) return null;
      const before = text.slice(0, match.index).trimEnd();
      const ownerPhrase = before.endsWith(issuer)
        ? before
        : before.replace(/(?:의|에서|은|는|가|이)$/u, "").trimEnd();
      if (!ownerPhrase.endsWith(issuer)) return null;
      const prefix = ownerPhrase.slice(0, -issuer.length);
      if (/[\p{L}\p{N}_]$/u.test(prefix)) return null;
      if (/(?:[가-힣](?:와|과)|및|[,/&]|\b(?:and|vs\.?))\s*$/iu.test(prefix))
        return null;
      anchored.set(year + ":" + candidate.period, candidate);
    }
  }
  if (anchored.size !== 1 || (!bareYear && seenYears.size !== 1)) return null;
  return [...anchored.values()][0] ?? null;
}

// Equalize the decimal scales before division or comparison. Financial
// statements regularly exceed Number.MAX_SAFE_INTEGER in original won.
function scaled(
  values: [string, string, string, string]
): [bigint, bigint, bigint, bigint] {
  if (!values.every((v) => /^-?\d{1,40}(?:\.\d{1,16})?$/u.test(v)))
    throw new Error("Unexpected public filing number");
  const scale = Math.max(...values.map((v) => v.split(".")[1]?.length ?? 0));
  function scaleValue(value: string) {
    const [integer = "0", fraction = ""] = value.split(".");
    return BigInt(integer + fraction.padEnd(scale, "0"));
  }
  return [
    scaleValue(values[0]),
    scaleValue(values[1]),
    scaleValue(values[2]),
    scaleValue(values[3]),
  ];
}

function compare(a: bigint, b: bigint) {
  if (a > b) return 1;
  if (a < b) return -1;
  return 0;
}

function percent(cash: bigint, profit: bigint) {
  const abs = cash < 0n ? -cash : cash;
  const hundredths = (abs * 10_000n + profit / 2n) / profit;
  return `${cash < 0n ? "-" : ""}${String(hundredths / 100n)}.${String(hundredths % 100n).padStart(2, "0")}%`;
}

function amounts(
  label: string,
  unit: string,
  values: { current: string; previous: string }
) {
  return { label, unit, current: values.current, previous: values.previous };
}

function normalizeScope(value: string) {
  return value.normalize("NFKC").trim().toLowerCase();
}

function displayAmount(amount: string) {
  const [whole = "0", decimals] = amount.replace(/^-/, "").split(".");
  return (
    (amount.startsWith("-") ? "-" : "") +
    BigInt(whole).toLocaleString("ko-KR") +
    (decimals ? "." + decimals : "")
  );
}

export async function executeReviewResearch({
  decision,
  turn,
  asOf,
  abortSignal,
}: {
  decision: Extract<PersonalReviewDecision, { action: "investigate" }>;
  turn: PersonalReviewContext["turns"][number];
  asOf: Date;
  abortSignal?: AbortSignal;
}): Promise<ReviewResearchResult> {
  abortSignal?.throwIfAborted();
  const plan = decision.checkPlan;
  if (
    !plan ||
    turn.sessionId !== decision.origin.sessionId ||
    turn.turnId !== decision.origin.turnId ||
    !turn.question.includes(plan.userExcerpt) ||
    !turn.answers.some((a) => a.includes(plan.answerExcerpt)) ||
    !mayRetainWebChatText(plan.answerExcerpt)
  ) {
    throw new Error(
      "A staged check requires its retained, verified conversation"
    );
  }
  const baseline = { ...decision.origin, answerExcerpt: plan.answerExcerpt };
  const steps: ReviewResearchStep[] = [];
  function result(
    status: ReviewResearchResult["status"],
    summary: string,
    limitation: string
  ) {
    return reviewResearchResultSchema.parse({
      status,
      summary,
      limitation,
      baseline,
      steps,
    });
  }

  if (plan.kind === "other")
    return result(
      "held",
      "제안된 첫 비교에 맞는 읽기 도구가 없어 조사를 보류했다.",
      plan.unavailableWhen
    );
  const basis = [turn.question, ...turn.answers];
  const period = plan.issuer
    ? groundedFilingPeriod(plan.period, plan.issuer, basis)
    : null;
  if (
    !plan.issuer ||
    !basis.some((text) => text.includes(plan.issuer ?? "")) ||
    !period
  ) {
    return result(
      "held",
      "원 대화에서 공시 회사와 비교할 회계기간을 명확하게 특정할 수 없어 보류했다.",
      "연간 자료나 누적 분기 자료를 임의로 골라 다른 기간의 질문에 적용하면 결과가 달라질 수 있다."
    );
  }

  if (
    plan.pricingScope &&
    !basis.some((text) => text.includes(plan.pricingScope ?? ""))
  )
    return result(
      "held",
      "원 대화의 가격 비교 대상을 검증하지 못했다.",
      "다른 제품이나 전사 평균을 대신 대입하면 해석이 달라질 수 있다."
    );
  if (plan.kind === "cash_conversion" && !plan.cashMeasure)
    return result(
      "held",
      "비교 기준이 현금 금액의 증감인지 영업이익 대비 비율인지 특정되지 않아 보류했다.",
      "두 기준은 같은 수치에서도 서로 다른 결과를 낼 수 있다."
    );
  const input = {
    company: plan.issuer,
    kind: plan.kind,
    cashMeasure: plan.cashMeasure ?? null,
    pricingScope: plan.pricingScope ?? null,
    ...period,
    asOf: asOf.toISOString(),
  };
  const first = await readFilingComparison({
    ...input,
    asOf,
    signal: abortSignal,
  });
  abortSignal?.throwIfAborted();
  const firstStep: ReviewResearchStep = {
    tool: "filing_comparison",
    input,
    source: first.source ?? null,
    excerpts: first.excerpts,
    values: [],
    observation: "",
    calculation: null,
  };
  steps.push(firstStep);
  if (first.status === "unavailable") {
    firstStep.observation = first.reason;
    return result(
      "held",
      "첫 비교를 재현할 공시 근거가 부족해 기존 답의 해석을 보류했다.",
      first.reason
    );
  }
  const { comparison, source } = first;
  if (
    comparison.kind !== plan.kind ||
    source.fiscalYear !== period.fiscalYear ||
    source.period !== period.period
  )
    throw new Error("Public evidence does not match the requested comparison");
  const label = `${source.issuer}의 ${source.previousPeriodLabel} 대비 ${source.periodLabel}`;
  if (comparison.kind === "pricing_power") {
    const { price, quantity, priceUnit, quantityUnit, scope } = comparison;
    if (
      !plan.pricingScope ||
      normalizeScope(scope) !== normalizeScope(plan.pricingScope)
    ) {
      firstStep.observation =
        "확인 가능한 제품의 단가·판매량 범위가 원 대화에서 확인하려던 범위와 다르다.";
      return result(
        "held",
        firstStep.observation,
        "개별 모델의 수치로 다른 제품이나 회사 전체의 가격 결정력을 판단할 수 없다."
      );
    }
    firstStep.values = [
      amounts("판매단가", priceUnit, price),
      amounts("판매량", quantityUnit, quantity),
    ];
    const [p, priorP, q, priorQ] = scaled([
      price.current,
      price.previous,
      quantity.current,
      quantity.previous,
    ]);
    if (p <= 0n || priorP <= 0n || q < 0n || priorQ <= 0n) {
      firstStep.observation =
        "동일 제품 범위에서 유효한 단가와 판매량을 확보하지 못했다.";
      return result(
        "held",
        firstStep.observation,
        "단가·판매량 기준값을 모두 확인해야 비교할 수 있다."
      );
    }
    const supported = p > priorP && q >= priorQ;
    firstStep.calculation =
      "같은 범위의 당기 단가와 전기 단가, 당기 판매량과 전기 판매량을 각각 대조했다.";
    firstStep.observation = `${label} ${scope} 판매단가는 ${price.previous}→${price.current} ${priceUnit}, 판매량은 ${quantity.previous}→${quantity.current} ${quantityUnit}이다.`;
    const finding = supported
      ? "보고된 범위에서 단가를 올리면서 판매량을 유지했다는 해석에 근거가 생겼다."
      : "이번 비교에서는 단가 상승과 판매량 유지가 함께 관측되지 않았다.";
    const limitation =
      "이 수치만으로 개별 고객 유지율이나 마진 변화의 원인을 식별할 수 없다.";
    const firstSettles =
      plan.stopRule === "price_up_volume_stable_or_higher" && supported;
    if (
      firstSettles ||
      (plan.stopRule === "comparison_observed" && !plan.followUp)
    )
      return result(
        "completed",
        firstStep.observation + " " + finding,
        limitation
      );
    const triggered =
      plan.followUp?.kind === "pricing_if_price_rises_and_volume_falls" &&
      p > priorP &&
      q < priorQ;
    const followUpLimit = triggered
      ? " 단가 상승과 수량 감소가 함께 관측됐지만, 제안된 후속 원인 조사는 이 도구의 확인 범위를 벗어난다."
      : " 원래 계획의 종료 조건을 충족했다고 확정할 수 없어 추가 해석을 보류했다.";
    return result(
      "held",
      firstStep.observation + " " + finding,
      limitation + followUpLimit
    );
  }

  const {
    currency,
    operatingIncome: profit,
    operatingCashFlow: cash,
  } = comparison;
  firstStep.values = [
    amounts("연결 영업이익", currency, profit),
    amounts("연결 영업활동현금흐름", currency, cash),
  ];
  const [income, priorIncome, flow, priorFlow] = scaled([
    profit.current,
    profit.previous,
    cash.current,
    cash.previous,
  ]);
  const levels = `${label} 연결 영업이익은 ${displayAmount(profit.previous)}→${displayAmount(profit.current)} ${currency}, 영업현금흐름은 ${displayAmount(cash.previous)}→${displayAmount(cash.current)} ${currency}이다.`;
  const followUp = plan.followUp;
  let additionalReadNeeded: boolean;
  let firstSettles: boolean;
  let supportedTrigger:
    | "cash_bridge_if_profit_rises_while_cash_falls"
    | "cash_bridge_if_conversion_falls";
  let limit: string;
  if (plan.cashMeasure === "growth_direction") {
    const incomeDirection = compare(income, priorIncome);
    const cashDirection = compare(flow, priorFlow);
    firstStep.calculation =
      "연결 영업이익과 영업활동현금흐름의 당기 금액을 각각 전년 동기 금액과 비교한다.";
    firstSettles =
      plan.stopRule === "cash_and_profit_grew" &&
      incomeDirection > 0 &&
      cashDirection > 0;
    additionalReadNeeded = incomeDirection > 0 && cashDirection < 0;
    let interpretation =
      "영업이익 금액의 증가를 전제로 한 해석은 이 두 기간에 적용되지 않는다.";
    if (incomeDirection > 0) {
      if (cashDirection > 0)
        interpretation =
          "영업이익이 늘어난 같은 기간에 영업현금흐름 금액도 늘었다.";
      else if (cashDirection === 0)
        interpretation =
          "영업이익은 늘었지만 같은 기간 영업현금흐름 금액에는 변화가 없다.";
      else
        interpretation =
          "영업이익이 늘었는데 영업현금흐름은 줄어 이번 이익 개선이 현금 금액의 증가까지 동반했다는 해석은 약해진다.";
    }
    if (flow < 0n) interpretation += " 당기 영업활동은 순현금유출이다.";
    firstStep.observation = levels + " " + interpretation;
    supportedTrigger = "cash_bridge_if_profit_rises_while_cash_falls";
    limit =
      "같은 기간의 금액 방향을 확인했다. 현금 유입의 세부 원인이나 지속성까지 보여 주지는 않는다.";
  } else {
    if (income <= 0n || priorIncome <= 0n) {
      firstStep.observation = levels;
      return result(
        "held",
        levels,
        "영업이익이 0 이하인 기간이 있어 영업현금흐름/영업이익 비율의 개선·악화로 해석하기 어렵다."
      );
    }
    firstStep.calculation =
      "전환율(%) = 같은 기간 영업활동현금흐름 ÷ 영업이익 × 100. 후속 조건은 반올림 전 비율을 비교한다.";
    additionalReadNeeded = flow * priorIncome < priorFlow * income;
    firstSettles =
      plan.stopRule === "cash_conversion_stable_or_higher" &&
      !additionalReadNeeded;
    firstStep.observation =
      levels +
      ` 영업현금흐름/영업이익 비율은 ${percent(priorFlow, priorIncome)}→${percent(flow, income)}이다.`;
    if (additionalReadNeeded && flow > priorFlow)
      firstStep.observation +=
        " 비율은 낮아졌지만 영업현금흐름 금액 자체는 증가했다.";
    else if (!additionalReadNeeded && flow < priorFlow)
      firstStep.observation +=
        " 비율이 유지되거나 높아졌어도 영업현금흐름 금액 자체는 감소했다.";
    supportedTrigger = "cash_bridge_if_conversion_falls";
    limit =
      "비율은 두 금액의 상대적 변화를 보여 준다. 이익의 지속성이나 현금 변화의 원인은 별도 근거가 필요하다.";
  }
  if (firstSettles || (plan.stopRule === "comparison_observed" && !followUp))
    return result("completed", firstStep.observation, limit);
  if (!followUp || followUp.kind !== supportedTrigger)
    return result(
      "held",
      firstStep.observation,
      limit + " 제안된 후속 조건은 현재 도구의 비교 규칙으로 확인할 수 없다."
    );
  if (!additionalReadNeeded)
    return result(
      "held",
      firstStep.observation,
      limit + " 종료 조건과 후속 조사 조건 중 어느 것도 확인되지 않았다."
    );

  const requested = cashBridgeFocus(followUp.check);
  const focus = requested.length === 1 ? requested[0] : undefined;
  const bridge = await readCashFlowBridge(first, abortSignal, focus);
  abortSignal?.throwIfAborted();
  if (bridge.source.receiptId !== source.receiptId)
    throw new Error("Cash-flow bridge changed its filing");
  const next: ReviewResearchStep = {
    tool: "cash_flow_bridge",
    input: {
      ...input,
      receiptId: source.receiptId,
      focus,
    },
    source: bridge.source,
    excerpts: bridge.excerpts,
    values: [],
    calculation: null,
    observation: "",
  };
  steps.push(next);
  if (bridge.status === "unavailable") {
    next.observation = bridge.reason;
    return result(
      "held",
      firstStep.observation,
      "첫 비교의 후속 조건이 충족되어 현금흐름 조정 내역을 확인했다. " +
        bridge.reason
    );
  }
  if (bridge.currency !== currency)
    throw new Error("Cash-flow bridge changed its currency");
  if (
    requested.length &&
    !requested.some((p) => cashBridgeFocus(bridge.label).includes(p))
  ) {
    next.observation =
      "확인 가능한 조정 항목과 후속 질문에서 지정한 항목이 달라 보류했다.";
    return result("held", firstStep.observation, next.observation);
  }
  next.values = [amounts(bridge.label, currency, bridge.amount)];
  next.observation = `공시의 현금흐름 조정 항목 ‘${bridge.label}’은 ${displayAmount(bridge.amount.previous)}→${displayAmount(bridge.amount.current)} ${currency}이다.`;
  // OpenDART monetary line amounts are signed integers in the source currency.
  const difference =
    BigInt(bridge.amount.current) - BigInt(bridge.amount.previous);
  next.calculation =
    "현금흐름 기여액의 전년 동기 대비 변화 = 당기 부호 있는 조정액 − 전기 부호 있는 조정액.";
  if (difference < 0n)
    next.observation += ` 전년 동기보다 영업현금흐름 기여액을 ${(-difference).toLocaleString("ko-KR")} ${currency} 낮춘 항목이다.`;
  else if (difference > 0n)
    next.observation += ` 전년 동기보다 영업현금흐름 기여액을 ${difference.toLocaleString("ko-KR")} ${currency} 높여, 이 항목이 현금흐름을 낮춘 항목이라는 설명을 지지하지 않는다.`;
  else
    next.observation +=
      " 전년 동기와 현금흐름 기여액이 같아, 이 항목이 현금흐름을 낮춘 항목이라는 설명을 지지하지 않는다.";
  return result(
    "completed",
    firstStep.observation + " " + next.observation,
    "공시한 개별 조정액 한 건을 확인했다. 이 항목만으로 당기와 전기의 이익·현금흐름 차이 전체를 설명할 수 없다."
  );
}
