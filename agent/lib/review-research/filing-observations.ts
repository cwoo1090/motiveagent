import { z } from "zod";
import type { ReviewFilingSource } from "@shared/personal-memory/review-research";
import { OpenDartError, openDartBytes } from "@agent/lib/filings/opendart-http";
import {
  resolveDartCompany,
  searchDartFilings,
} from "@agent/lib/filings/opendart-search";
import { readProductPrices } from "./filing-prices";
import { readAnnualCashNote } from "./cash-note";

export type FilingPeriod = ReviewFilingSource["period"];
interface AmountPair {
  current: string;
  previous: string;
}
interface CashComparison {
  kind: "cash_conversion";
  basis: "consolidated_ytd" | "consolidated_annual";
  currency: string;
  operatingIncome: AmountPair;
  operatingCashFlow: AmountPair;
}
type PriceComparison = Extract<
  Awaited<ReturnType<typeof readProductPrices>>,
  { status: "observed" }
>["comparison"];
interface Observed {
  status: "observed";
  source: ReviewFilingSource;
  comparison: CashComparison | PriceComparison;
  excerpts: string[];
}
interface Missing {
  status: "unavailable";
  reason: string;
  source?: ReviewFilingSource;
  excerpts: string[];
}
export type FilingObservation = Observed | Missing;
interface Request {
  company: string;
  fiscalYear: number;
  period: FilingPeriod;
  kind: "cash_conversion" | "pricing_power";
  asOf: Date;
  pricingScope?: string | null;
  signal?: AbortSignal;
}
const reportCodes = {
  annual: "11011",
  half: "11012",
  q1: "11013",
  q3: "11014",
} as const;
const periodMonths = { annual: 12, half: 6, q1: 3, q3: 9 } as const;
const operatingProfit = /^영업(?:이익|손익|손실)(?:\(손실\)|\(이익\))?$/u;
const responseSchema = z.object({
  status: z.string(),
  list: z.array(z.record(z.string(), z.string())).max(8000).optional(),
});
type Row = Record<string, string>;

async function readRows(
  endpoint: "fnlttSinglAcnt.json" | "fnlttSinglAcntAll.json",
  corpCode: string,
  year: number,
  period: FilingPeriod,
  signal?: AbortSignal
) {
  // The full-statement API takes CFS in the request; the major-account API
  // returns entity and consolidated rows together and exposes the exact dates.
  signal?.throwIfAborted();
  const params = {
    corp_code: corpCode,
    bsns_year: String(year),
    reprt_code: reportCodes[period],
    ...(endpoint === "fnlttSinglAcntAll.json" && { fs_div: "CFS" }),
  };
  let response: z.infer<typeof responseSchema>;
  try {
    const raw = await openDartBytes(endpoint, params, 4 * 1024 * 1024, signal);
    response = responseSchema.parse(JSON.parse(new TextDecoder().decode(raw)));
  } catch (error) {
    if (error instanceof OpenDartError && error.status === "013") return [];
    throw error;
  }
  if (response.status === "013") return [];
  if (response.status !== "000" || !response.list?.length)
    throw new OpenDartError("invalid_financial_statements");
  if (
    response.list.some(
      (row) =>
        row.corp_code !== corpCode ||
        row.bsns_year !== String(year) ||
        row.reprt_code !== reportCodes[period]
    )
  )
    throw new OpenDartError("mismatched_financial_statements");
  return response.list.filter((row) =>
    endpoint === "fnlttSinglAcnt.json"
      ? row.fs_div === "CFS"
      : !row.fs_div || row.fs_div === "CFS"
  );
}

function dateRange(raw: string | undefined) {
  const match =
    /^(\d{4})[.-](\d{2})[.-](\d{2})\s*~\s*(\d{4})[.-](\d{2})[.-](\d{2})$/u.exec(
      (raw ?? "").trim()
    );
  if (!match) return null;
  const from = match.slice(1, 4).join("-"),
    to = match.slice(4).join("-");
  if (
    !z.iso.date().safeParse(from).success ||
    !z.iso.date().safeParse(to).success
  )
    return null;
  return { from, to, label: from + " ~ " + to };
}

