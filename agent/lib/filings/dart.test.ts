import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Dart from "./dart";

let listDartSupplyFilings: typeof Dart.listDartSupplyFilings;
let readDartSupplyFiling: typeof Dart.readDartSupplyFiling;
beforeEach(async () => {
  vi.resetModules();
  ({ listDartSupplyFilings, readDartSupplyFiling } = await import("./dart"));
});

const id = "20261130900352";
const base = "https://dart.fss.or.kr";
const link = base + "/api/link.jsp?rcpNo=" + id;
const filing = {
  receiptId: id,
  title: "(코)디바이스 - [기재정정]단일판매ㆍ공급계약체결(자율공시)",
  issuer: "디바이스",
  publishedAt: "2026-11-30T01:57:00.000Z",
  url: base + "/dsaf001/main.do?rcpNo=" + id,
};
const item = (title: string, officialLink: string) =>
  "<item><title>" +
  title +
  "</title><dc:creator>디바이스</dc:creator><link>" +
  officialLink +
  "</link><pubDate>Mon, 30 Nov 2026 10:57:00 +0900</pubDate></item>";
const feed = (items: string) =>
  '<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>DART : 최근공시</title>' +
  items +
  "</channel></rss>";
const response = (text: string) =>
  new Response(text, {
    headers: { "Content-Type": "text/html; charset=UTF-8" },
  });
const landing = (receiptId = id, issuer = "디바이스") =>
  "<html><head><title>" +
  issuer +
  "/단일판매ㆍ공급계약체결(자율공시)/2026.11.30</title></head><body>" +
  '<script>viewDoc("20261020900010", "11220000", "0", "0", "0", "HTML", "");' +
  'viewDoc("' +
  receiptId +
  '", "11681991", "0", "0", "0", "HTML", "");</script></body></html>';
const row = (...cells: string[]) =>
  "<tr>" +
  cells.map((cell) => "<td><span>" + cell + "</span></td>").join("") +
  "</tr>";
const contents = (party = "삼성전자 주식회사") =>
  "<html><body><table>" +
  row("3. 정정사유", "계약기간(종료일) 변경에 따른 정정") +
  row("정정항목", "정정전", "정정후") +
  row("계약기간(종료일)", "2026-11-30", "2026-12-18") +
  "</table><table>" +
  row("1. 판매ㆍ공급계약 내용", "반도체 세정장비") +
  row("확정 계약금액", "3,016,000,000") +
  row("3. 계약상대방", party) +
  row("- 주요사업", "반도체 제조업") +
  "</table></body></html>";

afterEach(() => vi.unstubAllGlobals());

it("decodes an MS949 viewer response used by KRX supply-contract filings", async () => {
  // The public viewer uses these CP949 bytes for “3. 계약상대방” and “삼성전자 주식회사”.
  const bytes = Buffer.concat([
    Buffer.from("<table><tr><td>"),
    Buffer.from("332e20b0e8bee0bbf3b4ebb9e6", "hex"),
    Buffer.from("</td><td>"),
    Buffer.from("bbefbcbac0fcc0da20c1d6bdc4c8b8bbe7", "hex"),
    Buffer.from("</td></tr></table>"),
  ]);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response(landing()))
    .mockResolvedValueOnce(
      new Response(bytes, {
        headers: { "Content-Type": "text/html; charset=MS949" },
      })
    );
  vi.stubGlobal("fetch", fetch);
  await expect(readDartSupplyFiling(filing)).resolves.toMatchObject({
    counterparties: ["삼성전자 주식회사"],
    passages: ["3. 계약상대방 삼성전자 주식회사"],
  });
});

it("reads the real RSS shape, deduplicates receipt numbers and filters titles and off-origin links", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(
      response(
        feed(
          item(filing.title, link) +
            item(filing.title, link) +
            item(filing.title, "https://issuer.example/?rcpNo=" + id) +
            item("(코)디바이스 - 주요사항보고서", link)
        )
      )
    );
  vi.stubGlobal("fetch", fetch);
  expect(await listDartSupplyFilings()).toEqual([filing]);
  expect(fetch.mock.calls[0]?.[0]).toBe(base + "/api/todayRSS.xml");
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
});

it("distinguishes an empty published feed from malformed input and an oversized response", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response(feed("")))
    .mockResolvedValueOnce(response("<html>service error</html>"))
    .mockResolvedValueOnce(
      response('<!DOCTYPE rss [<!ENTITY unsafe "anything">]>' + feed(""))
    )
    .mockResolvedValueOnce(
      new Response("large", { headers: { "Content-Length": "10485760" } })
    );
  vi.stubGlobal("fetch", fetch);
  await expect(listDartSupplyFilings()).resolves.toEqual([]);
  await expect(listDartSupplyFilings()).rejects.toThrow(/rss|Invalid input/iu);
  await expect(listDartSupplyFilings()).rejects.toThrow(
    "DART RSS declaration is invalid."
  );
  await expect(listDartSupplyFilings()).rejects.toThrow(
    "DART document unavailable or too large."
  );
});

it("opens the exact official main document, carries correction columns, and reads the explicitly named counterparty", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response(landing()))
    .mockResolvedValueOnce(response(contents()));
  vi.stubGlobal("fetch", fetch);
  const documentUrl =
    base +
    "/report/viewer.do?rcpNo=" +
    id +
    "&dcmNo=11681991&eleId=0&offset=0&length=0&dtd=HTML";
  const doc = await readDartSupplyFiling(filing);
  expect(fetch.mock.calls.map((args) => args[0])).toEqual([
    filing.url,
    documentUrl,
  ]);
  expect(doc).toMatchObject({
    documentUrl,
    counterparties: ["삼성전자 주식회사"],
  });
  expect(doc?.passages).toContain(
    "정정항목 정정전 정정후\n계약기간(종료일) 2026-11-30 2026-12-18"
  );
  expect(doc?.passages).toContain("확정 계약금액 3,016,000,000");
});

it("preserves withheld evidence and refuses a mismatched receipt, issuer or outbound URL", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response(landing()))
    .mockResolvedValueOnce(response(contents("유럽 다국적 제약사 E사")))
    .mockResolvedValueOnce(response(landing("20261130900354")))
    .mockResolvedValueOnce(response(landing(id, "다른회사")));
  vi.stubGlobal("fetch", fetch);
  const withheld = await readDartSupplyFiling(filing);
  expect(withheld?.counterparties).toEqual([]);
  expect(withheld?.passages).toContain("3. 계약상대방 유럽 다국적 제약사 E사");
  await expect(readDartSupplyFiling(filing)).resolves.toBeNull();
  await expect(readDartSupplyFiling(filing)).resolves.toBeNull();
  await expect(
    readDartSupplyFiling({ ...filing, url: "https://issuer.example/" })
  ).resolves.toBeNull();
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("recognizes cancellation notices and rejects pages without official contract rows", async () => {
  const cancellation = "(코)디바이스 - [기재정정]단일판매ㆍ공급계약해지";
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response(feed(item(cancellation, link))))
    .mockResolvedValueOnce(response(landing().replace("계약체결", "계약해지")))
    .mockResolvedValueOnce(
      response("<html><body>이 문서는 제공되지 않습니다.</body></html>")
    );
  vi.stubGlobal("fetch", fetch);
  const rows = await listDartSupplyFilings();
  expect(rows.map((record) => record.title)).toEqual([cancellation]);
  await expect(
    readDartSupplyFiling({ ...filing, title: cancellation })
  ).resolves.toBeNull();
});
