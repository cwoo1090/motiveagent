import { expect, it, vi } from "vitest";
import type { ReviewFilingSource } from "@shared/personal-memory/review-research";
import type * as Transport from "@agent/lib/filings/opendart-http";
import { openDartBytes, OpenDartError } from "@agent/lib/filings/opendart-http";
import { readOpenDartXml } from "@agent/lib/filings/opendart-zip";
import { readAnnualCashNote } from "./cash-note";

vi.mock("@agent/lib/filings/opendart-http", async (importOriginal) => ({
  ...(await importOriginal<typeof Transport>()),
  openDartBytes: vi.fn<typeof openDartBytes>(),
}));
vi.mock("@agent/lib/filings/opendart-zip", () => ({
  readOpenDartXml: vi.fn<typeof readOpenDartXml>(),
}));
const source: ReviewFilingSource = {
  issuer: "검증회사",
  corpCode: "00009999",
  receiptId: "20220308111111",
  url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20220308111111",
  fiscalYear: 2021,
  period: "annual",
  periodLabel: "2021-01-01 ~ 2021-12-31",
  previousPeriodLabel: "2020-01-01 ~ 2020-12-31",
  filingDate: "2022-03-08",
  retrievedAt: "2026-12-01T01:01:01Z",
};
const note = `<h2>3. 연결재무제표 주석</h2><p>(2) 영업활동으로 인한 자산부채의 변동</p>
<table><caption>(단위 : 백만원)</caption><tr><th>구 분</th><th>당기</th><th>전기</th></tr>
<tr><td>매출채권의 감소(증가)</td><td>(900)</td><td>(70)</td></tr>
<tr><td>재고자산의 감소(증가)</td><td>100</td><td>50</td></tr>
<tr><td>계</td><td>(800)</td><td>(20)</td></tr></table>`;
const statement = `<h2>2. 연결재무제표</h2><table>
<caption>연결 현금흐름표 제 53 기 2021.01.01 부터 2021.12.31 까지 제 52 기 2020.01.01 부터 2020.12.31 까지 (단위 : 백만원)</caption>
<tr><th></th><th>제 53 기</th><th>제 52 기</th></tr><tr><td>영업활동으로 인한 자산부채의 변동</td><td>(800)</td><td>(20)</td></tr></table>`;
function filing(text: string) {
  vi.mocked(openDartBytes).mockResolvedValue(new Uint8Array());
  vi.mocked(readOpenDartXml).mockResolvedValue("<html>" + text + "</html>");
}

it("holds on missing or over-budget originals and retries transport failures", async () => {
  vi.mocked(openDartBytes).mockRejectedValueOnce(new OpenDartError("013"));
  expect(await readAnnualCashNote(source, "KRW")).toBeNull();
  vi.mocked(openDartBytes).mockRejectedValueOnce(
    new OpenDartError("network_error")
  );
  await expect(readAnnualCashNote(source, "KRW")).rejects.toThrow(
    "network_error"
  );
});
it("reconciles the scoped table to the dated consolidated cash statement and returns one signed movement in base currency", async () => {
  filing(
    statement +
      note +
      note
        .replace("3. 연결재무제표 주석", "5. 재무제표 주석")
        .replace("(900)", "(999)")
  );
  expect(await readAnnualCashNote(source, "KRW")).toMatchObject({
    label: "매출채권의 감소(증가)",
    amount: { current: "-900000000", previous: "-70000000" },
    currency: "KRW",
  });
  expect(await readAnnualCashNote(source, "KRW", "inventory")).toMatchObject({
    label: "재고자산의 감소(증가)",
    amount: { current: "100000000", previous: "50000000" },
  });
});
it("rejects a mismatched total, period order, currency, ambiguous row or separate-company table", async () => {
  const sources = [
    statement + note.replace("(20)", "(21)"),
    statement +
      note.replace("<th>당기</th><th>전기</th>", "<th>전기</th><th>당기</th>"),
    statement + note.replace("(단위 : 백만원)", "(단위 : USD)"),
    statement + note.replace("재고자산의 감소(증가)", "매출채권의 감소(증가)"),
    statement + note.replace("3. 연결재무제표 주석", "5. 재무제표 주석"),
    statement.replace("2020.01.01", "2019.01.01") + note,
  ];
  for (const xml of sources) {
    filing(xml);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each case supplies a different official statement.
    expect(await readAnnualCashNote(source, "KRW")).toBeNull();
  }
});