function comparableDates(row: Row, period: FilingPeriod) {
  const current = dateRange(row.thstrm_dt),
    previous = dateRange(row.frmtrm_dt);
  if (!current || !previous) return null;
  for (const { from, to } of [current, previous]) {
    const start = new Date(from + "T00:00:00Z"),
      end = new Date(to + "T00:00:00Z");
    if (
      start.getUTCDate() !== 1 ||
      end.getTime() !==
        Date.UTC(
          start.getUTCFullYear(),
          start.getUTCMonth() + periodMonths[period],
          0
        )
    )
      return null;
  }
  if (
    current.from.slice(5) !== previous.from.slice(5) ||
    Number(current.from.slice(0, 4)) !== Number(previous.from.slice(0, 4)) + 1
  )
    return null;
  return { periodLabel: current.label, previousPeriodLabel: previous.label };
}

function amount(raw: string | undefined) {
  if (!raw || !/^-?(?:\d{1,24}|\d{1,3}(?:,\d{3}){1,7})$/u.test(raw.trim()))
    return null;
  return BigInt(raw.trim().replaceAll(",", "")).toString();
}

function amounts(row: Row, period: FilingPeriod): AmountPair | null {
  const interim = period !== "annual";
  const income = row.sj_div === "IS" || row.sj_div === "CIS";
  const current = amount(
    interim && income ? row.thstrm_add_amount : row.thstrm_amount
  );
  // In interim reports IS's thstrm_amount is the quarter alone. CF's
  // thstrm_amount is cumulative and frmtrm_q_amount the comparable prior YTD.
  const previous = amount(
    interim
      ? income
        ? row.frmtrm_add_amount
        : row.frmtrm_q_amount
      : row.frmtrm_amount
  );
  if (current === null || previous === null) return null;
  return { current, previous };
}

function missing(
  reason: string,
  source?: ReviewFilingSource,
  excerpts: string[] = []
): Missing {
  return { status: "unavailable", reason, ...(source && { source }), excerpts };
}

const termKey = (value: string | undefined) => value?.replace(/\s/gu, "");

function sourceExcerpt(
  source: ReviewFilingSource,
  label: string,
  value: AmountPair,
  currency: string
) {
  return `연결재무제표 · ${label} · ${currency} · ${source.periodLabel}: ${value.current} / ${source.previousPeriodLabel}: ${value.previous}`;
}

