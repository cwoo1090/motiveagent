import { composeInterviewMessage, interviewMessageSchemaFor } from "./message";
import { describe, expect, it } from "vitest";
import { interviewLeadershipEntries, type InterviewEvidence } from "./evidence";
import {
  checkInterviewMessage,
  interviewDraft,
  interviewGreeting,
  interviewOpeningDraft,
  renderInterview,
} from "./reply";

const profile = "https://example.com/leadership";
const filing = "https://example.com/annual-report";
const ceo = "Min Lee serves as Chief Executive Officer, Product Division.";
const other =
  "Ria Park serves as Chief Executive Officer, Operations Division.";
const cfo = "Jo Kim serves as Chief Financial Officer.";
const disclosed =
  "The company repurchased 31 million shares during fiscal 2025.";
const citation = (evidenceId: string) => ({ evidenceId });
const evidence: InterviewEvidence[] = [
  {
    evidenceId: "product",
    url: profile,
    label: "공식 경영진 소개",
    excerpt: ceo,
    kind: "leadership",
  },
  {
    evidenceId: "operations",
    url: profile,
    label: "공식 경영진 소개",
    excerpt: other,
    kind: "leadership",
  },
  {
    evidenceId: "finance",
    url: profile,
    label: "공식 경영진 소개",
    excerpt: cfo,
    kind: "leadership",
  },
  {
    evidenceId: "report",
    url: filing,
    label: "연차보고서 · 자사주",
    excerpt: disclosed,
    kind: "earnings",
  },
];
const sources = { evidence, reads: [] };
const statement = interviewDraft.parse({
  participants: [
    {
      name: "Min Lee",
      role: "CEO",
      remit: "Product Division",
      source: citation("product"),
    },
    {
      name: "Ria Park",
      role: "CEO",
      remit: "Operations Division",
      source: citation("operations"),
    },
    { name: "Jo Kim", role: "CFO", source: citation("finance") },
  ],
  speakerId: "finance",
  facts: [
    {
      purpose: "result",
      text: "회계연도 2025에 자사주 3,100만 주를 매입했습니다.",
      source: citation("report"),
    },
  ],
  simulation: "",
  gap: "",
  followUp: "",
  clarification: "",
});

