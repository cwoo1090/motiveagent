import type * as Ai from "ai";
import { beforeEach, expect, it, vi } from "vitest";
import { reviewDebateDraft } from "./review";
const generate = vi.hoisted(() =>
  vi.fn<(input: { prompt: string }) => Promise<{ output: object }>>()
);
vi.mock("ai", async (original) => ({
  ...(await original<typeof Ai>()),
  generateText: generate,
}));
const evidence = {
  documents: [
    {
      url: "https://example.org/release",
      passages: [
        "회사는 전망에서 동부 지역의 매출을 제외했다. 제외 이유는 명시하지 않았다.",
      ],
    },
  ],
  quantities: [],
  heard: [],
};
const draft = {
  kind: "round" as const,
  texts: [
    "전망의 범위",
    "**투자자 A**\n\n동부 지역을 뺀 이유가 규제 때문인가요?",
    "**투자자 B**\n\n다른 경우를 보죠.",
    "무엇을 더 볼까요?",
  ],
  listener: "종목",
  heard: [],
};
const reply = {
  move: "answer",
  basis: "unresolved",
  source: null,
  first: "이 자료로는 제외 이유를 확인할 수 없어요.",
  points: [],
  followThrough: "회사가 명시한 건 전망의 범위입니다.",
};
const result = <T>(
  replies: T[],
  extra: {
    edits?: { field: number; replacement: string; disputed: boolean }[];
  } = {}
) => ({
  output: { directSupport: [], edits: [], replies, ...extra },
});
const run = () =>
  reviewDebateDraft(
    "test-model",
    draft,
    evidence,
    new AbortController().signal
  );
beforeEach(() => generate.mockReset());
it("answers a question about a possible cause without converting it into an assertion to rebut", async () => {
  generate.mockResolvedValue(result([reply]));
  const answer = await run();
  expect(answer).toEqual([
    draft.texts[0],
    draft.texts[1],
    "**투자자 B**\n\n이 자료로는 제외 이유를 확인할 수 없어요.\n\n회사가 명시한 건 전망의 범위입니다.",
    draft.texts[3],
  ]);
  expect(generate).toHaveBeenCalledOnce();
});
it("rejects a counterquestion in the answer slot and reviews the same draft again", async () => {
  generate
    .mockResolvedValueOnce(
      result([{ ...reply, move: "objection", first: "그럼 다른 가능성은요?" }])
    )
    .mockResolvedValueOnce(result([reply]));
  expect((await run())[2]).toContain(reply.first);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(generate.mock.calls[1]?.[0].prompt).toContain(
    "declarative first sentence"
  );
});
it("accepts a documented answer with a real source passage and refuses invented support", async () => {
  const documented = {
    ...reply,
    basis: "documented",
    source: { document: 0, quotation: "전망에서 동부 지역의 매출을 제외했다." },
    first: "네. 전망에서 동부 지역 매출을 제외했습니다.",
  };
  const question = {
    ...draft,
    texts: [
      draft.texts[0] ?? "",
      "**투자자 A**\n\n회사가 이 지역을 전망에서 제외했나요?",
      draft.texts[2] ?? "",
      draft.texts[3] ?? "",
    ],
  };
  generate.mockResolvedValueOnce(result([documented]));
  expect(
    (
      await reviewDebateDraft(
        "test-model",
        question,
        evidence,
        new AbortController().signal
      )
    )[2]
  ).toContain(documented.first);
  generate.mockResolvedValue(
    result([
      {
        ...documented,
        source: { document: 0, quotation: "규제가 유일한 이유였다." },
      },
    ])
  );
  await expect(run()).rejects.toThrow("matching original passage");
});
it("retains a checked figure but withdraws an unsupported attribution and follows it across speakers", async () => {
  const original = {
    ...draft,
    texts: [
      "매출과 방문객",
      "**투자자 A**\n\n매출이 8% 늘었습니다. 손님이 모두 새로 왔기 때문입니다.",
      "**투자자 B**\n\n해외 진출도 봅시다.",
      "**투자자 A**\n\n해외도 마찬가지죠.",
      "어떻게 보시나요?",
    ],
  };
  generate.mockResolvedValue(
    result(
      [
        {
          ...reply,
          move: "objection",
          first: "기존 고객의 주문 단가가 올랐어도 매출은 늘 수 있습니다.",
          followThrough: "거래 건수와 객단가가 각각 어떻게 변했나요?",
        },
        {
          ...reply,
          first: "둘을 나눠 본 자료가 없어 지금은 가를 수 없습니다.",
          followThrough: "",
        },
      ],
      {
        edits: [
          {
            field: 1,
            replacement:
              "매출이 8% 늘었습니다. 신규 고객이 기여했을 가능성은 있습니다.",
            disputed: true,
          },
        ],
      }
    )
  );
  const checked = await reviewDebateDraft(
    "test-model",
    original,
    evidence,
    new AbortController().signal
  );
  expect(checked[1]).toContain("8%");
  expect(checked[1]).not.toContain("모두");
  expect(checked[2]).toContain("객단가");
  expect(checked[3]).toContain("가를 수 없");
});
it("starts with a direct answer to the listener and keeps the second investor on that answer", async () => {
  generate.mockResolvedValue(
    result([
      { ...reply, first: "공시에 원인은 없습니다.", followThrough: "" },
      {
        ...reply,
        move: "acknowledgement",
        first: "그러면 원인을 전제로 매출을 깎을 근거도 아직 없군요.",
        followThrough: "",
      },
    ])
  );
  const checked = await reviewDebateDraft(
    "test-model",
    { ...draft, interrupted: true, listener: "원인이 확인됐나요?" },
    evidence,
    new AbortController().signal
  );
  expect(checked[1]).toContain("공시에 원인은 없습니다.");
  expect(checked[2]).toContain("원인을 전제로");
});

it("honors a quota reset before retrying an unsent model call", async () => {
  const { withDebateQuotaRetry } = await import("./model");
  const operation = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(
      Object.assign(new Error("Retry after 0.05s."), { statusCode: 429 })
    )
    .mockResolvedValue("ok");
  const start = Date.now();
  await expect(withDebateQuotaRetry(operation)).resolves.toBe("ok");
  expect(Date.now() - start).toBeGreaterThanOrEqual(50);
  expect(operation).toHaveBeenCalledTimes(2);
});

it("keeps a substantive question with its asker and directly answers it in the following investor's speech", async () => {
  const question = "동부 매출을 뺀 이유가 규제 때문인가요?";
  const original = {
    ...draft,
    texts: [
      "지역별 전망",
      "**투자자 A**\n\n매출 전망이 보수적입니다.",
      "**투자자 B**\n\n" + question,
      "**투자자 A**\n\n규제와 무관한 경우는요?",
      "어떻게 보세요?",
    ],
  };
  generate.mockResolvedValue(
    result([
      {
        ...reply,
        move: "acknowledgement",
        first: "빠진 지역이 있군요.",
        followThrough: "",
      },
      reply,
    ])
  );
  const reviewed = await reviewDebateDraft(
    "test-model",
    original,
    evidence,
    new AbortController().signal
  );
  expect(reviewed[2]).toBe("**투자자 B**\n\n" + question);
  expect(reviewed[3]).toBe(
    "**투자자 A**\n\n" + reply.first + "\n\n" + reply.followThrough
  );
});