export async function readFilingComparison(
  input: Request
): Promise<FilingObservation> {
  const { company, fiscalYear, period, kind, asOf, signal } = input;
  const resolved = await resolveDartCompany(company);
  if (resolved.status !== "resolved")
    return missing(
      "공식 기업 목록에서 조사 대상 회사를 하나로 특정할 수 없습니다."
    );
  const { corpCode } = resolved;
  const major = await readRows(
    "fnlttSinglAcnt.json",
    corpCode,
    fiscalYear,
    period,
    signal
  );
  const profits = major.filter(
    (row) =>
      (row.sj_div === "IS" || row.sj_div === "CIS") &&
      operatingProfit.test(row.account_nm?.replaceAll(" ", "") ?? "")
  );
  const row = profits.length === 1 ? profits[0] : undefined;
  const dates = row && comparableDates(row, period);
  const receiptId = row?.rcept_no;
  const currency = row?.currency;
  if (
    !row ||
    !dates ||
    !currency ||
    !/^[A-Z]{3}$/u.test(currency) ||
    !receiptId ||
    !/^\d{14}$/u.test(receiptId)
  )
    return missing(
      "확정된 동기 비교 기간과 통화를 갖춘 연결 손익계산서를 특정하지 못했습니다."
    );
  const receiptDate = receiptId
    .slice(0, 8)
    .replace(/^(\d{4})(\d{2})(\d{2})$/u, "$1-$2-$3");
  const cutoff = new Date(asOf.getTime() + 9 * 60 * 60_000)
    .toISOString()
    .slice(0, 10);
  // DART's list supplies the filing date, not a publication time. Same-day
  // filings and later restatements cannot substantiate an intraday cutoff.
  if (!z.iso.date().safeParse(receiptDate).success || receiptDate >= cutoff)
    return missing("조사 기준 시각 전에 공개된 판본을 확인하지 못했습니다.");
  signal?.throwIfAborted();
  const list = await searchDartFilings({
    company: corpCode,
    startDate: receiptDate,
    endDate: receiptDate,
    type: "A",
    pageSize: 30,
  });
  const listed =
    list.status === "ok" &&
    list.items.find(
      (d) => d.receiptId === receiptId && d.corpCode === corpCode
    );
  if (
    !listed ||
    listed.filingDate !== receiptDate ||
    listed.filingDate >= cutoff
  )
    return missing("정기보고서 접수번호와 공식 제출일을 대조하지 못했습니다.");
  const source: ReviewFilingSource = {
    issuer: listed.issuer,
    corpCode,
    receiptId,
    url: listed.url,
    filingDate: listed.filingDate,
    retrievedAt: new Date().toISOString(),
    fiscalYear,
    period,
    ...dates,
  };
  if (kind === "pricing_power") {
    const result = await readProductPrices(
      receiptId,
      fiscalYear,
      period,
      signal,
      input.pricingScope
    );
    return {
      ...result,
      source: { ...source, retrievedAt: result.retrievedAt },
    };
  }

  const financials = await readRows(
    "fnlttSinglAcntAll.json",
    corpCode,
    fiscalYear,
    period,
    signal
  );
  const profitRows = financials.filter(
    (r) =>
      (r.sj_div === "IS" || r.sj_div === "CIS") &&
      r.account_id === "dart_OperatingIncomeLoss"
  );
  const cashRows = financials.filter(
    (r) =>
      r.sj_div === "CF" &&
      r.account_id === "ifrs-full_CashFlowsFromUsedInOperatingActivities"
  );
  const profit = profitRows.length === 1 ? profitRows[0] : undefined;
  const cash = cashRows.length === 1 ? cashRows[0] : undefined;
  if (
    !profit ||
    !cash ||
    profit.rcept_no !== receiptId ||
    cash.rcept_no !== receiptId ||
    profit.currency !== row.currency ||
    cash.currency !== row.currency
  )
    return missing(
      "같은 공시·통화 기준으로 영업이익과 영업활동현금흐름 행을 모두 식별하지 못했습니다.",
      source
    );
  const operatingIncome = amounts(profit, period),
    operatingCashFlow = amounts(cash, period),
    majorAmount = amounts(row, period);
  const previousTerm = (r: Row) =>
    period === "annual" ? r.frmtrm_nm : r.frmtrm_q_nm;
  if (
    !operatingIncome ||
    !operatingCashFlow ||
    !majorAmount ||
    operatingIncome.current !== majorAmount.current ||
    operatingIncome.previous !== majorAmount.previous ||
    !profit.thstrm_nm ||
    !previousTerm(profit) ||
    termKey(profit.thstrm_nm) !== termKey(cash.thstrm_nm) ||
    termKey(previousTerm(profit)) !== termKey(previousTerm(cash)) ||
    termKey(profit.thstrm_nm) !== termKey(row.thstrm_nm) ||
    termKey(previousTerm(profit)) !== termKey(row.frmtrm_nm)
  )
    return missing(
      "손익과 현금흐름의 현재 및 전년 동기 금액·기간 표시가 일치하지 않습니다.",
      source
    );
  if (
    [row.account_nm, profit.account_nm].some((name) =>
      name?.replace(/\s/gu, "").startsWith("영업손실")
    ) &&
    BigInt(operatingIncome.current) > 0n
  )
    return missing(
      "영업손실로 표시된 행에 양수 금액이 있어 부호를 확정할 수 없습니다.",
      source
    );
  return {
    status: "observed",
    source,
    comparison: {
      kind,
      basis: period === "annual" ? "consolidated_annual" : "consolidated_ytd",
      currency,
      operatingIncome,
      operatingCashFlow,
    },
    excerpts: [
      sourceExcerpt(
        source,
        (profit.account_nm ?? "영업이익") + " [dart_OperatingIncomeLoss]",
        operatingIncome,
        currency
      ),
      sourceExcerpt(
        source,
        (cash.account_nm ?? "영업활동현금흐름") +
          " [ifrs-full_CashFlowsFromUsedInOperatingActivities]",
        operatingCashFlow,
        currency
      ),
    ],
  };
}

