import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { afterEach, expect, it, vi } from "vitest";
import type * as Transport from "./opendart-http";
import { OpenDartError } from "./opendart-http";
import { readOpenDartXml } from "./opendart-zip";
import { readOpenDartDocument } from "./opendart-document";
import { dartDocumentBlocks, selectDartPassages } from "./opendart-passages";
import { dartLandingUrl, readDartSupplyFiling } from "./dart";

const api = vi.hoisted(() => vi.fn<typeof Transport.openDartBytes>());
vi.mock("./opendart-http", async (importOriginal) => ({
  ...(await importOriginal<typeof Transport>()),
  openDartBytes: api,
}));
afterEach(() => {
  vi.unstubAllGlobals();
  api.mockReset();
});

async function zip(files: Record<string, string>) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
  });
  for (const [name, text] of Object.entries(files)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- The archive has a defined member order.
    await writer.add(name, new TextReader(text));
  }
  return writer.close();
}

const id = (n: number) => `2099113000${String(n).padStart(4, "0")}`;
function filing(receiptId: string) {
  return {
    receiptId,
    issuer: "모의장비",
    title: "단일판매ㆍ공급계약체결",
    publishedAt: "2099-11-30T02:00:00Z",
    url: dartLandingUrl(receiptId),
  };
}
function landing(receiptId: string) {
  return new Response(`<html><head><title>모의장비/단일판매ㆍ공급계약체결/2099.11.30</title></head>
    <script>viewDoc("${receiptId}","12345","0","0","0","HTML","");</script></html>`);
}
const html =
  '<html><meta content="text/html; charset=euc-kr"><table><tr><td>계약상대방</td><td>모의회사</td></tr><tr><td>계약금액 총액(원)</td><td>3,000,000</td></tr></table></html>';

