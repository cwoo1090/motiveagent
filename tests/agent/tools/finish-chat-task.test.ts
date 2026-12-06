import type { JsonValue, SessionView } from "eve/events";
import { viewOf } from "@tests/helpers/session-view";
import { evidenceRefPrefix } from "@agent/lib/evidence-references";
import * as originals from "@agent/lib/python-analysis/call-outputs";
import type * as EveTools from "eve/tools";
import type { ToolContext } from "eve/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { chatTaskResultBubbles } from "@shared/chat/deliveries";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("eve/tools", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveTools>())
);

import * as chartDelivery from "@agent/lib/market-quotes/chart-delivery";
import finishTools, {
  chatTaskReplySchema,
} from "@agent/tools/finish-chat-task";

const chartId = "00000000-0000-4000-8000-000000000002";
afterEach(() => vi.restoreAllMocks());

async function resolveFinish(
  attributes: Record<string, string>,
  view?: SessionView
) {
  const worker = {
    authenticator: "chat-task-worker",
    principalType: "user",
    principalId: "user-1",
    attributes,
  };
  const context = dynamicContextFor({
    auth: { current: worker, initiator: worker },
    ...(view && { view }),
  });
  return dynamicTool(
    await evaluateDynamic(finishTools, context),
    "finish-chat-task"
  );
}

describe("finish-chat-task", () => {
  it("keeps the normal reply contract when the handoff omits comparison mode", async () => {
    const tool = await resolveFinish({});
    expect(tool.outputSchema).toBe(chatTaskReplySchema);
    expect(tool.endsTurn).toBe(true);
  });

  it("publishes the original source as its own bubble for a short written answer", async () => {
    const tool = await resolveFinish({});
    const answer = "Revenue rose 12%.";
    const result = chatTaskReplySchema.parse(
      await tool.execute(
        {
          answer,
          followUp: null,
          keySources: ["https://example.org/q(1)", "https://example.org/q2"],
        },
        toolContextFor()
      )
    );
    expect(chatTaskResultBubbles(result.answer)).toEqual([
      answer,
      "https://example.org/q(1)",
      "https://example.org/q2",
    ]);
    expect(
      chatTaskResultBubbles(
        `${answer}\n\n**Key sources**\n\n- [Issuer release](https://example.org/q%281%29)`
      )
    ).toEqual([answer, "https://example.org/q%281%29"]);
  });

  it("verifies the chart before accepting a worker attachment", async () => {
    const tool = await resolveFinish({});
    const input = { answer: "기준선을 웃돌았어요.", followUp: null, chartId };
    const ctx = toolContextFor();
    const verify = vi
      .spyOn(chartDelivery, "assertCreatedPriceChart")
      .mockImplementationOnce(() => {
        throw new Error("Chart belongs to another request");
      })
      .mockReturnValueOnce(undefined);
    expect(() => tool.execute(input, ctx)).toThrow(/another request/u);
    expect(await tool.execute(input, ctx)).toEqual(input);
    expect(verify).toHaveBeenCalledWith(chartId, ctx);
  });

  it("composes a cited comparison in the original answer format", async () => {
    const tool = await resolveFinish({ sourceComparison: "true" });
    const input = {
      takeaway: "Revenue grew in both quarters.",
      rows: [
        {
          label: "Company [A], Q1",
          value: "+12% YoY",
          source: "https://example.org/q(1)",
        },
        {
          label: "Company A, Q2",
          value: "+8% YoY",
          driver: "Renewals increased.",
          source: "https://example.org/q2",
          driverSource: "https://example.org/remarks",
        },
      ],
      followUp: null,
    };
    const verify = vi
      .spyOn(chartDelivery, "assertCreatedPriceChart")
      .mockReturnValue(undefined);
    const ctx = toolContextFor();
    const result = await tool.execute({ ...input, chartId }, ctx);
    expect(verify).toHaveBeenCalledWith(chartId, ctx);
    expect(result).toEqual({
      chartId,
      answer:
        "Revenue grew in both quarters.\n\n- [Company \\[A\\], Q1](https://example.org/q%281%29) · +12% YoY\n- [Company A, Q2](https://example.org/q2) · +8% YoY · [Renewals increased.](https://example.org/remarks)",
      followUp: null,
    });
    expect(tool.endsTurn).toBe(true);
  });

  it("accepts a verification gap and rejects a missing comparison or non-HTTPS source", async () => {
    const tool = await resolveFinish({ sourceComparison: "true" });
    const schema = tool.inputSchema;
    if (!(schema instanceof z.ZodType))
      throw new Error("Missing comparison input schema.");
    const gap = {
      takeaway: "The periods cannot be compared.",
      rows: [],
      gap: "The issuer has not reported either figure.",
      followUp: null,
    };
    expect(schema.safeParse(gap).success).toBe(true);
    expect(await tool.execute(gap, toolContextFor())).toEqual({
      answer: gap.takeaway + "\n\n" + gap.gap,
      followUp: null,
    });
    expect(schema.safeParse({ ...gap, gap: undefined }).success).toBe(false);
    expect(
      schema.safeParse({
        ...gap,
        rows: [{ label: "A, Q1", value: "3", source: "javascript:alert(1)" }],
      }).success
    ).toBe(false);
  });
});

