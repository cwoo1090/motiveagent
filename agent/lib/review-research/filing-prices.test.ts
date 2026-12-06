import { expect, it, vi } from "vitest";
import { readOpenDartDocument } from "@agent/lib/filings/opendart-document";
import { OpenDartError } from "@agent/lib/filings/opendart-http";
import { readProductPrices } from "./filing-prices";

vi.mock("@agent/lib/filings/opendart-document", () => ({
  readOpenDartDocument: vi.fn<typeof readOpenDartDocument>(),
}));

const receiptId = "20250311999999";
const retrievedAt = "2026-12-01T11:00:00Z";
const headings =
  "모델명 | 2023년 판매량(개) | 2024년 평균 판매단가(원/개) | 2024년 판매량(개) | 2023년 판매단가(원/개)";
const row = "제품A-4 | 12,000 | 105 | 12,100 | 100";

function filing(...passages: string[]) {
  const url = "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=" + receiptId;
  vi.mocked(readOpenDartDocument).mockResolvedValue({
    receiptId,
    url,
    documentUrl: url,
    retrievedAt,
    source: "opendart",
    matchedFocus: true,
    passages,
    truncated: false,
  });
}

it("holds without an invented excerpt on missing originals and propagates transient failures", async () => {
  vi.mocked(readOpenDartDocument).mockRejectedValueOnce(
    new OpenDartError("014")
  );
  expect(await readProductPrices(receiptId, 2024, "annual")).toMatchObject({
    status: "unavailable",
    excerpts: [],
  });
  vi.mocked(readOpenDartDocument).mockRejectedValueOnce(
    new OpenDartError("network_error")
  );
  await expect(readProductPrices(receiptId, 2024, "annual")).rejects.toThrow(
    "network_error"
  );
});

it("uses prices and sold units identified by reported model, period and units regardless of column order", async () => {
  const table = headings + "\n" + row;
  filing("주요 제품\n" + table);
  expect(
    await readProductPrices(receiptId, 2024, "annual", undefined, "제품A-4")
  ).toEqual({
    status: "observed",
    retrievedAt,
    excerpts: [table],
    comparison: {
      kind: "pricing_power",
      scope: "제품A-4",
      price: { current: "105", previous: "100" },
      quantity: { current: "12100", previous: "12000" },
      priceUnit: "원/개",
      quantityUnit: "개",
    },
  });
});

it("holds on absent sales volumes without borrowing production quantities or deriving volume from sales revenue", async () => {
  const priced = "주요 제품 가격변동추이\nTV | 2024년 평균 판매단가 105원";
  filing(priced, "TV 생산능력 12,000대", "매출액 1,200,000원");
  expect(await readProductPrices(receiptId, 2024, "annual")).toMatchObject({
    status: "unavailable",
    retrievedAt,
    excerpts: [priced],
  });
});

it("holds on ambiguous models, projected values, mismatched reference periods or unit scales, and gaps", async () => {
  const unsafe = [
    headings + "\n" + row + "\n" + headings + "\n" + row.replace("105", "106"),
    "다음 연도 예상\n" + headings + "\n" + row,
    headings.replace("2024년 판매량", "2024년 3분기 판매량") + "\n" + row,
    headings.replace("2024년 판매량(개)", "2024년 판매량(대)") + "\n" + row,
    headings + "\n[…]\n" + row,
  ];
  for (const example of unsafe) {
    filing(example);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each comparison uses its own original filing.
    const result = await readProductPrices(
      receiptId,
      2024,
      "annual",
      undefined,
      "제품A-4"
    );
    expect(result.status).toBe("unavailable");
  }
});

it("reads only the explicitly targeted model, including when several models have matching columns", async () => {
  filing(
    headings + "\n" + row,
    headings + "\n" + row.replace("제품A-4", "제품B-8")
  );
  expect((await readProductPrices(receiptId, 2024, "annual")).status).toBe(
    "unavailable"
  );
  expect(
    await readProductPrices(receiptId, 2024, "annual", undefined, "다른모델")
  ).toMatchObject({
    status: "unavailable",
    excerpts: [headings + "\n" + row],
  });
  expect(
    await readProductPrices(receiptId, 2024, "annual", undefined, "제품B-8")
  ).toMatchObject({
    status: "observed",
    comparison: { scope: "제품B-8" },
  });
});
