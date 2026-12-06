import type { JsonValue } from "eve/events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as Environment from "@shared/environment";
import { getGatewayModel } from "@db/services/settings";
import { openRouterHydrogen } from "@shared/chat/models";
import { savePersonalNoteSchema } from "@shared/personal-memory/schema";
import {
  reviewFilingForNote,
  reviewFilingForWebChat,
} from "@agent/lib/filings/review";

vi.mock("@db/services/settings", () => ({
  getGatewayModel: vi.fn<typeof getGatewayModel>(),
}));
vi.mock("@shared/environment", async (importOriginal) => {
  const { env } = await importOriginal<typeof Environment>();
  return { env: { ...env, OPENROUTER_API_KEY: "local-fixture-key" } };
});

const observedAt = "2026-12-01T02:00:00.000Z";
const scope = { workspaceId: "test-workspace", userId: "test-investor" };
const user = {
  kind: "user_message" as const,
  sessionId: "chat1",
  sourceId: "user:1",
  observedAt: "2026-11-01T01:00:00.000Z",
  text: "하이닉스 투자가 실제 장비 발주로 이어졌는지 궁금하다.",
};
const note = {
  id: "135bd5bf-b38c-4fe3-a057-5d6aa851acd5",
  revision: 11,
  kind: "research" as const,
  title: "장비사 공급계약",
  body: "원래 질문은 실제 장비 발주 여부다. 지난 공시는 총설비투자만 확인했다.",
  sources: [user],
};
const counterpartyRow = "계약상대방 SK하이닉스";
const contractRow = "계약내용 후공정 장비 공급";
const filing = {
  receiptId: "20261201000001",
  title: "단일판매ㆍ공급계약체결",
  issuer: "가상 장비사",
  url: "https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261201000001",
  documentUrl:
    "https://dart.fss.or.kr/report/viewer.do?rcpNo=20261201000001&dcmNo=123456",
  publishedAt: "2026-12-01T01:00:00.000Z",
  passages: [counterpartyRow, contractRow, "확정 계약금액 186억원"],
  counterparties: ["SK하이닉스"],
};
const review = { scope, note, filing, observedAt };
const choice = {
  action: "append",
  target: 0,
  finding: "모의 공시에서 후공정 장비의 발주가 확인됐다.",
  stillOpen: "납품과 매출 인식 시점은 남아 있다.",
  evidence: [
    { sourceIndex: 0, excerpt: "SK하이닉스" },
    { sourceIndex: 1, excerpt: contractRow },
  ],
};
const lastAnswer =
  "총설비투자액은 공개됐지만 장비를 누가 주문받았는지는 아직 확인되지 않았어요.";
const communicated = {
  sessionId: user.sessionId,
  origin: { sourceId: user.sourceId, text: user.text },
  messages: [
    {
      id: "answer-1",
      text: lastAnswer,
      related: true,
      deliveredAt: observedAt,
    },
  ],
  fingerprint: "test-delivery-state",
};
const notify = {
  action: "notify",
  baselineIndex: 0,
  baselineQuote: lastAnswer,
  deltaSourceIndex: 1,
};

const transport = vi.fn<typeof fetch>();

function respond(value: JsonValue) {
  transport.mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          message: { role: "assistant", content: JSON.stringify(value) },
          finish_reason: "stop",
        },
      ],
    })
  );
}

