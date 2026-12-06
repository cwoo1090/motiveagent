import { beforeEach, expect, it, vi } from "vitest";
import type * as DartHttp from "@agent/lib/filings/opendart-http";
import { openDartBytes, OpenDartError } from "@agent/lib/filings/opendart-http";
import {
  resolveDartCompany,
  searchDartFilings,
} from "@agent/lib/filings/opendart-search";
import {
  readFilingComparison,
  readCashFlowBridge,
} from "./filing-observations";
import { readProductPrices } from "./filing-prices";
vi.mock("@agent/lib/filings/opendart-http", async (importOriginal) => {
  const actual = await importOriginal<typeof DartHttp>();
  return { ...actual, openDartBytes: vi.fn<typeof openDartBytes>() };
});
vi.mock("@agent/lib/filings/opendart-search", () => ({
  resolveDartCompany: vi.fn<typeof resolveDartCompany>(),
  searchDartFilings: vi.fn<typeof searchDartFilings>(),
}));
vi.mock("./filing-prices", () => ({
  readProductPrices: vi.fn<typeof readProductPrices>(),
}));
const receiptId = "20250814003156",
  corpCode = "00126380",
  issuer = "삼성전자";
const request = {
  kind: "cash_conversion",
  company: issuer,
  fiscalYear: 2025,
  period: "half",
  asOf: new Date("2025-08-15T01:00:00Z"),
} as const;
const periods = {
  thstrm_nm: "제 57 기 반기",
  frmtrm_nm: "제 56 기 반기",
  frmtrm_q_nm: "제 56 기 반기",
};
const base = {
  rcept_no: receiptId,
  corp_code: corpCode,
  bsns_year: "2025",
  reprt_code: "11012",
  currency: "KRW",
  ...periods,
};
const reported = {
  ...base,
  fs_div: "CFS",
  sj_div: "IS",
  account_nm: "영업이익",
  thstrm_dt: "2025.01.01 ~ 2025.06.30",
  frmtrm_dt: "2024.01.01 ~ 2024.06.30",
  thstrm_amount: "40",
  frmtrm_amount: "30",
  thstrm_add_amount: "200",
  frmtrm_add_amount: "100",
};
const income = { ...reported, account_id: "dart_OperatingIncomeLoss" };
const cf = {
  ...base,
  sj_div: "CF",
  account_id: "ifrs-full_CashFlowsFromUsedInOperatingActivities",
  account_nm: "영업활동현금흐름",
  thstrm_amount: "60",
  frmtrm_q_amount: "90",
};
const listed = {
  issuer,
  corpCode,
  filingDate: "2025-08-14",
  receiptId,
  title: "반기보고서 (2025.06)",
  url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=" + receiptId,
};
function serve(
  major: Record<string, string>[],
  full: Record<string, string>[]
) {
  vi.mocked(openDartBytes).mockImplementation((endpoint) =>
    Promise.resolve(
      new TextEncoder().encode(
        JSON.stringify({
          status: "000",
          list: endpoint === "fnlttSinglAcnt.json" ? major : full,
        })
      )
    )
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(resolveDartCompany).mockResolvedValue({
    status: "resolved",
    corpCode,
  });
  vi.mocked(searchDartFilings).mockResolvedValue({
    status: "ok",
    items: [listed],
    page: 1,
    totalCount: 1,
    totalPages: 1,
    nextPage: null,
  });
  serve([reported], [income, cf]);
});
it("uses interim cumulative IS and comparable CF in the same consolidated filing and periods", async () => {
  const observed = await readFilingComparison(request);
  expect(observed).toMatchObject({
    status: "observed",
    source: {
      issuer,
      receiptId,
      periodLabel: "2025-01-01 ~ 2025-06-30",
      previousPeriodLabel: "2024-01-01 ~ 2024-06-30",
    },
    comparison: {
      kind: "cash_conversion",
      basis: "consolidated_ytd",
      operatingIncome: { current: "200", previous: "100" },
      operatingCashFlow: { current: "60", previous: "90" },
    },
  });
  expect(openDartBytes).toHaveBeenLastCalledWith(
    "fnlttSinglAcntAll.json",
    expect.objectContaining({ corp_code: corpCode, fs_div: "CFS" }),
    expect.any(Number),
    undefined
  );
});
it.each([
  ["quarter-only figure", reported, { ...income, thstrm_add_amount: "" }],
  [
    "unaligned reporting duration",
    { ...reported, frmtrm_dt: "2024.03.01 ~ 2024.06.30" },
    income,
  ],
  ["unconsolidated", { ...reported, fs_div: "OFS" }, income],
  ["different currency", reported, { ...income, currency: "USD" }],
  ["amended receipt", reported, { ...income, rcept_no: "20250816000001" }],
  ["conflicting YTD", reported, { ...income, thstrm_add_amount: "201" }],
])("holds on %s", async (_name, major, full) => {
  serve([major], [full, cf]);
  expect((await readFilingComparison(request)).status).toBe("unavailable");
});
it("keeps zero and signed consolidated amounts as observed rather than assuming a meaningful profit ratio", async () => {
  const signed = {
    ...reported,
    thstrm_add_amount: "0",
    frmtrm_add_amount: "-20",
  };
  serve([signed], [{ ...income, ...signed }, cf]);
  expect(await readFilingComparison(request)).toMatchObject({
    status: "observed",
    comparison: { operatingIncome: { current: "0", previous: "-20" } },
  });
});
it("excludes a report filed on or after the cutoff and propagates operational failures for retry", async () => {
  expect(
    (
      await readFilingComparison({
        ...request,
        asOf: new Date("2025-08-14T08:00:00Z"),
      })
    ).status
  ).toBe("unavailable");
  expect(searchDartFilings).not.toHaveBeenCalled();
  vi.mocked(openDartBytes).mockRejectedValueOnce(new OpenDartError("020"));
  await expect(readFilingComparison(request)).rejects.toThrow("020");
});
it("a price plan reads the product evidence from the given original, with the targeted scope, without reading a cash-flow statement", async () => {
  vi.mocked(readProductPrices).mockResolvedValue({
    status: "unavailable",
    reason: "제품별 판매량 미확인",
    excerpts: ["기준연도: 평균 판매가격 +5%"],
    retrievedAt: "2025-08-16T01:00:00Z",
  });
  expect(
    await readFilingComparison({
      ...request,
      kind: "pricing_power",
      pricingScope: "MX-20",
    })
  ).toMatchObject({
    status: "unavailable",
    source: { receiptId },
    excerpts: ["기준연도: 평균 판매가격 +5%"],
  });
  expect(readProductPrices).toHaveBeenCalledWith(
    receiptId,
    2025,
    "half",
    undefined,
    "MX-20"
  );
  expect(openDartBytes).toHaveBeenCalledTimes(1);
});
it("takes one negative cash-flow adjustment, ignoring unrelated loan or balance-sheet balances", async () => {
  const observed = await readFilingComparison(request);
  if (observed.status !== "observed") throw new Error("Unexpected hold");
  const movement = {
    ...cf,
    account_nm: "매출채권의 감소(증가)",
    account_id: "dart_AdjustmentsTradeReceivables",
    thstrm_amount: "-40",
    frmtrm_q_amount: "-10",
  };
  serve(
    [reported],
    [
      cf,
      movement,
      { ...movement, sj_div: "BS", thstrm_amount: "-90000" },
      { ...movement, account_nm: "단기대여금의 감소", thstrm_amount: "-80000" },
    ]
  );
  expect(
    await readCashFlowBridge(observed, undefined, "receivables")
  ).toMatchObject({
    status: "observed",
    label: "매출채권의 감소(증가)",
    amount: { current: "-40", previous: "-10" },
  });
  expect(
    await readCashFlowBridge(observed, undefined, "inventory")
  ).toMatchObject({ status: "unavailable" });
});