const movementNames = {
  receivables: /^(?:매출채권(?:및기타채권)?|영업채권)의?감소\(증가\)$/u,
  inventory: /^재고자산의?감소\(증가\)$/u,
  payables: /^(?:매입채무(?:및기타채무)?|영업채무)의?증가\(감소\)$/u,
};
type Focus = keyof typeof movementNames;
export async function readCashFlowBridge(
  first: Observed,
  signal?: AbortSignal,
  focus?: Focus
) {
  const { source, comparison } = first;
  const held = (reason: string, excerpts: string[] = []) => ({
    status: "unavailable" as const,
    reason,
    source,
    excerpts,
  });
  if (comparison.kind !== "cash_conversion")
    return held("현금 전환 비교의 선행 관측이 없습니다.");
  const rows = await readRows(
    "fnlttSinglAcntAll.json",
    source.corpCode,
    source.fiscalYear,
    source.period,
    signal
  );
  const periodCash = rows.find(
    (row) =>
      row.rcept_no === source.receiptId &&
      row.currency === comparison.currency &&
      row.sj_div === "CF" &&
      row.account_id === "ifrs-full_CashFlowsFromUsedInOperatingActivities"
  );
  const pair = periodCash && amounts(periodCash, source.period);
  if (
    !periodCash ||
    pair?.current !== comparison.operatingCashFlow.current ||
    pair.previous !== comparison.operatingCashFlow.previous
  )
    return held(
      "최초 관측과 동일한 연결 현금흐름표 판본을 확인하지 못했습니다."
    );
  const names = focus ? [movementNames[focus]] : Object.values(movementNames);
  const candidates = rows.flatMap((row) => {
    const label = row.account_nm?.trim();
    if (
      !label ||
      row.sj_div !== "CF" ||
      row.rcept_no !== source.receiptId ||
      row.currency !== comparison.currency ||
      row.thstrm_nm !== periodCash.thstrm_nm ||
      row.frmtrm_nm !== periodCash.frmtrm_nm ||
      row.frmtrm_q_nm !== periodCash.frmtrm_q_nm ||
      !names.some((name) => name.test(label.replace(/\s/gu, "")))
    )
      return [];
    const value = amounts(row, source.period);
    if (!value) return [];
    const change = BigInt(value.current) - BigInt(value.previous);
    return [{ label, value, change }];
  });
  // A named hypothesis can be falsified by a flat or favorable movement.
  // Without a named line, report only an adverse change among the verified
  // trade debtor, inventory and trade creditor lines.
  const eligible = focus ? candidates : candidates.filter((c) => c.change < 0n);
  const [candidate] = eligible.toSorted((a, b) =>
    a.change === b.change
      ? a.label.localeCompare(b.label)
      : a.change < b.change
        ? -1
        : 1
  );
  if (focus && candidates.length > 1)
    return held(
      "같은 운전자본 항목에 여러 행이 있어 기준을 특정할 수 없습니다."
    );
  if (
    !candidate ||
    candidates.filter((c) => c.label === candidate.label).length !== 1
  ) {
    const note = await readAnnualCashNote(
      source,
      comparison.currency,
      focus,
      signal
    );
    return note
      ? { status: "observed" as const, source, ...note }
      : held(
          "검토한 연결 현금흐름표·주석에서 해당 운전자본 항목의 동기 현금 조정액을 확인하지 못했습니다."
        );
  }
  return {
    status: "observed" as const,
    source,
    label: candidate.label,
    amount: candidate.value,
    currency: comparison.currency,
    excerpts: [
      sourceExcerpt(
        source,
        candidate.label,
        candidate.value,
        comparison.currency
      ),
    ],
  };
}