beforeEach(() => {
  vi.stubGlobal("fetch", transport);
  vi.mocked(getGatewayModel).mockResolvedValue(openRouterHydrogen.id);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("keeps the rationale and remaining question with a receipt-bound primary passage; ordinary saves cannot mint that source", async () => {
  respond({ choice, userQuote: user.text });
  const result = await reviewFilingForNote(review);
  if (!result)
    throw new Error("Expected the real primary rows to advance the question.");
  expect(result).toMatchObject({
    kind: "research",
    id: note.id,
    expectedRevision: 11,
    retainedSourceIndexes: [0],
    sources: [
      {
        kind: "public_filing",
        provider: "dart",
        receiptId: filing.receiptId,
        issuer: filing.issuer,
        publishedAt: filing.publishedAt,
        documentUrl: filing.documentUrl,
        url: filing.url,
        section: "1",
        text: counterpartyRow,
        observedAt,
      },
      { kind: "public_filing", section: "2", text: contractRow },
    ],
  });
  expect(result.sources[0]).not.toHaveProperty("sessionId");
  expect(result.body.split("### 이전 기록")[0]).toContain(choice.finding);
  expect(result.body).toContain(choice.stillOpen);
  expect(result.body).toContain(note.body);
  expect(savePersonalNoteSchema.safeParse(result).success).toBe(false);
});

it("can skip a real supply contract when the user's unresolved question was inventories", async () => {
  const stock = { ...user, text: "이 회사의 재고가 쌓이고 있는지가 궁금하다." };
  respond({ choice: { action: "skip" }, userQuote: null });
  const result = await reviewFilingForNote({
    ...review,
    note: {
      ...note,
      title: "재고",
      body: "재고 회전일수 추세 미확인.",
      sources: [stock],
    },
  });
  expect(result).toBeNull();
  const body = JSON.stringify(transport.mock.calls[0]?.[1]?.body);
  expect(body).toContain(stock.text);
  expect(body).toContain(counterpartyRow);
});

it("never updates an unsupported question, a fabricated passage or an already-covered filing", async () => {
  await expect(
    reviewFilingForNote({ ...review, filing: { ...filing, passages: [] } })
  ).resolves.toBeNull();
  expect(transport).not.toHaveBeenCalled();
  respond({ choice, userQuote: "재고가 급증했다." });
  await expect(reviewFilingForNote(review)).rejects.toThrow(
    "verified user question"
  );
  respond({
    choice: {
      ...choice,
      evidence: [{ sourceIndex: 2, excerpt: "계약금액 500억원" }],
    },
    userQuote: user.text,
  });
  await expect(reviewFilingForNote(review)).rejects.toThrow(
    "outside the original filing"
  );
  respond({ choice, userQuote: user.text });
  const saved = await reviewFilingForNote(review);
  if (!saved) throw new Error("Expected first filing review.");
  respond({ choice, userQuote: user.text });
  await expect(
    reviewFilingForNote({
      ...review,
      note: { ...note, sources: [user, ...saved.sources] },
    })
  ).resolves.toBeNull();
});
it("attaches official rows for uncited dates and equivalent won amounts, rejecting unsupported specifics", async () => {
  const rows = [
    counterpartyRow,
    contractRow,
    "확정 계약금액(원) 12,500,000,000",
    "5. 계약기간 2026년 12월 1일부터 2027년 3월 31일까지",
    "7. 계약일자 2026.11.30",
  ];
  const input = {
    ...review,
    filing: {
      ...filing,
      publishedAt: "2026-11-30T15:04:00.000Z",
      passages: rows,
    },
  };
  const finding =
    "2026년 11월 30일 계약한 후공정 장비 금액은 125억 원이며, 계약기간은 2026-12-01부터 2027년 3월 31일까지다.";
  respond({ choice: { ...choice, finding }, userQuote: user.text });
  const result = await reviewFilingForNote(input);
  expect(result?.sources.map((entry) => entry.section).toSorted()).toEqual([
    "1",
    "2",
    "3",
    "4",
    "5",
  ]);
  expect(result?.body.startsWith("### 2026-12-01")).toBe(true);
  for (const unsupported of [
    "계약금은 150억원이다.",
    "계약일은 2026년 12월 30일이다.",
  ]) {
    respond({
      choice: { ...choice, stillOpen: unsupported },
      userQuote: user.text,
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each response belongs to a distinct unsupported claim.
    await expect(reviewFilingForNote(input)).rejects.toThrow("official row");
  }
});

it("builds the message from the current private question and already verified finding after comparing the actual answer", async () => {
  const corrected = {
    ...user,
    sessionId: "followup-chat",
    sourceId: "message:correction",
    text: "앞으로는 후공정 장비가 정말 발주됐을 때만 궁금해요.",
  };
  respond({ choice, userQuote: corrected.text, delivery: notify });
  const outcome = await reviewFilingForWebChat(
    {
      ...review,
      note: { ...note, sources: [corrected] },
    },
    communicated
  );
  expect(outcome.change?.id).toBe(note.id);
  expect(outcome.announcement).toEqual({
    question: corrected.text,
    finding: choice.finding,
    remaining: choice.stillOpen,
    comparedToId: "answer-1",
    comparedToQuote: lastAnswer,
  });
  expect(transport).toHaveBeenCalledTimes(1);
  const input = JSON.stringify(transport.mock.calls[0]?.[1]?.body);
  expect(input).toContain(lastAnswer);
  expect(input).toContain(corrected.text);
});

it.each([
  [
    "a private update worth holding",
    {
      action: "hold",
      baselineIndex: null,
      baselineQuote: null,
      deltaSourceIndex: null,
    },
    communicated,
  ],
  ["unavailable prior delivery", notify, null],
  [
    "an older linked answer followed by a newer scope correction",
    notify,
    {
      ...communicated,
      messages: [
        ...communicated.messages,
        {
          id: "withdrawn",
          text: "앞으로는 이 회사의 납품 여부만 확인할게요.",
          deliveredAt: observedAt,
          related: true,
        },
      ],
    },
  ],
  [
    "an authentic but unrelated answer from the same thread",
    notify,
    {
      ...communicated,
      messages: [
        {
          id: "other",
          text: lastAnswer,
          deliveredAt: observedAt,
          related: false,
        },
      ],
    },
  ],
  [
    "a fabricated quotation from the unpresented middle of a long answer",
    notify,
    {
      ...communicated,
      messages: [
        {
          id: "long",
          text: "abc".repeat(1500) + lastAnswer + "def".repeat(1500),
          deliveredAt: observedAt,
          related: true,
        },
      ],
    },
  ],
  [
    "an invented previous message index",
    { ...notify, baselineIndex: 6 },
    communicated,
  ],
  [
    "a quotation from the note but not the delivered answer",
    { ...notify, baselineQuote: note.body },
    communicated,
  ],
  [
    "an official row outside the verified finding",
    { ...notify, deltaSourceIndex: 2 },
    communicated,
  ],
  [
    "a malformed optional notification",
    { action: "notify", baselineIndex: "not-an-index" },
    communicated,
  ],
  [
    "a previously communicated identical result",
    notify,
    {
      ...communicated,
      messages: [
        ...communicated.messages,
        {
          id: "later",
          text: choice.finding,
          related: true,
          deliveredAt: observedAt,
        },
      ],
    },
  ],
] as const)(
  "holds %s and still saves its grounded note",
  async (_description, delivery, context) => {
    respond({ choice, userQuote: user.text, delivery });
    const outcome = await reviewFilingForWebChat(
      review,
      context && { ...context, messages: [...context.messages] }
    );
    expect(outcome.change?.sources.map((source) => source.text)).toEqual([
      counterpartyRow,
      contractRow,
    ]);
    expect(outcome.announcement).toBeNull();
  }
);

it("holds the same previously delivered contract terms on a different receipt despite a proposed notification", async () => {
  const repeated = {
    ...communicated,
    messages: [
      ...communicated.messages,
      {
        id: "old-finding",
        related: true,
        deliveredAt: observedAt,
        text: "지난번에 장비 주문을 확인했어요.",
        filing: {
          issuer: filing.issuer,
          receiptId: "20261128000001",
          passages: [
            "1. 계약상대방  SK하이닉스",
            "2) 계약내용 후공정 장비 공급",
            "3. 공시일자 2026.11.28",
          ],
        },
      },
    ],
  };
  respond({
    choice,
    userQuote: user.text,
    delivery: {
      ...notify,
      baselineIndex: 1,
      baselineQuote: "지난번에 장비 주문을 확인했어요.",
    },
  });
  expect(
    (await reviewFilingForWebChat(review, repeated)).announcement
  ).toBeNull();
});

it("permits materially changed contract terms, comparing the last related finding past later unrelated replies", async () => {
  const previous = "계약 공시에서는 장비 발주액이 80억원으로 확인됐어요.";
  const prior = {
    ...communicated,
    messages: [
      ...communicated.messages,
      {
        id: "old-finding",
        text: previous,
        related: true,
        deliveredAt: observedAt,
        filing: {
          issuer: filing.issuer,
          receiptId: "20261128000001",
          passages: [counterpartyRow, contractRow, "확정 계약금액 80억원"],
        },
      },
      {
        id: "other-question",
        text: "다른 회사의 재고는 보합이에요.",
        related: false,
        deliveredAt: observedAt,
      },
    ],
  };
  const updated = {
    ...choice,
    finding: "이번 공시에서 확정 발주액이 186억원으로 변경됐어요.",
    evidence: [
      ...choice.evidence,
      { sourceIndex: 2, excerpt: "확정 계약금액 186억원" },
    ],
  };
  respond({
    choice: updated,
    userQuote: user.text,
    delivery: {
      ...notify,
      baselineIndex: 1,
      baselineQuote: previous,
      deltaSourceIndex: 2,
    },
  });
  const result = await reviewFilingForWebChat(review, prior);
  expect(result.announcement).toMatchObject({
    finding: updated.finding,
    comparedToId: "old-finding",
    comparedToQuote: previous,
  });
  expect(result.change?.sources.map((s) => s.section)).toEqual(["1", "2", "3"]);
});