it.each(["-10", "0", "20"])(
  "returns the named receivables line even if it does not explain deterioration (%s)",
  async (current) => {
    const observation = await readFilingComparison(request);
    if (observation.status !== "observed")
      throw new Error("Expected first comparison");
    const corrected = {
      ...cf,
      account_nm: "매출채권의 감소(증가)",
      account_id: "dart_AdjustmentsForTradeReceivables",
      thstrm_amount: current,
      frmtrm_q_amount: "-10",
    };
    serve([reported], [income, cf, corrected]);
    expect(
      await readCashFlowBridge(observation, undefined, "receivables")
    ).toMatchObject({
      status: "observed",
      amount: { current, previous: "-10" },
    });
  }
);

it("holds an ambiguous positive loss line and a later official publication date", async () => {
  const loss = { ...reported, account_nm: "영업손실" };
  serve([loss], [{ ...income, account_nm: "영업손실" }, cf]);
  expect((await readFilingComparison(request)).status).toBe("unavailable");
  serve([reported], [income, cf]);
  vi.mocked(searchDartFilings).mockResolvedValue({
    status: "ok",
    items: [{ ...listed, filingDate: "2025-08-15" }],
    page: 1,
    totalCount: 1,
    totalPages: 1,
    nextPage: null,
  });
  expect((await readFilingComparison(request)).status).toBe("unavailable");
});
