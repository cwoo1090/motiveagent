import { beforeEach, expect, it, vi } from "vitest";
import { readRetainedDartFiling } from "@db/services/retained-dart-filing";
import { lookupRetainedDartDocument } from "./retained-dart-document";

const flag = vi.hoisted(() => ({ MOTIVE_DART_RESEARCH: "1" }));
vi.mock("@shared/environment", () => ({ env: flag }));
vi.mock("@agent/lib/personal-note-namespace", () => ({
  runtimePersonalNoteNamespace: () => "this-deployment",
}));
vi.mock("@db/services/retained-dart-filing", () => ({
  readRetainedDartFiling: vi.fn<typeof readRetainedDartFiling>(),
}));

const receiptId = "20261201999123";
const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
const document = {
  receiptId,
  issuer: "검증회사",
  publishedAt: "2026-12-01T00:00:00.000Z",
  title: "단일판매·공급계약체결",
  url,
  documentUrl: `https://dart.fss.or.kr/report/viewer.do?rcpNo=${receiptId}&dcmNo=100`,
  passages: ["3. 계약상대방 가상장비", "2. 계약금액 840,000,000원"],
  counterparties: ["가상장비"],
};
const retrievedAt = "2026-12-01T11:20:00.000Z";

beforeEach(() => {
  vi.resetAllMocks();
  flag.MOTIVE_DART_RESEARCH = "1";
  vi.mocked(readRetainedDartFiling).mockResolvedValue({
    document,
    retrievedAt,
  });
});

it("coalesces public receipt reads, preserves source time, and falls through for a missing requested topic", async () => {
  const [found, miss] = await Promise.all([
    lookupRetainedDartDocument({ receiptId, focus: "계약금액" }),
    lookupRetainedDartDocument({ receiptId, focus: "계약금액 영업이익" }),
  ]);
  expect(readRetainedDartFiling).toHaveBeenCalledExactlyOnceWith(
    "this-deployment",
    receiptId
  );
  expect(found).toMatchObject({
    receiptId,
    url,
    documentUrl: document.documentUrl,
    source: "dart_viewer",
    retrievedAt,
    truncated: true,
  });
  expect(found?.passages).toContain(document.passages[1]);
  expect(miss).toBeNull();
});

it("skips DB work when the RSS pilot is off and tolerates unavailable cache", async () => {
  flag.MOTIVE_DART_RESEARCH = "0";
  expect(await lookupRetainedDartDocument({ receiptId })).toBeNull();
  expect(readRetainedDartFiling).not.toHaveBeenCalled();
  flag.MOTIVE_DART_RESEARCH = "1";
  vi.mocked(readRetainedDartFiling).mockRejectedValue(new Error("DB down"));
  expect(await lookupRetainedDartDocument({ receiptId })).toBeNull();
});

it("falls back when the database lookup has not completed in time", async () => {
  const stalled = Promise.withResolvers<null>();
  vi.mocked(readRetainedDartFiling).mockReturnValue(stalled.promise);
  try {
    expect(await lookupRetainedDartDocument({ receiptId })).toBeNull();
  } finally {
    stalled.resolve(null);
  }
});

it("requires evidence for each facet before serving a partial retained document", async () => {
  const questions = ["계약상대방", "계약금액"];
  const [found, miss] = await Promise.all([
    lookupRetainedDartDocument({ receiptId, questions }),
    lookupRetainedDartDocument({
      receiptId,
      questions: [...questions, "소송 청구액"],
    }),
  ]);
  expect(found?.passages).toEqual(document.passages);
  expect(found?.questionMatches).toEqual([
    { question: questions[0], passageIndexes: [0] },
    { question: questions[1], passageIndexes: [1] },
  ]);
  expect(miss).toBeNull();
});