describe("scoped comparison submission", () => {
  const scope = {
    subjects: [
      { subject: "NVIDIA", periods: ["Q-1", "Q-0"] },
      { subject: "AMD", periods: ["Q-1", "Q-0"] },
    ],
    includeDrivers: true,
  };
  it("binds a unique search-and-read to the actual filing, input and winning revision", async () => {
    const receiptId = "20261130000213";
    const url = `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${receiptId}`;
    const passage = "당기계약 500억원";
    const attrs = {
      chatTaskId: "t",
      chatTaskRevision: "2",
      sourceComparison: "true",
      comparisonScope: JSON.stringify({
        subjects: [{ subject: "합성", periods: ["2026-Q3"] }],
        includeDrivers: false,
      }),
    };
    const doc = {
      receiptId,
      url,
      documentUrl: url,
      retrievedAt: "2026-12-01T00:00:00Z",
      source: "opendart",
      passages: [passage],
      truncated: false,
      fetchScope: { taskId: "t", revision: "2" },
    };
    const response = {
      status: "ok",
      page: 1,
      totalPages: 1,
      totalCount: 1,
      nextPage: null,
      items: [{ receiptId, url }],
      document: doc,
    };
    const submission = {
      rows: [
        {
          slotId: "1.1",
          period: "2026-Q3",
          figures: [
            {
              metric: "계약",
              amount: "500억원",
              source: { url, quote: passage },
            },
          ],
        },
      ],
      gaps: [],
      followUp: null,
    };
    const runId = "model";
    const turnId = "turn-1";
    const callId = "search";
    function committedCall(input: JsonValue, output?: JsonValue) {
      return viewOf([
        [
          { type: "model.requested", data: { runId, owner: { turnId } } },
          {
            type: "call.requested",
            scope: { turnId, runId },
            data: {
              callId,
              owner: { runId },
              capability: { kind: "tool", name: "search_filings" },
              input,
            },
          },
          {
            type: "call.settled",
            scope: { turnId, runId },
            data: { callId, outcome: "completed", output },
          },
        ],
      ]);
    }
    const focused = { readFocus: "계약" };
    const valid = await resolveFinish(attrs, committedCall(focused, response));
    const workerContext = (revision: string) =>
      toolContextFor({
        auth: {
          current: {
            authenticator: "chat-task-worker",
            principalType: "user",
            principalId: "user-1",
            attributes: { ...attrs, chatTaskRevision: revision },
          },
          initiator: null,
        },
      });
    const answer = chatTaskReplySchema.parse(
      await valid.execute(submission, workerContext("2"))
    );
    expect(answer.answer).toContain("500억원");

    const prefix = evidenceRefPrefix("test-session", callId);
    const withRef = await resolveFinish(
      attrs,
      committedCall(focused, {
        ...response,
        document: { ...doc, evidence: { prefix, groups: [[passage]] } },
      })
    );
    const ctx = workerContext("2");
    const current = {
      ...ctx,
      session: { ...ctx.session, turn: { ...ctx.session.turn, id: turnId } },
    };
    const submit = (ref: string, amount: string) =>
      withRef.execute(
        {
          ...submission,
          rows: [
            {
              slotId: "1.1",
              period: "2026-Q3",
              figures: [{ metric: "계약", amount, source: { ref } }],
            },
          ],
        },
        current
      );
    await expect(submit(prefix + "1", "500억원")).resolves.toEqual(answer);
    await expect(submit(prefix + "1", "50억")).rejects.toThrow(
      /signed amount/u
    );
    await expect(submit(prefix + "2", "500억원")).rejects.toThrow(/ref/u);

    const longPassage =
      "한국어로 작성된 사업보고서 설명입니다. ".repeat(55) +
      "매출 500억원, 비용 450억원, 영업이익 50억원.";
    const withLongRef = await resolveFinish(
      attrs,
      committedCall(focused, {
        ...response,
        document: {
          ...doc,
          passages: [longPassage],
          evidence: { prefix, groups: [[longPassage]] },
        },
      })
    );
    const source = { ref: prefix + "1" };
    const longSubmission = {
      ...submission,
      rows: [
        {
          slotId: "1.1",
          period: "2026-Q3",
          figures: [
            { metric: "매출", amount: "500억원", source },
            { metric: "비용", amount: "450억원", source },
            { metric: "영업이익", amount: "50억원", source },
          ],
        },
      ],
    };
    if (!(withLongRef.inputSchema instanceof z.ZodType))
      throw new Error("Missing input schema");
    const invalidCitation = (invalid: Record<string, string>) => ({
      ...submission,
      rows: [
        {
          slotId: "1.1",
          period: "2026-Q3",
          figures: [{ metric: "매출", amount: "500억원", source: invalid }],
        },
      ],
    });
    expect(
      withLongRef.inputSchema.safeParse(
        invalidCitation({ ref: prefix + "1", url, quote: passage })
      ).success
    ).toBe(false);
    expect(
      withLongRef.inputSchema.safeParse(
        invalidCitation({ ref: "fabricated-id" })
      ).success
    ).toBe(false);
    expect(
      withLongRef.inputSchema.safeParse(invalidCitation({ url })).success
    ).toBe(false);

    const multi = chatTaskReplySchema.parse(
      await withLongRef.execute(longSubmission, current)
    );
    expect(multi.answer).toContain(`[비용](${url}) 450억원`);
    expect(multi.answer.length).toBeLessThan(1000);

    // Older search-and-read outputs can be large and have no issued refs.
    // Their literal citation still resolves from the winning committed call.
    const offloaded = await resolveFinish(attrs, committedCall(focused));
    const loader = vi.spyOn(originals, "readReferencedOutputs");
    loader.mockResolvedValueOnce(new Map([[callId, response]]));
    await expect(offloaded.execute(submission, current)).resolves.toEqual(
      answer
    );
    expect(loader).toHaveBeenCalledOnce();
    loader.mockResolvedValueOnce(
      new Map([
        [
          callId,
          {
            ...response,
            document: { ...doc, fetchScope: { taskId: "t", revision: "1" } },
          },
        ],
      ])
    );
    await expect(offloaded.execute(submission, current)).rejects.toThrow(
      /original read/u
    );
    loader.mockRestore();

    expect(() => valid.execute(submission, workerContext("3"))).toThrow(
      "actually read"
    );
    const invalid = await Promise.all(
      [
        committedCall({}, response),
        committedCall(focused, { ...response, totalCount: 2 }),
        committedCall(focused, {
          ...response,
          document: { ...doc, fetchScope: { taskId: "t", revision: "1" } },
        }),
        committedCall(focused, {
          ...response,
          items: [{ receiptId: "20261130000215", url }],
        }),
        committedCall(focused, { ...response, document: null }),
      ].map((view) => resolveFinish(attrs, view))
    );
    for (const tool of invalid)
      expect(() => tool.execute(submission, workerContext("2"))).toThrow(
        "actually read"
      );
  });

  const attribution =
    "Server revenue growth was driven by demand for Blackwell Ultra.";
  const commentary = "https://issuer.example/cfo-q2";
  function report(
    slotId: string,
    period: string,
    sourceId: string,
    amount: string
  ) {
    const source = {
      url: `https://issuer.example/${sourceId}`,
      quote: `Data Center revenue grew ${amount} year over year.`,
    };
    const figure = { metric: "전년 대비", amount, source };
    return {
      slotId,
      period,
      figures: [figure] as const,
      driver:
        slotId === "1.1"
          ? {
              text: "Blackwell Ultra 수요",
              source: { url: commentary, quote: attribution },
            }
          : undefined,
      driverGap:
        slotId === "1.1"
          ? undefined
          : "회사 발표에서 별도의 원인을 확인하지 못했습니다.",
    };
  }
  const rows = [
    report("1.1", "2027-Q2", "nvda-q2", "117%"),
    report("1.2", "2027-Q3", "nvda-q3", "110%"),
    report("2.1", "2026-Q2", "amd-q2", "107%"),
    report("2.2", "2026-Q3", "amd-q3", "97%"),
  ] as const;
  const input = {
    takeaway: "두 회사 모두 성장률이 낮아졌습니다.",
    rows,
    gaps: [],
    followUp: null,
  };
  const messages: ToolContext["messages"] = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolName: "exa_search",
          toolCallId: "search",
          output: {
            type: "json",
            value: {
              status: "completed",
              results: [
                ...rows.map((row) => ({
                  url: row.figures[0].source.url,
                  excerpt: row.figures[0].source.quote,
                })),
                {
                  url: commentary,
                  excerpt: attribution + " Operating loss was ($5,855).",
                },
              ],
            },
          },
        },
      ],
    },
  ];
  const context = { ...toolContextFor(), messages };
  const strictFinish = () =>
    resolveFinish({
      sourceComparison: "true",
      comparisonScope: JSON.stringify(scope),
    });

  it("delivers all required periods and links figures and attribution to observed passages", async () => {
    const finish = await strictFinish();
    const verify = vi
      .spyOn(chartDelivery, "assertCreatedPriceChart")
      .mockReturnValue(undefined);
    const result = chatTaskReplySchema.parse(
      await finish.execute({ ...input, chartId }, context)
    );
    expect(verify).toHaveBeenCalledWith(chartId, context);
    expect(result.chartId).toBe(chartId);
    expect(result.answer).toContain("NVIDIA 2027-Q2");
    expect(result.answer).toContain("AMD 2026-Q2");
    expect(result.answer).toContain("issuer.example/nvda-q2#:~:text=Data");
    expect(result.answer).toContain("issuer.example/cfo-q2#:~:text=Server");
    expect(result.answer).toContain("117%");
    expect(result.answer).toContain("회사 발표에서 별도의 원인을");
  });

  it("returns the missing slot on a partial submission, and accepts an explicit cell gap", async () => {
    const finish = await strictFinish();
    const partial = { ...input, rows: rows.slice(0, 3) };
    expect(() => finish.execute(partial, context)).toThrow(/2\.2/u);
    const result = chatTaskReplySchema.parse(
      await finish.execute(
        {
          ...partial,
          gaps: [{ slotId: "2.2", reason: "해당 분기 수치 미공개" }],
        },
        context
      )
    );
    expect(result.answer).toContain("해당 분기 수치 미공개");
    expect(() =>
      finish.execute({ ...input, rows: [...partial.rows, rows[0]] }, context)
    ).toThrow(/slot|period/iu);
    expect(() =>
      finish.execute(
        {
          ...input,
          rows: [...partial.rows, { ...rows[3], period: "Q2 FY26" }],
        },
        context
      )
    ).toThrow(/slot|period/iu);
  });

  it("shows each gap and suppresses an unsupported takeaway when no figures were verified", async () => {
    const finish = await strictFinish();
    const gaps = rows.map(({ slotId }) => ({
      slotId,
      reason: "해당 공시를 확인하지 못했습니다.",
    }));
    const result = chatTaskReplySchema.parse(
      await finish.execute({ ...input, rows: [], gaps }, context)
    );
    expect(result.answer).not.toContain(input.takeaway);
    expect(result.answer.match(/해당 공시/gu)).toHaveLength(4);
  });

  it.each([false, true])(
    "delivers the worker's prose before the verified citations (existing rate-change scope=%s)",
    async (legacyScope) => {
      const finish = await resolveFinish({
        comparisonScope: JSON.stringify(
          legacyScope
            ? { ...scope, percentagePointMetric: "전년 대비 성장률" }
            : scope
        ),
      });
      const takeaway =
        "엔비디아 데이터센터 매출 성장률은 전 분기보다 **7%p** 낮아졌어요.\n\nAMD도 107%에서 97%로 10%p 내려갔어요.";
      const fields = { ...input, takeaway };
      const schema = finish.inputSchema;
      if (!(schema instanceof z.ZodType))
        throw new Error("Missing scoped schema");
      expect(schema.safeParse(fields).success).toBe(true);
      const result = chatTaskReplySchema.parse(
        await finish.execute(fields, context)
      );
      expect(result.answer.startsWith(`${takeaway}\n\n- `)).toBe(true);
      expect(result.answer).toContain("issuer.example/nvda-q3#:~:text=");
      expect(result.answer).toContain("issuer.example/amd-q3#:~:text=");
    }
  );

  it("offers only figures and omits unrequested drivers on a figures-only comparison", async () => {
    const tool = await resolveFinish({
      sourceComparison: "true",
      comparisonScope: JSON.stringify({ ...scope, includeDrivers: false }),
    });
    const schema = tool.inputSchema;
    if (!(schema instanceof z.ZodType))
      throw new Error("Missing scoped schema");
    const figuresOnly = rows.map(({ slotId, period, figures }) => ({
      slotId,
      period,
      figures,
    }));
    const fields = { rows: figuresOnly, gaps: [], followUp: null };
    expect(schema.safeParse(fields).success).toBe(true);
    expect(schema.safeParse(input).success).toBe(false);
    const result = chatTaskReplySchema.parse(
      await tool.execute(fields, context)
    );
    expect(result.answer).toMatch(/^- /u);
    expect(result.answer).toContain("117%");
    expect(result.answer).not.toContain("Blackwell Ultra 수요");
    expect(result.answer).not.toContain("회사 발표에서 별도의 원인을");
  });

  it("requires each requested driver to have supporting evidence or an explicit limit", async () => {
    const finish = await strictFinish();
    const first = rows[0];
    const other = rows.slice(1);
    expect(() =>
      finish.execute(
        { ...input, rows: [{ ...first, driver: undefined }, ...other] },
        context
      )
    ).toThrow(/driverGap/u);
    const driver = {
      text: "A product launch caused growth.",
      source: { url: commentary, quote: "Sales grew because of the launch." },
    };
    expect(() =>
      finish.execute(
        { ...input, rows: [{ ...first, driver }, ...other] },
        context
      )
    ).toThrow(/Slot 1\.1, driver/u);
    const wrongPage = {
      ...driver,
      source: { url: first.figures[0].source.url, quote: attribution },
    };
    expect(() =>
      finish.execute(
        { ...input, rows: [{ ...first, driver: wrongPage }, ...other] },
        context
      )
    ).toThrow(/driver/u);
  });

  it.each([
    ["$107.6 billion", "$107.6", "Quarterly revenue was $107.6 billion."],
    ["3.4M", "3.4", "Quarterly shipments reached 3.4M units."],
    ["4.8조 원", "4.8", "매출은 4.8조 원이었다."],
  ])(
    "keeps the reported magnitude of %s even across the citation boundary",
    async (amount, clipped, whole) => {
      const tool = await strictFinish();
      const observed = {
        url: "https://issuer.example/scale",
        quote: whole,
      };
      const ctx = {
        ...context,
        messages: [
          ...messages,
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolName: "web_fetch",
                toolCallId: "scale",
                output: {
                  type: "json",
                  value: {
                    url: observed.url,
                    excerpts: [
                      whole,
                      "Amounts in billions of dollars: 107.6 versus 80.0.",
                    ],
                  },
                },
              },
            ],
          },
        ] satisfies ToolContext["messages"],
      };
      const row = rows[0];
      const submit = (value: string, quote: string) =>
        tool.execute(
          {
            ...input,
            rows: [
              {
                ...row,
                figures: [
                  {
                    metric: "매출",
                    amount: value,
                    source: { url: observed.url, quote },
                  },
                ],
              },
              ...rows.slice(1),
            ],
          },
          ctx
        );
      expect(() => submit(clipped, whole)).toThrow(/signed amount/u);
      expect(() =>
        submit(clipped, whole.slice(0, whole.indexOf(amount) + clipped.length))
      ).toThrow(/actually read|signed amount/u);
      expect(
        chatTaskReplySchema.parse(await submit(amount, whole)).answer
      ).toContain(amount);
      expect(
        chatTaskReplySchema.parse(
          await submit(
            "107.6",
            "Amounts in billions of dollars: 107.6 versus 80.0."
          )
        ).answer
      ).toContain("107.6");
    }
  );

  it("rejects a valid figure cited to an unseen document, inflated values, substrings and lost signs", async () => {
    const finish = await strictFinish();
    const first = rows[0];
    const figure = first.figures[0];
    const submitFigure = (value: typeof figure) =>
      finish.execute(
        { ...input, rows: [{ ...first, figures: [value] }, ...rows.slice(1)] },
        context
      );
    expect(() =>
      submitFigure({
        ...figure,
        source: { ...figure.source, url: "https://unseen.example/report" },
      })
    ).toThrow(/actually read/u);
    expect(() => submitFigure({ ...figure, amount: "900%" })).toThrow(
      /signed amount/u
    );
    expect(() => submitFigure({ ...figure, amount: "17%" })).toThrow(
      /signed amount/u
    );
    const loss = {
      metric: "영업손실",
      amount: "5,855",
      source: { url: commentary, quote: "Operating loss was ($5,855)." },
    };
    expect(() => submitFigure(loss)).toThrow(/signed amount/u);
    expect(
      chatTaskReplySchema.parse(
        await submitFigure({ ...loss, amount: "($5,855)" })
      ).answer
    ).toContain("($5,855)");
  });
});
