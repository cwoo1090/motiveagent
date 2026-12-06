import { Uint8ArrayWriter, TextReader, ZipWriter } from "@zip.js/zip.js";
import { beforeEach, expect, it, vi } from "vitest";
import type * as Transport from "./opendart-http";

const request = vi.hoisted(() => vi.fn<typeof Transport.openDartBytes>());
vi.mock("./opendart-http", async (importOriginal) => {
  const original = await importOriginal<typeof Transport>();
  return { ...original, openDartBytes: request };
});
const dates = { startDate: "2026-11-01", endDate: "2026-11-30" };
const corpCode = "00164779";
const item = {
  corp_code: corpCode,
  corp_name: "SK하이닉스",
  stock_code: "000660",
  report_nm: "[기재정정] 단일판매·공급계약체결",
  rcept_no: "20261127001234",
  rcept_dt: "20261127",
  rm: "정",
};
const page = (updates = {}) =>
  Buffer.from(
    JSON.stringify({
      status: "000",
      page_no: 1,
      total_count: 11,
      total_page: 2,
      list: [item],
      ...updates,
    })
  );
async function directory() {
  const rows = (
    [
      [corpCode, "SK하이닉스", "000660"],
      ["00990001", "가상중공업", "499991"],
      ["00990002", "가상중공업", " "],
      ["00990003", "비상장&amp;기업", " "],
      ["00990004", "가상반도체", "0068Y0"],
    ] as const
  ).map(
    ([id, name, ticker]) =>
      `<list><corp_code>${id}</corp_code><corp_name>${name}</corp_name><stock_code>${ticker}</stock_code></list>`
  );
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
  });
  await writer.add(
    "CORPCODE.xml",
    new TextReader(
      `<?xml version="1.0" encoding="UTF-8"?><result>${rows.join("")}</result>`
    )
  );
  return writer.close();
}

beforeEach(() => {
  vi.resetModules();
  request.mockReset();
});

it("resolves issuer names, Korean market aliases and tickers through one cached official directory", async () => {
  const bytes = await directory();
  request.mockImplementation(async (endpoint) =>
    endpoint === "corpCode.xml" ? bytes : page()
  );
  const { cachedFilingDate, searchDartFilings } =
    await import("./opendart-search");
  expect(cachedFilingDate(item.rcept_no)).toBeUndefined();
  const results = await Promise.all(
    ["SK하이닉스", "000660", "하닉"].map((company) =>
      searchDartFilings({ ...dates, company, type: "I" })
    )
  );
  expect(results[0]).toEqual(results[1]);
  expect(results[0]).toEqual(results[2]);
  expect(cachedFilingDate(item.rcept_no)).toBe("2026-11-27");
  expect(cachedFilingDate("20261130000001")).toBeUndefined();
  expect(results[0]).toMatchObject({
    status: "ok",
    totalCount: 11,
    page: 1,
    totalPages: 2,
    nextPage: 2,
    items: [
      {
        corpCode,
        issuer: "SK하이닉스",
        receiptId: item.rcept_no,
        filingDate: "2026-11-27",
        title: item.report_nm,
        url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${item.rcept_no}`,
        flags: "정",
      },
    ],
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledWith(
    "list.json",
    expect.objectContaining({
      corp_code: corpCode,
      bgn_de: "20261101",
      end_de: "20261130",
      page_count: "10",
      page_no: "1",
      last_reprt_at: "N",
      pblntf_ty: "I",
    }),
    expect.any(Number)
  );
});

it("asks for an issuer ID on duplicate names and includes unlisted corporations by exact name", async () => {
  const bytes = await directory();
  request.mockImplementation(async (endpoint) =>
    endpoint === "corpCode.xml" ? bytes : Buffer.from('{"status":"013"}')
  );
  const { searchDartFilings } = await import("./opendart-search");
  const ambiguous = await searchDartFilings({
    ...dates,
    company: "가상중공업",
  });
  expect(ambiguous).toMatchObject({
    status: "ambiguous_company",
    candidates: [{ corpCode: "00990001" }, { corpCode: "00990002" }],
  });
  expect(
    await searchDartFilings({ ...dates, company: "찾을수없는회사" })
  ).toEqual({ status: "company_not_found", candidates: [] });
  expect(request).toHaveBeenCalledTimes(1);
  expect(
    await searchDartFilings({ ...dates, company: "비상장&기업" })
  ).toMatchObject({ status: "ok", totalCount: 0, items: [] });
  expect(request).toHaveBeenLastCalledWith(
    "list.json",
    expect.objectContaining({ corp_code: "00990003" }),
    expect.any(Number)
  );
  await searchDartFilings({ ...dates, company: "0068y0" });
  expect(request).toHaveBeenLastCalledWith(
    "list.json",
    expect.objectContaining({ corp_code: "00990004" }),
    expect.any(Number)
  );
});

it("keeps paging explicit, validates returned issuer and receipt date, and does not cache failed pages", async () => {
  const { searchDartFilings } = await import("./opendart-search");
  const q = { ...dates, company: corpCode, page: 2 };
  request.mockResolvedValueOnce(
    page({ page_no: 2, list: [{ ...item, corp_code: "99999999" }] })
  );
  await expect(searchDartFilings(q)).rejects.toThrow("invalid_filing_row");
  request.mockResolvedValueOnce(
    page({ page_no: 2, list: [{ ...item, rcept_dt: "20260630" }] })
  );
  await expect(searchDartFilings(q)).rejects.toThrow("invalid_filing_row");
  request.mockResolvedValueOnce(page({ page_no: 2 }));
  expect(await searchDartFilings(q)).toMatchObject({ page: 2, nextPage: null });
  expect(request).toHaveBeenCalledTimes(3);
});

it("rejects an invalid range before any network call and respects the market-wide three-month restriction", async () => {
  const { searchDartFilings } = await import("./opendart-search");
  await expect(
    searchDartFilings({ startDate: "2026-02-30", endDate: "2026-03-08" })
  ).rejects.toThrow(/date/iu);
  await expect(
    searchDartFilings({ startDate: "2026-02-28", endDate: "2026-02-27" })
  ).rejects.toThrow("invalid_date_order");
  await expect(
    searchDartFilings({ startDate: "2026-01-01", endDate: "2026-10-01" })
  ).rejects.toThrow("market_search_max_3_months");
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValue(page());
  expect(await searchDartFilings({ ...dates })).toMatchObject({ status: "ok" });
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("corp_code");
});

it("does not expose provider messages, and retries a failed directory download", async () => {
  const bytes = await directory();
  request
    .mockRejectedValueOnce(new Error("connection unavailable"))
    .mockResolvedValueOnce(bytes)
    .mockResolvedValueOnce(
      Buffer.from('{"message":"PRIVATE CANARY","status":"020"}')
    );
  const { searchDartFilings } = await import("./opendart-search");
  const q = { ...dates, company: "000660" };
  await expect(searchDartFilings(q)).rejects.toThrow("connection unavailable");
  await expect(searchDartFilings(q)).rejects.toThrow(
    /^OpenDART request failed \(020\)\.$/u
  );
});