describe("management interview reply", () => {
  it("keeps each verified person, selects the opening CEO by ID, and reuses a different co-CEO on a follow-up", () => {
    const draft = { ...statement, speakerId: "operations" };
    expect(interviewOpeningDraft.parse(draft).participants).toHaveLength(3);
    const first = renderInterview(draft, sources, [], null, true);
    expect(first.participants).toHaveLength(3);
    expect(
      first.participants.filter(({ role }) => role === "CEO")
    ).toHaveLength(2);
    expect(
      interviewGreeting(
        "Example",
        first.participants.find(({ id }) => id === first.speaker)
      )
    ).toContain("안녕하십니까. Example CEO Ria Park입니다.");
    expect(first.text).toContain("3,100만 주");
    expect(first.text).toContain(filing);
    const reply = renderInterview(
      { ...statement, participants: [], speakerId: "min lee" },
      sources,
      first.participants,
      first.speaker
    );
    expect(reply.text).toContain("CEO Min Lee입니다.");
    expect(reply.participants.find(({ id }) => id === "min lee")?.remit).toBe(
      "Product Division"
    );
    expect(
      renderInterview(
        { ...statement, participants: [], speakerId: "min lee" },
        sources,
        reply.participants,
        reply.speaker
      ).text
    ).not.toContain("이 질문은 제가 답변드리겠습니다.");
  });

  it("rejects unknown evidence, an incompatible role and an unsupported number", () => {
    const result = renderInterview(
      {
        ...statement,
        participants: [
          { name: "Min Lee", role: "CFO", source: citation("product") },
        ],
        speakerId: "product",
        facts: [
          { text: "100 million주를 매입했습니다.", source: citation("report") },
          { text: "내부 방침을 변경했습니다.", source: citation("made-up") },
        ],
      },
      sources,
      [],
      null
    );
    expect(result.speaker).toBeNull();
    expect(result.text).not.toMatch(/100 million|내부 방침/u);
  });

  it("preserves legacy direct reads on follow-ups and answers without an unsupported executive", () => {
    const result = renderInterview(
      {
        ...statement,
        participants: [],
        facts: [
          {
            text: "자사주 3,100만 주를 매입했습니다.",
            source: {
              url: "https://example.com/Annual-Report",
              label: "공시",
              excerpt: disclosed,
            },
          },
        ],
        gap: "이 회사는 CFO가 없는 것으로 보입니다.",
      },
      { evidence: [], reads: [{ url: filing, passages: [disclosed] }] },
      [],
      null
    );
    expect(result.text).toContain("3,100만 주");
    expect(result.text).toContain(filing);
    expect(result.text).not.toMatch(/CFO|모의/u);
  });

  it("drops an unsupported briefing sentence without copying the source excerpt", () => {
    const result = renderInterview(
      {
        ...statement,
        facts: [
          {
            text: "2026년 5월에 자사주 3,100만 주를 매입했습니다.",
            source: citation("report"),
          },
        ],
      },
      sources,
      [],
      null,
      true
    );
    expect(result.factCount).toBe(0);
    expect(result.text).not.toContain(disclosed);
    expect(result.text).not.toContain("2026년 5월");
  });

  it("joins supported spoken briefing sentences and puts source links below them", () => {
    const first = "이번 회계연도에는 자사주 3,100만 주를 매입했습니다.";
    const next = "이 수치는 해당 회계연도 전체의 매입분입니다.";
    const brief = renderInterview(
      {
        ...statement,
        facts: [
          { text: first, source: citation("report") },
          { text: next, source: citation("report") },
        ],
      },
      sources,
      [],
      null,
      true
    );
    expect(brief.text).toBe(
      `${first}\n\n${next}\n\n[연차보고서 · 자사주](${filing})`
    );
    expect(brief.references.map(({ url }) => url)).toContain(filing);
    const raw = renderInterview(
      {
        ...statement,
        facts: [{ text: disclosed, source: citation("report") }],
      },
      sources,
      [],
      null,
      true
    );
    expect(raw.factCount).toBe(0);
    expect(raw.text).not.toContain(disclosed);
  });

  it("labels a preliminary result when the text omits that qualification", () => {
    const result = renderInterview(
      statement,
      {
        reads: [],
        evidence: [
          ...evidence.filter((item) => item.kind !== "earnings"),
          {
            evidenceId: "report",
            url: filing,
            label: "잠정 공시",
            excerpt: disclosed,
            kind: "earnings",
            release: { fiscalYear: 2025, quarter: 3, status: "preliminary" },
          },
        ],
      },
      [],
      null,
      true
    );
    expect(result.text).toContain("잠정 집계 기준으로");
  });

  it("verifies the declared quarter and equivalent Korean amounts against the selected release", () => {
    const brief =
      "2026년 3분기 매출은 195조 3천억 원이고 2026 회계연도 가이던스는 1억 7,500만 달러 올렸습니다.";
    const result = renderInterview(
      {
        ...statement,
        facts: [{ text: brief, source: citation("report") }],
      },
      {
        reads: [],
        evidence: [
          {
            evidenceId: "report",
            url: filing,
            label: "확정 실적",
            kind: "earnings",
            excerpt:
              "Revenue was KRW 195.3 trillion and FY26 guidance was raised by $175M.",
            release: { fiscalYear: 2026, quarter: 3, status: "final" },
          },
        ],
      },
      [],
      null,
      true
    );
    expect(result.text).toContain(brief);
    expect(result.tooManyFigures).toBe(true);
  });

  it("uses an ordinary reference to the verified quarter without accepting a mismatched year", () => {
    const result = renderInterview(
      {
        ...statement,
        facts: [
          {
            text: "영상디스플레이와 생활가전은 3분기에 합산 매출 13조 9천억 원을 기록했습니다.",
            source: citation("report"),
          },
          {
            text: "2027년 3분기 두 사업의 합산 매출은 13조 9천억 원이었습니다.",
            source: citation("report"),
          },
        ],
      },
      {
        reads: [],
        evidence: [
          {
            evidenceId: "report",
            url: filing,
            label: "확정 실적",
            kind: "earnings",
            excerpt:
              "The Visual Display and Digital Appliances Businesses posted KRW 13.9 trillion in combined revenue for the third quarter.",
            release: { fiscalYear: 2026, quarter: 3, status: "final" },
          },
        ],
      },
      [],
      null,
      true
    );
    expect(result.text).toContain("3분기에 합산 매출 13조 9천억 원");
    expect(result.text).not.toContain("2027년");
  });

  it("keeps a linked name with its own title and keeps a separate table row separate", () => {
    const entries = interviewLeadershipEntries([
      "CEO & Vice Chairman (DS Division)\n\n[YoungHyun Jun](/global/ir/board-of-directors/)\n\nCEO & President (DX Division)\n\n[Tae Moon Roh](/global/ir/board-of-directors/)",
      "| 재무담당 대표이사 | [김연수](/leadership/kim/) | 재무 부문 |",
      "### Robin Washington\n\nPresident & Chief Operating and Financial Officer",
    ]);
    expect(entries).toEqual([
      "CEO & Vice Chairman (DS Division)\nYoungHyun Jun",
      "CEO & President (DX Division)\nTae Moon Roh",
      "| 재무담당 대표이사 | 김연수 | 재무 부문 |",
      "Robin Washington\nPresident & Chief Operating and Financial Officer",
    ]);
    const more = entries.map((excerpt, index): InterviewEvidence => ({
      evidenceId: `leader-${String(index)}`,
      url: profile,
      label: "공식 임원",
      excerpt,
      kind: "leadership",
    }));
    const result = renderInterview(
      {
        ...statement,
        participants: [
          { name: "YoungHyun Jun", role: "CEO", source: citation("leader-0") },
          { name: "Tae Moon Roh", role: "CEO", source: citation("leader-1") },
          {
            name: "김연수",
            role: "CFO",
            title: "재무담당 대표이사",
            source: citation("leader-2"),
          },
          {
            name: "Robin Washington",
            role: "CFO",
            title: "President & Chief Operating and Financial Officer",
            source: citation("leader-3"),
          },
          {
            name: "YoungHyun Jun",
            role: "CEO",
            remit: "DX Division",
            source: citation("leader-1"),
          },
        ],
        speakerId: "leader-3",
      },
      { evidence: [...sources.evidence, ...more], reads: [] },
      [],
      null
    );
    expect(result.participants).toHaveLength(4);
    expect(
      result.participants.find(({ name }) => name === "YoungHyun Jun")?.remit
    ).toBeUndefined();
    expect(result.text).toContain(
      "President & Chief Operating and Financial Officer Robin Washington"
    );
  });

  it("keeps co-CEOs who share one official announcement and selects the exact name", () => {
    const shared: InterviewEvidence = {
      evidenceId: "shared",
      kind: "leadership",
      url: profile,
      label: "경영진 인사",
      excerpt:
        "Min Lee leads the Product Division and Ria Park leads the Operations Division. Both serve as Chief Executive Officers.",
    };
    const result = renderInterview(
      {
        ...statement,
        speakerId: "Ria Park",
        participants: [
          {
            name: "Min Lee",
            role: "CEO",
            remit: "Product Division",
            source: citation("shared"),
          },
          {
            name: "Ria Park",
            role: "CEO",
            remit: "Operations Division",
            source: citation("shared"),
          },
        ],
      },
      { reads: [], evidence: [shared, ...evidence] },
      [],
      null,
      true
    );
    expect(result.participants.map(({ id }) => id)).toEqual([
      "min lee",
      "ria park",
    ]);
    expect(result.speaker).toBe("ria park");
  });
});