it("opens the exact original, shares an in-flight download, and refocuses without refetching", async () => {
  const receiptId = id(1);
  const text =
    "<DOCUMENT><SECTION-1><TITLE>모의거래</TITLE><P>기준 통화는 원이다.</P><TABLE><TR><TE>계약금액</TE><TU>220억원</TU></TR><TR><TD>납기</TD><TD>12월 말</TD></TR></TABLE></SECTION-1></DOCUMENT>";
  api.mockResolvedValue(
    await zip({
      "attachment.xml": "<p>첨부 가설</p>",
      [receiptId + ".xml"]: text,
    })
  );
  const [amount, deadline] = await Promise.all([
    readOpenDartDocument({ receiptId, focus: "계약금액" }),
    readOpenDartDocument({ receiptId, focus: "납기" }),
  ]);
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith(
    "document.xml",
    { rcept_no: receiptId },
    expect.any(Number)
  );
  expect(amount).toMatchObject({
    source: "opendart",
    url: dartLandingUrl(receiptId),
    matchedFocus: true,
  });
  expect(amount.passages.join(" ")).toContain("계약금액 | 220억원");
  expect(deadline.passages.join(" ")).toContain("납기 | 12월 말");
  expect(deadline.passages.join(" ")).not.toContain("첨부");
  expect(deadline.retrievedAt).toBe(amount.retrievedAt);
});
it("handles Korean exchange HTML transcoded to UTF-8 with an obsolete euc-kr declaration", async () => {
  const receiptId = id(2);
  api.mockResolvedValue(await zip({ [receiptId + ".xml"]: html }));
  const result = await readOpenDartDocument({ receiptId, focus: "계약금액" });
  expect(result.passages.join(" ")).toContain("계약금액 총액(원) | 3,000,000");
});
it("falls back to an exact official viewer for a missing original, but propagates authentication errors", async () => {
  const receiptId = id(3),
    noKey = id(4);
  api
    .mockRejectedValueOnce(new OpenDartError("014"))
    .mockRejectedValueOnce(new OpenDartError("010"));
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(landing(receiptId))
    .mockResolvedValueOnce(
      new Response(html, {
        headers: { "Content-Type": "text/html;charset=UTF-8" },
      })
    );
  vi.stubGlobal("fetch", fetch);
  const result = await readOpenDartDocument({ receiptId, focus: "계약상대방" });
  expect(result.source).toBe("dart_viewer");
  expect(result.documentUrl).toContain("rcpNo=" + receiptId);
  expect(result.passages.join(" ")).toContain("모의회사");
  await expect(readOpenDartDocument({ receiptId: noKey })).rejects.toThrow(
    "010"
  );
  expect(fetch).toHaveBeenCalledTimes(2);
});
it("does not mark an RSS contract unavailable when the original cached from chat has an incompatible layout", async () => {
  const receiptId = id(5);
  api.mockResolvedValue(
    await zip({
      [receiptId + ".xml"]:
        "<DOCUMENT><section-1><TITLE>일반 공시</TITLE><P>원문 계약 자세한 내용은 표 참조</P></section-1></DOCUMENT>",
    })
  );
  await readOpenDartDocument({ receiptId });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(landing(receiptId))
    .mockResolvedValueOnce(
      new Response(html, {
        headers: { "Content-Type": "text/html;charset=UTF-8" },
      })
    );
  vi.stubGlobal("fetch", fetch);
  await expect(readDartSupplyFiling(filing(receiptId))).resolves.toMatchObject({
    counterparties: ["모의회사"],
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});
it("reuses a cold RSS body for covered questions and upgrades to the full archive when the focus is absent", async () => {
  const receiptId = id(6);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(landing(receiptId))
    .mockResolvedValueOnce(
      new Response(html, {
        headers: { "Content-Type": "text/html;charset=UTF-8" },
      })
    );
  vi.stubGlobal("fetch", fetch);
  await readDartSupplyFiling(filing(receiptId));
  expect(
    (await readOpenDartDocument({ receiptId, focus: "계약금액" })).source
  ).toBe("dart_viewer");
  expect(api).not.toHaveBeenCalled();
  api.mockResolvedValueOnce(
    await zip({
      [receiptId + ".xml"]:
        "<DOCUMENT><P>검수보증 기간은 3년이다.</P></DOCUMENT>",
    })
  );
  const upgraded = await readOpenDartDocument({ receiptId, focus: "검수보증" });
  expect(upgraded.source).toBe("opendart");
  expect(upgraded.passages.join("")).toContain("3년");
  await readOpenDartDocument({ receiptId, focus: "검수보증" });
  expect(api).toHaveBeenCalledTimes(1);
});
const periodTable = (values: string) =>
  `<DOCUMENT><SECTION-1><TITLE>연결 실적</TITLE><P>(단위 : 백만원)</P><TABLE><THEAD><TR><TH ROWSPAN="2">구분</TH><TH COLSPAN="2">2026</TH><TH>2025</TH></TR><TR><TH>3개월</TH><TH>누적</TH><TH>3개월</TH></TR></THEAD><TR><TE>영업이익</TE>${values}</TR></TABLE></SECTION-1></DOCUMENT>`;

it("preserves empty period columns, spanning headers, and display units in DSD values", () => {
  const early = selectDartPassages(
    dartDocumentBlocks(periodTable("<TU>500</TU><TU></TU><TU></TU>")).blocks,
    "영업이익"
  ).passages.join("\n");
  const late = selectDartPassages(
    dartDocumentBlocks(periodTable("<TU></TU><TU></TU><TU>500</TU>")).blocks,
    "영업이익"
  ).passages.join("\n");
  expect(early).toContain("영업이익 | 500 | |");
  expect(late).toContain("영업이익 | | | 500");
  expect(late).toContain("구분 | 2026 | 2026 | 2025");
  expect(late).toContain("구분 | 3개월 | 누적 | 3개월");
  expect(late).toContain("(단위 : 백만원)");
});
it("fails closed on absent exact ZIP members and expanded-size limits", async () => {
  const archive = await zip({ "other.xml": "x".repeat(2_000) });
  await expect(readOpenDartXml(archive, "primary.xml", 5_000)).rejects.toThrow(
    "ZIP"
  );
  await expect(readOpenDartXml(archive, "other.xml", 100)).rejects.toThrow(
    "ZIP"
  );
});

it("opens an original once and allocates evidence across an offering, including an unsupported subquestion", async () => {
  const receiptId = id(7);
  const rows = (
    [
      ["발행가액(원)", "18,500"],
      ["발행주식수(주)", "60,000"],
      ["납입기일", "2099-10-15"],
      ["특이사항", "없음"],
    ] as const
  )
    .map(([label, value]) => `<tr><td>${label}</td><td>${value}</td></tr>`)
    .join("");
  api.mockResolvedValue(
    await zip({
      [receiptId + ".xml"]:
        `<html><h1>같은회사 자본조달</h1><table>${rows}</table></html>`,
    })
  );
  const questions = [
    "자본조달 발행가액",
    "자본조달 발행주식수",
    "자본조달 담보권 순위",
  ];
  const original = await readOpenDartDocument({ receiptId, questions });
  expect(api).toHaveBeenCalledTimes(1);
  expect(original.passages.length).toBeLessThanOrEqual(4);
  expect(original.questionMatches?.map((m) => m.question)).toEqual(questions);
  const matches = original.questionMatches?.map((q) =>
    q.passageIndexes.map((i) => original.passages[i])
  );
  expect(matches?.[0]).toEqual(["같은회사 자본조달\n발행가액(원) | 18,500"]);
  expect(matches?.[1]).toEqual(["같은회사 자본조달\n발행주식수(주) | 60,000"]);
  expect(matches?.[2]).toEqual([]);
  expect(original.matchedFocus).toBe(false);
});

it("shares identical financial rows while retaining the exact period, units and aligned columns", () => {
  const source = periodTable("<TU>120</TU><TU>330</TU><TU>90</TU>");
  const result = selectDartPassages(dartDocumentBlocks(source).blocks, "", [
    "3개월 영업이익",
    "누적 영업이익",
  ]);
  const first = result.questionMatches?.[0]?.passageIndexes[0];
  const second = result.questionMatches?.[1]?.passageIndexes[0];
  if (first === undefined) throw new Error("Missing period row.");
  expect(second).toBe(first);
  const rowsWithValues = result.passages.filter((p) =>
    p.includes("영업이익 | 120 | 330 | 90")
  );
  expect(rowsWithValues).toEqual([result.passages[first]]);
  expect(result.passages[first]).toContain("구분 | 3개월 | 누적 | 3개월");
  expect(result.passages[first]).toContain("(단위 : 백만원)");
});

it("returns matching termination details without implying a shared company or generic reason answers another question", () => {
  const sections = [
    "같은회사\n해지 사유 | 인허가 지연",
    "같은회사\n위약금 지급 의무 | 미정",
    "같은회사\n수주잔고 | 70",
    "같은회사",
  ];
  const result = selectDartPassages(sections, "", [
    "같은회사 해지 사유",
    "같은회사 위약금 지급",
    "같은회사 배당기준일",
  ]);
  expect(result.questionMatches).toEqual([
    { question: "같은회사 해지 사유", passageIndexes: [0] },
    { question: "같은회사 위약금 지급", passageIndexes: [1] },
    { question: "같은회사 배당기준일", passageIndexes: [] },
  ]);
  expect(result.passages).toEqual(sections.slice(0, 3)); // Includes the other original table row, unassigned to these questions.
  expect(result.passages).not.toContain("같은회사");
});

it("upgrades cached public viewer evidence if one requested facet has no supporting row", async () => {
  const receiptId = id(8);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(landing(receiptId))
    .mockResolvedValueOnce(
      new Response(html, {
        headers: { "Content-Type": "text/html;charset=UTF-8" },
      })
    );
  vi.stubGlobal("fetch", fetch);
  await readDartSupplyFiling(filing(receiptId));
  const questions = ["계약상대방", "검수보증"];
  const xml =
    "<DOCUMENT><TABLE><TR><TE>계약상대방</TE><TE>가상장비</TE></TR><TR><TE>검수보증</TE><TE>3년</TE></TR></TABLE></DOCUMENT>";
  api.mockResolvedValue(await zip({ [receiptId + ".xml"]: xml }));
  const result = await readOpenDartDocument({ receiptId, questions });
  expect(result.source).toBe("opendart");
  expect(api).toHaveBeenCalledTimes(1);
  const perQuestion = result.questionMatches?.map((m) =>
    m.passageIndexes.map((i) => result.passages[i]).join("\n")
  );
  expect(perQuestion?.[0]).toContain("계약상대방 | 가상장비");
  expect(perQuestion?.[1]).toContain("검수보증 | 3년");
});

it("marks omitted filing rows and counts their visible separator in the shared budget", () => {
  const questions = ["취득목적", "처분예정일", "권리기준일", "자본금"];
  const rows = questions.flatMap((question, index) => [
    `${question} | ${String(index)}`,
    `기타 설명 ${String(index)} ${"가".repeat(900)}`,
    `해당 값 | ${String(index)}`,
    `다른 설명 ${String(index)} ${"나".repeat(900)}`,
  ]);
  const result = selectDartPassages(rows, "", questions);
  expect(result.passages).toHaveLength(4);
  expect(result.passages[0]).toBe("취득목적 | 0\n[…]\n해당 값 | 0");
  expect(result.questionMatches?.map((q) => q.passageIndexes)).toEqual([
    [0],
    [1],
    [2],
    [3],
  ]);
  expect(result.passages.every((passage) => passage.length <= 1_400)).toBe(
    true
  );
  expect(result.truncated).toBe(true);
});
