import { expect, it, vi } from "vitest";
import type { finishMarketWatch } from "@db/services/market-watches";
import {
  resolveDartCompany,
  searchDartFilings,
} from "@agent/lib/filings/opendart-search";
import { checkDartWatch, prepareDartWatch, readDartWatchFilings } from "./dart";

vi.mock("@agent/lib/filings/opendart-search", () => ({
  resolveDartCompany: vi.fn<typeof resolveDartCompany>(),
  searchDartFilings: vi.fn<typeof searchDartFilings>(),
}));

const now = new Date("2026-12-03T01:40:00Z");
const day = "2026-12-03";
const corpCode = "00126380";
const rule = {
  kind: "dart_filing",
  company: "삼성전자",
  corpCode,
  titleContains: ["공급계약"],
  corrections: "only",
} as const;

function filing(sequence: string, title: string, filingDate = day) {
  const receiptId = filingDate.replaceAll("-", "") + sequence;
  return {
    receiptId,
    title,
    filingDate,
    corpCode,
    issuer: "삼성전자",
    url: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`,
  };
}

function page(items: ReturnType<typeof filing>[]) {
  return {
    status: "ok" as const,
    items,
    page: 1,
    totalCount: items.length,
    totalPages: items.length ? 1 : 0,
    nextPage: null,
  };
}

it("baselines an issuer's old documents and alerts once on a newly observed matching correction", async () => {
  const baseline = filing("000001", "[기재정정] 단일판매ㆍ공급계약체결");
  vi.mocked(resolveDartCompany).mockResolvedValue({
    status: "resolved",
    corpCode,
  });
  vi.mocked(searchDartFilings).mockResolvedValue(page([baseline]));
  const prepared = await prepareDartWatch(
    { ...rule, titleContains: [...rule.titleContains] },
    now
  );
  expect(resolveDartCompany).toHaveBeenCalledWith("삼성전자");
  expect(searchDartFilings).toHaveBeenCalledWith({
    company: corpCode,
    startDate: day,
    endDate: day,
    page: 1,
    pageSize: 30,
  });
  const watch = {
    id: "dart-watch",
    namespace: "test",
    workspaceId: "test",
    userId: "test",
    sessionId: "test",
    requestKey: "test",
    channel: "web",
    mode: "each_change",
    topicId: 0,
    anchorId: "",
    language: "ko",
    alertContext: null,
    timeZone: "Asia/Seoul",
    status: "active",
    validationAttempts: 0,
    validationError: null,
    armedAt: now,
    nextCheckAt: now,
    lastCheckAt: null,
    lastCheck: null,
    lease: null,
    leaseUntil: null,
    revision: 0,
    ...prepared,
  } satisfies Parameters<typeof finishMarketWatch>[0];
  const after = new Date("2026-12-03T02:00:00Z");
  const unrelated = filing("000002", "[기재정정] 분기보고서");
  const unamended = filing("000003", "단일판매ㆍ공급계약체결");
  const amended = filing("000004", "[첨부정정] 단일판매ㆍ공급계약체결");
  const empty = checkDartWatch(watch, prepared.rule, [], after);
  const checked = checkDartWatch(
    { ...watch, state: empty.state ?? {} },
    prepared.rule,
    [baseline, unrelated, unamended, amended],
    after
  );
  expect(checked.alert?.key).toBe(`dart:${amended.receiptId}`);
  expect(checked.alert?.text).toBe(
    `${amended.issuer} · ${amended.title}\n접수일 2026-12-03`
  );
  expect(checked.alert?.evidence.url).toBe(amended.url);
  const replay = checkDartWatch(
    { ...watch, state: checked.state ?? {} },
    prepared.rule,
    [baseline, unrelated, unamended, amended],
    after
  );
  expect(replay.alert).toBeUndefined();
  const nextDay = new Date("2026-12-04T05:00:00Z");
  const late = filing("000005", "[기재정정] 단일판매및공급계약체결");
  expect(
    checkDartWatch(
      { ...watch, state: replay.state ?? {} },
      prepared.rule,
      [late],
      nextDay
    ).alert?.key
  ).toBe(`dart:${late.receiptId}`);
});

it("loads every company filing page and refuses a partial snapshot", async () => {
  const first = filing("000001", "사업보고서");
  const second = filing("000002", "분기보고서");
  vi.mocked(searchDartFilings)
    .mockResolvedValueOnce({
      ...page([first]),
      totalCount: 2,
      totalPages: 2,
      nextPage: 2,
    })
    .mockResolvedValueOnce({
      ...page([second]),
      page: 2,
      totalCount: 2,
      totalPages: 2,
    });
  await expect(readDartWatchFilings(corpCode, day, day)).resolves.toEqual([
    first,
    second,
  ]);
  vi.mocked(searchDartFilings)
    .mockResolvedValueOnce({
      ...page([first]),
      totalCount: 2,
      totalPages: 2,
      nextPage: 2,
    })
    .mockResolvedValueOnce({
      ...page([first]),
      page: 2,
      totalCount: 2,
      totalPages: 2,
    });
  await expect(readDartWatchFilings(corpCode, day, day)).rejects.toThrow(
    "The OpenDART listing is incomplete."
  );
});