it("checks the main agent's final numbers and links against the accepted notes", () => {
  const receipt = {
    kind: "management-interview" as const,
    phase: "evidence" as const,
    text: "자사주 3,100만 주를 매입했습니다.",
    references: [{ url: filing, excerpt: disclosed }],
  };
  expect(() => {
    checkInterviewMessage(
      receipt,
      ["자사주 매입 규모는 31 million주였습니다."],
      [filing]
    );
  }).not.toThrow();
  expect(() => {
    checkInterviewMessage(
      receipt,
      ["자사주 77 million주를 매입했습니다."],
      [filing]
    );
  }).toThrow(/figures/u);
  expect(() => {
    checkInterviewMessage(receipt, ["자사주를 매입했습니다."], [profile]);
  }).toThrow(/URLs/u);
});

it("requires an evidence-based perspective when the answer covers several disclosures, and honors the shareholder's explicit format", () => {
  const receipt = {
    kind: "management-interview" as const,
    phase: "evidence" as const,
    text: "제조는 빨라졌고 출고 주기는 같습니다.",
    references: [
      { url: filing, excerpt: "Assembly times improved." },
      { url: filing, excerpt: "Goods ship once a week." },
    ],
  };
  const schema = interviewMessageSchemaFor(receipt);
  const plain = { text: "주 단위로 출고합니다.", followUp: null };
  expect(schema.safeParse({ ...plain, perspective: "fact_only" }).success).toBe(
    false
  );
  const requested = schema.parse({
    ...plain,
    perspective: { requestedFormat: "사실만" },
  });
  expect(
    composeInterviewMessage(receipt, requested, [
      "출고에 대한 사실만 알려주세요.",
    ])
  ).toEqual(plain);
  expect(() =>
    composeInterviewMessage(receipt, requested, ["납기가 왜 그대로인가요?"])
  ).toThrow("format restriction");
});
