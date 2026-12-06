import type { JsonObject } from "eve/events";
import type * as EveTools from "eve/tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { readMarketCandles } from "@agent/lib/market-quotes/candles";
import { recordCreatedPriceChart } from "@agent/lib/market-quotes/chart-delivery";
import { saveWorkspacePriceChart } from "@db/services/price-charts";
import { indicatorType } from "@shared/telegram-chart/indicator-requests";
import { investorFlowSource } from "@shared/telegram-chart/investor-flow";
import { viewOf } from "@tests/helpers/session-view";
import {
  buildChartSnapshot,
  chartSnapshot,
} from "@shared/telegram-chart/contract";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock("@shared/environment", () => ({
  env: {
    MARKET_QUOTE_GATEWAY_URL: "https://quotes.example.test",
    MARKET_QUOTE_GATEWAY_TOKEN: "test-token",
    MARKET_QUOTE_CLIENT_ID: "test-id",
    MARKET_QUOTE_CLIENT_SECRET: "test-secret",
  },
}));
vi.mock(import("@db/services/price-charts"), () => ({
  saveWorkspacePriceChart: vi.fn<typeof saveWorkspacePriceChart>(),
}));
vi.mock(import("@agent/lib/market-quotes/chart-delivery"), () => ({
  recordCreatedPriceChart: vi.fn<typeof recordCreatedPriceChart>(),
}));
import dynamicChart from "@agent/tools/create_price_chart";

const id = "ae94ee1e-71db-46f3-9572-c9ec00b0ca93";
const upstream = vi.fn<typeof fetch>();
const webUser = {
  principalId: "test-user",
  principalType: "user" as const,
  authenticator: "authjs",
  attributes: { workspaceId: "test-workspace" },
};
const webContext = dynamicContextFor({
  auth: { current: webUser, initiator: webUser },
  channel: { kind: "channel:eve", metadata: {} },
});
const input = {
  query: "삼성전자",
  interval: "1d" as const,
  period: { kind: "latest" as const, count: 60 },
};

function sessions(first: number, count: number, currency: string) {
  return Array.from({ length: count }, (_, index) => {
    const day = first + index;
    return {
      timestamp: new Date(Date.UTC(2026, 0, day)).toISOString(),
      openPrice: String(9000 + day),
      highPrice: String(9001 + day),
      lowPrice: String(8999 + day),
      closePrice: String(9000 + day),
      currency,
      volume: String(10000 + day),
    };
  });
}

function candlesResponse(candles: ReturnType<typeof sessions>) {
  return Response.json({ result: { candles, nextBefore: null } });
}

async function chartTool(context = webContext) {
  const group = await evaluateDynamic(dynamicChart, context);
  const definition = dynamicTool(group, "create_price_chart");
  const { inputSchema } = definition;
  if (!(inputSchema instanceof z.ZodType))
    throw new Error("Expected a typed chart tool.");
  const execute = (args: JsonObject) =>
    definition.execute(
      inputSchema.parse(args),
      toolContextFor({
        auth: context.session.auth,
        sessionId: context.session.id,
        channel: context.channel,
      })
    );
  return { definition, inputSchema, execute };
}

function withLookups(name: string, outputs: JsonObject[]) {
  const scope = { turnId: "test-turn", runId: "run-1" };
  return {
    ...webContext,
    turn: { id: scope.turnId, status: "running" as const, input: [] },
    view: viewOf([
      [
        {
          type: "model.requested",
          data: { runId: scope.runId, owner: { turnId: scope.turnId } },
        },
        ...outputs.flatMap((output, index) => {
          const callId = `lookup-${String(index)}`;
          return [
            {
              type: "call.requested" as const,
              scope,
              data: {
                callId,
                owner: { runId: scope.runId },
                capability: { kind: "tool" as const, name },
                input: {},
              },
            },
            {
              type: "call.settled" as const,
              scope,
              data: { callId, outcome: "completed" as const, output },
            },
          ];
        }),
      ],
    ]),
  };
}

beforeEach(() => {
  vi.stubGlobal("fetch", upstream);
  upstream.mockReset();
  vi.mocked(saveWorkspacePriceChart).mockReset().mockResolvedValue(id);
  vi.mocked(recordCreatedPriceChart).mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("create_price_chart", () => {
  it.each([
    ["삼성전자", "KRW", "ko", "005930"],
    ["NVDA", "USD", "en", "NVDA"],
  ])(
    "delivers the complete visible chart for %s without a synthesis round",
    async (query, currency, reply_language, symbol) => {
      const { execute, definition } = await chartTool();
      upstream.mockImplementation(async () =>
        candlesResponse(sessions(1, 12, currency))
      );
      const result = await execute({
        query,
        interval: "1d",
        period: { kind: "latest", count: 3 },
        reply_language,
      });
      expect(result).toMatchObject({
        status: "chart_ready",
        id,
        delivery: "chart_only",
      });
      expect(z.object({ text: z.string() }).parse(result).text).toContain(
        symbol
      );
      if (!(definition.endsTurn instanceof Function))
        throw new Error("Expected conditional chart delivery");
      expect(await definition.endsTurn(result, { toolCallCount: 1 })).toBe(
        true
      );
      expect(await definition.endsTurn(result, { toolCallCount: 2 })).toBe(
        false
      );
    }
  );

  it("publishes the ready chart while leaving the turn open for commentary", async () => {
    upstream.mockImplementation(async () =>
      candlesResponse(sessions(1, 12, "KRW"))
    );
    const { execute, definition } = await chartTool();
    const result = await execute({
      query: "삼성전자",
      interval: "1d",
      period: { kind: "latest", count: 3 },
      showWhileWorking: true,
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      id,
      delivery: "chart_first",
      evidence: { count: 3 },
    });
    if (!(definition.endsTurn instanceof Function))
      throw new Error("Expected conditional chart delivery");
    expect(await definition.endsTurn(result, { toolCallCount: 1 })).toBe(false);
  });

  it("keeps synthesis for a partial visible range, missing layer, or omitted delivery opt-in", async () => {
    upstream.mockImplementation(async () =>
      candlesResponse(sessions(1, 8, "KRW"))
    );
    const { execute } = await chartTool();
    const args = {
      query: "삼성전자",
      interval: "1d",
      period: { kind: "latest", count: 3 },
    };
    for (const result of await Promise.all([
      execute(args),
      execute({
        ...args,
        reply_language: "ko",
        period: { kind: "latest", count: 60 },
      }),
      execute({
        ...args,
        reply_language: "ko",
        includeSectorPerformance: true,
      }),
      execute({ ...args, reply_language: "ko", movingAverages: [40] }),
    ])) {
      expect(result).toMatchObject({ status: "chart_ready" });
      expect(result).not.toHaveProperty("delivery");
    }
  });

  it("uses the same W turning points for the answer and the WebChat chart", async () => {
    const closes = [
      112, 110, 107, 100, 104, 108, 110, 106, 104, 101, 105, 108, 112, 114,
    ];
    const bars = sessions(1, closes.length, "KRW").map((bar, i) => {
      const close = closes[i] ?? 0;
      return Object.assign(bar, {
        openPrice: String(close),
        highPrice: String(close + 0.4),
        lowPrice: String(close - 0.4),
        closePrice: String(close),
      });
    });
    upstream.mockResolvedValueOnce(candlesResponse(bars));
    const tool = await chartTool();
    const result = await tool.execute({
      ...input,
      patterns: [{ type: "double_bottom" }],
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        patterns: [
          {
            type: "double_bottom",
            status: "confirmed",
            confirmedOnBar: { bar: 12 },
            level: { value: 110.4 },
          },
        ],
      },
    });
    expect(vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1]).toMatchObject(
      {
        annotations: [
          { id: "double_bottom", status: "confirmed", knownAtBar: 12 },
        ],
      }
    );
  });

  it("draws a period's highest-volume day on its candle and dates the ranking to the end of the period", async () => {
    const bars = sessions(1, 6, "KRW");
    const peak = bars[1];
    if (!peak) throw new Error("Missing volume peak fixture");
    peak.volume = "99999";
    upstream.mockResolvedValueOnce(candlesResponse(bars));
    const tool = await chartTool();
    const result = await tool.execute({
      ...input,
      showVolume: true,
      evaluatedAt: "2026-01-06",
      marks: [
        {
          kind: "point",
          label: "구간 최대 거래량",
          anchors: [{ at: "2026-01-02", field: "close" }],
        },
      ],
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        marks: [
          {
            evaluatedAt: "2026-01-06T00:00:00.000Z",
            points: [{ at: "2026-01-02T00:00:00.000Z" }],
          },
        ],
      },
    });
    expect(vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1]).toMatchObject(
      {
        showVolume: true,
        annotations: [
          {
            knownAtBar: 5,
            marks: [{ kind: "point", anchor: { bar: 1, field: "close" } }],
          },
        ],
      }
    );
  });

  it("binds direct study marks to the requested variant and reports a missing component", async () => {
    const tool = await chartTool();
    upstream.mockResolvedValueOnce(candlesResponse(sessions(1, 10, "KRW")));
    const result = await tool.execute({
      ...input,
      indicators: ["rsi(period=3)", "rsi(period=7)"],
      marks: [
        {
          study: 1,
          kind: "path",
          label: "RSI 7 추이",
          anchors: [
            { at: "2026-01-09", series: "rsi" },
            { at: "2026-01-10", series: "rsi" },
          ],
        },
        {
          study: 0,
          kind: "point",
          label: "지표 관측",
          anchors: [{ at: "2026-01-10", series: "signal" }],
        },
      ],
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        indicators: [
          { study: 0, parameters: { period: 3 } },
          { study: 1, parameters: { period: 7 } },
        ],
        marks: [
          {
            study: 1,
            status: "annotated",
            points: [
              { series: "rsi", value: 100 },
              { series: "rsi", value: 100 },
            ],
          },
          {
            study: 0,
            status: "unavailable",
            reason: "no_plotted_value_at_bar",
          },
        ],
      },
    });
    expect(
      vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1].annotations
    ).toMatchObject([
      {
        study: 1,
        marks: [
          {
            kind: "path",
            anchors: [
              { bar: 8, series: "rsi" },
              { bar: 9, series: "rsi" },
            ],
          },
        ],
      },
    ]);
  });

  it("anchors observations to actual market dates and keeps a chart with a missing mark", async () => {
    upstream.mockResolvedValueOnce(candlesResponse(sessions(1, 6, "KRW")));
    const tool = await chartTool();
    const result = await tool.execute({
      ...input,
      marks: [
        {
          kind: "path",
          label: "저점 비교",
          anchors: [
            { at: "2026-01-02", field: "low" },
            { at: "2026-01-05", field: "low" },
          ],
        },
        {
          kind: "band",
          label: "관찰 구간",
          anchors: [
            { at: "2026-01-02", field: "low" },
            { at: "2026-01-03", field: "high" },
          ],
        },
        {
          kind: "point",
          label: "구간 밖",
          anchors: [{ at: "2025-12-20", field: "low" }],
        },
      ],
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        marks: [
          { status: "annotated", points: [{ value: 9001 }, { value: 9004 }] },
          {
            status: "annotated",
            from: "2026-01-03T00:00:00.000Z",
            through: "2026-01-06T00:00:00.000Z",
          },
          { status: "unavailable", reason: "anchor_outside_visible_bars" },
        ],
      },
    });
    expect(vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1]).toMatchObject(
      {
        annotations: [
          {
            status: "observation",
            knownAtBar: 4,
            marks: [
              {
                kind: "path",
                anchors: [
                  { bar: 1, field: "low" },
                  { bar: 4, field: "low" },
                ],
              },
            ],
          },
          { knownAtBar: 2, marks: [{ kind: "band", fromBar: 2, toBar: 5 }] },
        ],
      }
    );
  });

  it("withholds charts for unauthenticated and cross-channel principals", async () => {
    expect(await evaluateDynamic(dynamicChart, dynamicContextFor())).toBeNull();
    expect(
      await evaluateDynamic(dynamicChart, {
        ...webContext,
        channel: { kind: "channel:telegram", metadata: {} },
      })
    ).toBeNull();
    const scheduled = { ...webUser, authenticator: "scheduled-worker" };
    const interactive = webUser;
    expect(
      await evaluateDynamic(
        dynamicChart,
        dynamicContextFor({
          auth: { current: interactive, initiator: scheduled },
          channel: { kind: "channel:eve", metadata: {} },
        })
      )
    ).toBeNull();
    expect(
      await evaluateDynamic(
        dynamicChart,
        dynamicContextFor({
          auth: { current: interactive, initiator: interactive },
          channel: { kind: "channel:linq", metadata: {} },
        })
      )
    ).toBeNull();
    expect(await chartTool()).toBeDefined();
  });

  it.each([
    ["channel:eve", "authjs"],
    ["channel:eve", "local-dev"],
    ["channel:chat-task", "chat-task-worker"],
  ] as const)(
    "stores %s charts in the authenticated caller's workspace",
    async (kind, authenticator) => {
      const user = {
        principalType: "user",
        principalId: "test-user",
        authenticator,
        attributes: { workspaceId: "test-workspace" },
      };
      const tool = await chartTool(
        dynamicContextFor({
          auth: { current: user, initiator: user },
          channel: { kind, metadata: {} },
        })
      );
      upstream.mockResolvedValueOnce(candlesResponse(sessions(20, 1, "KRW")));
      expect(
        await tool.execute({
          ...input,
          referencePrice: 9000,
        })
      ).toMatchObject({
        status: "chart_ready",
        id,
        evidence: { summary: { lastClose: "9020" } },
      });
      expect(saveWorkspacePriceChart).toHaveBeenCalledWith(
        { userId: "test-user", workspaceId: "test-workspace" },
        expect.objectContaining({
          referencePrice: 9000,
          movingAverages: [],
          showVolume: false,
        })
      );
      // The gateway returned its complete history in fewer than 60 bars.
      expect(upstream).toHaveBeenCalledOnce();
      expect(recordCreatedPriceChart).toHaveBeenCalledWith(
        id,
        expect.anything(),
        expect.any(Boolean)
      );
    }
  );

  it("accepts only one finite positive numeric reference level", async () => {
    const { inputSchema } = await chartTool();
    for (const referencePrice of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "175000",
      { price: 175000, label: "private note" },
    ])
      expect(inputSchema.safeParse({ ...input, referencePrice }).success).toBe(
        false
      );
    expect(
      inputSchema.safeParse({ ...input, referencePrice: 175000 }).success
    ).toBe(true);
  });

  it("advertises dates and study parameters compactly while validating chart requests at admission", async () => {
    const { definition, inputSchema } = await chartTool();
    expect(definition.deferred).not.toBe(true);
    const wire = z.toJSONSchema(inputSchema, { io: "input" });
    const periods = z
      .object({
        properties: z.object({
          period: z.object({
            oneOf: z.array(
              z.object({
                properties: z.object({
                  from: z.record(z.string(), z.unknown()).optional(),
                  through: z.record(z.string(), z.unknown()).optional(),
                }),
              })
            ),
          }),
        }),
      })
      .parse(wire).properties.period.oneOf;
    const studyGuide = z
      .object({
        properties: z.object({
          indicators: z.object({
            items: z.object({ description: z.string() }),
          }),
        }),
      })
      .parse(wire).properties.indicators.items.description;
    for (const name of indicatorType.options)
      expect(studyGuide).toContain(name);
    const range = periods.find((variant) => variant.properties.from);
    expect(range?.properties.from).toEqual({ type: "string", format: "date" });
    expect(range?.properties.through).toEqual({
      type: "string",
      format: "date",
    });
    const args = {
      ...input,
      period: { kind: "dates", from: "2024-02-29", through: "2024-03-01" },
      indicators: ["rsi", "ema(period=224)"],
    };
    expect(inputSchema.safeParse(args).success).toBe(true);
    expect(
      inputSchema.safeParse({
        ...args,
        period: { ...args.period, from: "2025-02-29" },
      }).success
    ).toBe(false);
    expect(
      inputSchema.safeParse({ ...args, indicators: ["ema(foo=224)"] }).success
    ).toBe(false);
    expect(
      inputSchema.safeParse({
        ...args,
        patterns: [{ type: "pullback", tolerancePercent: 7 }],
      }).success
    ).toBe(false);
  });

  it("reuses all verified bars from this turn even when the model only saw a sample; fetches a different interval", async () => {
    upstream.mockResolvedValueOnce(candlesResponse(sessions(20, 59, "KRW")));
    const result = await readMarketCandles(input, new AbortController().signal);
    if (result.status !== "available")
      throw new Error("Expected candle evidence.");
    const scope = { turnId: "test-turn", runId: "run-1" };
    const tool = await chartTool({
      ...webContext,
      turn: { id: scope.turnId, status: "running", input: [] },
      view: viewOf(
        [
          [
            {
              type: "model.requested",
              data: { runId: scope.runId, owner: { turnId: scope.turnId } },
            },
            {
              type: "call.requested",
              scope,
              data: {
                callId: "lookup",
                owner: { runId: scope.runId },
                capability: { kind: "tool", name: "get_market_candles" },
                input,
              },
            },
            {
              type: "call.settled",
              scope,
              data: {
                callId: "lookup",
                outcome: "completed",
                output: { ...result, observedAt: result.lastAt },
              },
            },
          ],
        ],
        // Replaying this event later must preserve its original observation timestamp.
        new Date(Date.parse(result.lastAt) + 86_400_000).toISOString()
      ),
    });
    expect(
      await tool.execute({
        query: "005930",
        interval: "1d",
        indicators: ["rsi"],
      })
    ).toMatchObject({
      status: "chart_ready",
      evidence: {
        latestCandleStatus: "close_unverified",
        indicators: [{ type: "rsi", asOfBarClosed: null }],
      },
    });
    expect(
      vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1].candles
    ).toHaveLength(59);
    expect(upstream).toHaveBeenCalledOnce();
    upstream.mockResolvedValueOnce(candlesResponse(sessions(20, 1, "KRW")));
    expect(
      await tool.execute({ ...input, interval: "1m", movingAverages: [] })
    ).toMatchObject({
      status: "chart_ready",
      evidence: { interval: "1m", count: 1 },
    });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("opens a recent flow chart on the answer's 22 sessions and preserves an explicit chart override", async () => {
    const from = "2026-11-02";
    const through = "2026-12-01";
    const visible = sessions(1, 30, "KRW")
      .map((bar, i) => {
        const date = new Date(Date.parse(from) + i * 86_400_000);
        return Object.assign(bar, { timestamp: date.toISOString() });
      })
      .filter(
        ({ timestamp }) => ![0, 6].includes(new Date(timestamp).getUTCDay())
      );
    const volume = { buyVolume: "4", sellVolume: "2", netBuyVolume: "2" };
    const records = visible.map(({ timestamp }) => ({
      date: timestamp.slice(0, 10),
      updatedAt: timestamp,
      publication: "reported",
      foreigner: volume,
      institution: volume,
    }));
    const flow = {
      status: "available",
      symbol: "005930",
      name: "삼성전자",
      market: "KR",
      unit: "shares",
      timeZone: "Asia/Seoul",
      from,
      through,
      records,
      complete: true,
      source: investorFlowSource,
    };
    const tool = await chartTool(withLookups("get_investor_flow", [flow]));
    const warmup = sessions(1, 1, "KRW");
    upstream
      .mockResolvedValueOnce(candlesResponse([...warmup, ...visible]))
      .mockResolvedValueOnce(candlesResponse(warmup));
    const result = await tool.execute({
      query: "삼성전자",
      interval: "1d",
      investorFlow: ["foreigner"],
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        count: 22,
        from,
        through,
        investorFlow: {
          from,
          through,
          matchedBars: 22,
          totals: { foreigner: { reportedDays: 22, netBuyVolume: "44" } },
        },
      },
    });
    expect(vi.mocked(saveWorkspacePriceChart).mock.lastCall?.[1]).toMatchObject(
      {
        period: { kind: "dates", from, through },
        visibleFrom: visible[0]?.timestamp,
      }
    );
    expect(upstream).toHaveBeenCalledTimes(2);

    const explicit = { kind: "latest", count: 5 };
    const subset = visible.slice(-5);
    upstream
      .mockResolvedValueOnce(candlesResponse(subset))
      .mockResolvedValueOnce(candlesResponse(warmup));
    expect(
      await tool.execute({
        query: "삼성전자",
        interval: "1d",
        period: explicit,
        investorFlow: ["foreigner"],
      })
    ).toMatchObject({
      status: "chart_ready",
      evidence: {
        count: 5,
        investorFlow: {
          totals: { foreigner: { reportedDays: 5, netBuyVolume: "10" } },
        },
      },
    });
    expect(vi.mocked(saveWorkspacePriceChart).mock.lastCall?.[1]).toMatchObject(
      { period: explicit, visibleFrom: subset[0]?.timestamp }
    );
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it("aligns a same-turn investor lookup by Seoul trading day, keeping gaps, provisional readings and true zero", async () => {
    const first = "2026-01-20";
    const last = "2026-01-22";
    const volume = { buyVolume: "10", sellVolume: "10", netBuyVolume: "0" };
    const record = {
      date: first,
      updatedAt: first + "T16:00:00+09:00",
      publication: "partial",
      individual: null,
      foreigner: volume,
      institution: volume,
      otherCorporation: null,
    };
    const flow = {
      status: "available",
      symbol: "005930",
      name: "삼성전자",
      market: "KR",
      unit: "shares",
      timeZone: "Asia/Seoul",
      from: first,
      through: last,
      complete: true,
      source: investorFlowSource,
      records: [
        record,
        {
          ...record,
          date: last,
          updatedAt: last + "T14:00:00+09:00",
          publication: "provisional",
          foreigner: { ...volume, sellVolume: "25", netBuyVolume: "-15" },
        },
      ],
    };
    const tool = await chartTool(withLookups("get_investor_flow", [flow]));
    const bars = sessions(20, 3, "KRW");
    for (const bar of bars) {
      bar.timestamp = new Date(
        Date.parse(bar.timestamp) - 9 * 3_600_000
      ).toISOString();
    }
    upstream.mockResolvedValueOnce(candlesResponse(bars));
    const result = await tool.execute({
      ...input,
      investorFlow: ["foreigner", "individual"],
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        investorFlow: {
          status: "available",
          complete: false,
          matchedBars: 2,
          latest: { foreigner: -15, individual: null },
        },
      },
    });
    expect(upstream).toHaveBeenCalledOnce();
    const saved = vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1];
    if (!saved) throw new Error("Expected chart");
    const persisted = buildChartSnapshot(saved);
    expect(persisted.investorFlow).toMatchObject({
      investors: ["foreigner", "individual"],
      unit: "shares",
      complete: false,
      rows: [
        { date: first, foreigner: 0, individual: null },
        {
          date: last,
          foreigner: -15,
          individual: null,
          publication: "provisional",
          updatedAt: last + "T14:00:00+09:00",
        },
      ],
    });
    const layer = persisted.investorFlow;
    if (!layer) throw new Error("Expected flow data");
    expect(
      chartSnapshot.safeParse({
        ...persisted,
        investorFlow: { ...layer, complete: true },
      }).success
    ).toBe(false);
    expect(
      chartSnapshot.safeParse({
        ...persisted,
        investorFlow: { ...layer, rows: layer.rows.toReversed() },
      }).success
    ).toBe(false);
    expect(
      chartSnapshot.safeParse({
        ...persisted,
        investorFlow: {
          ...layer,
          rows: [{ ...layer.rows[0], date: "2025-01-20" }],
        },
      }).success
    ).toBe(false);
    expect(
      chartSnapshot.safeParse({ ...persisted, interval: "1m" }).success
    ).toBe(false);
  });

  it("extends a same-turn range once and preserves its verified values and empty days", async () => {
    const range = {
      symbol: "005930",
      name: "삼성전자",
      market: "KR",
      unit: "shares",
      timeZone: "Asia/Seoul",
    };
    const volume = { buyVolume: "5", sellVolume: "3", netBuyVolume: "2" };
    const row = {
      date: "2026-01-21",
      updatedAt: "2026-01-21T16:00:00+09:00",
      individual: null,
      foreigner: volume,
      institution: volume,
      publication: "partial",
    };
    const prior = {
      ...range,
      status: "available",
      from: row.date,
      through: row.date,
      complete: true,
      records: [row],
      source: investorFlowSource,
    };
    const empty = {
      ...range,
      status: "no_data",
      from: "2026-01-20",
      through: "2026-01-20",
    };
    const tool = await chartTool(
      withLookups("get_investor_flow", [prior, empty])
    );
    const bars = sessions(20, 3, "KRW");
    upstream.mockResolvedValueOnce(candlesResponse(bars)).mockResolvedValueOnce(
      Response.json({
        result: {
          records: [
            {
              ...row,
              date: "2026-01-22",
              updatedAt: "2026-01-22T16:00:00+09:00",
              foreigner: { ...volume, sellVolume: "9", netBuyVolume: "-4" },
            },
          ],
          nextUntil: null,
        },
      })
    );
    await tool.execute({ ...input, investorFlow: ["foreigner"] });
    const flowUrl = upstream.mock.calls[1]?.[0];
    expect(flowUrl instanceof URL && flowUrl.searchParams.get("count")).toBe(
      "1"
    );
    const stored = vi.mocked(saveWorkspacePriceChart).mock.lastCall?.[1];
    expect(stored?.investorFlow).toMatchObject({
      complete: false,
      rows: [
        { date: "2026-01-21", foreigner: 2 },
        { date: "2026-01-22", foreigner: -4 },
      ],
    });
    upstream.mockResolvedValueOnce(candlesResponse(bars.slice(0, 1)));
    expect(
      await tool.execute({ ...input, investorFlow: ["foreigner"] })
    ).toMatchObject({
      evidence: { investorFlow: { status: "no_data" } },
    });
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("starts requested investor flow while earlier indicator bars are still loading", async () => {
    const tool = await chartTool();
    const warmup = Promise.withResolvers<Response>();
    const warmupStarted = Promise.withResolvers<undefined>();
    upstream
      .mockResolvedValueOnce(candlesResponse(sessions(20, 2, "KRW")))
      .mockImplementationOnce(() => {
        warmupStarted.resolve(undefined);
        return warmup.promise;
      })
      .mockResolvedValueOnce(
        Response.json({ result: { records: [], nextUntil: null } })
      );
    const result = tool.execute({
      ...input,
      period: { kind: "latest", count: 2 },
      investorFlow: ["foreigner"],
    });
    await warmupStarted.promise;
    try {
      const flow = upstream.mock.calls[2]?.[0];
      expect(flow instanceof URL && flow.pathname).toBe(
        "/toss/api/v1/stocks/005930/investor-trading"
      );
    } finally {
      warmup.resolve(candlesResponse([]));
      await result;
    }
  });

  it("fetches requested flow once when needed and keeps a price chart when flow is unavailable", async () => {
    const tool = await chartTool();
    const bars = sessions(20, 1, "KRW");
    const row = {
      date: "2026-01-20",
      updatedAt: "2026-01-20T15:00:00+09:00",
      foreigner: { buyVolume: "5", sellVolume: "3", netBuyVolume: "2" },
      institution: { buyVolume: "3", sellVolume: "5", netBuyVolume: "-2" },
    };
    const response = () =>
      Response.json({ result: { records: [row], nextUntil: null } });
    upstream
      .mockResolvedValueOnce(candlesResponse(bars))
      .mockResolvedValueOnce(response());
    expect(
      await tool.execute({ ...input, investorFlow: ["institution"] })
    ).toMatchObject({
      evidence: {
        investorFlow: {
          status: "available",
          complete: true,
          latest: { institution: -2 },
        },
      },
    });
    const flowUrl = upstream.mock.calls[1]?.[0];
    expect(flowUrl instanceof URL && flowUrl.pathname).toBe(
      "/toss/api/v1/stocks/005930/investor-trading"
    );
    expect(flowUrl instanceof URL && flowUrl.searchParams.get("until")).toBe(
      "2026-01-20"
    );
    upstream
      .mockResolvedValueOnce(candlesResponse(bars))
      .mockResolvedValueOnce(response());
    expect(
      await tool.execute({ ...input, investorFlow: ["individual"] })
    ).toMatchObject({
      status: "chart_ready",
      evidence: {
        investorFlow: {
          status: "no_plottable_readings_for_requested_investors",
        },
      },
    });
    upstream
      .mockResolvedValueOnce(candlesResponse(bars))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(
      await tool.execute({ ...input, investorFlow: ["foreigner"] })
    ).toMatchObject({
      status: "chart_ready",
      evidence: { investorFlow: { status: "unavailable" } },
    });
    upstream.mockResolvedValueOnce(candlesResponse(bars));
    expect(
      await tool.execute({
        ...input,
        interval: "1m",
        investorFlow: ["institution"],
      })
    ).toMatchObject({
      status: "chart_ready",
      evidence: { investorFlow: { status: "requires_kr_stock_daily_bars" } },
    });
    expect(upstream).toHaveBeenCalledTimes(7);
    for (const [, snapshot] of vi
      .mocked(saveWorkspacePriceChart)
      .mock.calls.slice(1)) {
      expect(snapshot).not.toHaveProperty("investorFlow");
    }
  });

  const fetchedAt = "2026-01-24T12:00:00+09:00"; // Saturday in Seoul.
  const receipt = {
    status: "available",
    sector: {
      sectorId: "KR_1",
      name: "반도체",
      depth: 1,
      parentSectorId: "KR",
    },
    stock: { symbol: "005930", name: "삼성전자", market: "KR" },
    market: "KR",
    period: "1mo",
    changePercent: 1.79,
    asOf: null,
    fetchedAt,
    source: {
      title: "토스증권",
      url: "https://openapi.tossinvest.com/api/v1/sectors/KR_1?marketCountry=KR",
    },
  };
  it.each([
    [[receipt], 20, "available"],
    [
      [{ ...receipt, stock: null }],
      20,
      "requires_same_turn_stock_sector_result",
    ],
    [
      [{ ...receipt, stock: { ...receipt.stock, symbol: "000660" } }],
      20,
      "requires_same_turn_stock_sector_result",
    ],
    [[receipt, { ...receipt, period: "1w" }], 20, "ambiguous_sector_result"],
    [[receipt], 23, "available"], // Friday close before a Saturday lookup.
    [[receipt], 12, "historical_range_unsupported"],
    [[receipt], 25, "historical_range_unsupported"],
  ] as const)(
    "checks sector membership, period and date for chart attachment (%#)",
    async (outputs, day, expected) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(fetchedAt));
      try {
        const tool = await chartTool(
          withLookups("get_sector_performance", [...outputs])
        );
        upstream.mockResolvedValueOnce(
          candlesResponse(sessions(day, 1, "KRW"))
        );
        expect(
          await tool.execute({ ...input, includeSectorPerformance: true })
        ).toMatchObject({
          status: "chart_ready",
          evidence: { sectorPerformance: { status: expected } },
        });
        const saved = vi.mocked(saveWorkspacePriceChart).mock.lastCall?.[1];
        if (!saved) throw new Error("Expected chart");
        const parsed = buildChartSnapshot(saved);
        const expectedLayer = {
          sectorId: "KR_1",
          name: "반도체",
          period: "1mo",
          changePercent: 1.79,
          fetchedAt: new Date(fetchedAt).toISOString(),
          source: receipt.source,
        };
        expect(parsed.sectorPerformance).toEqual(
          expected === "available" ? expectedLayer : undefined
        );
        expect(
          chartSnapshot.safeParse({
            ...parsed,
            sectorPerformance: {
              ...expectedLayer,
              source: { title: "토스증권", url: "https://example.com" },
            },
          }).success
        ).toBe(false);
        expect(upstream).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("keeps the latest sector return on a calendar analysis up to a weekend lookup", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(fetchedAt));
    try {
      const tool = await chartTool(
        withLookups("get_sector_performance", [receipt])
      );
      upstream
        .mockResolvedValueOnce(candlesResponse(sessions(23, 1, "KRW")))
        .mockResolvedValueOnce(candlesResponse([]))
        .mockResolvedValueOnce(Response.json({ result: { records: [] } }));
      const result = await tool.execute({
        query: "삼성전자",
        interval: "1d",
        investorFlow: ["foreigner"],
        includeSectorPerformance: true,
      });
      expect(result).toMatchObject({
        status: "chart_ready",
        evidence: {
          from: "2025-12-26",
          through: "2026-01-24",
          sectorPerformance: { status: "available", period: "1mo" },
        },
      });
      const saved = vi.mocked(saveWorkspacePriceChart).mock.lastCall?.[1];
      if (!saved) throw new Error("Expected saved chart");
      expect(buildChartSnapshot(saved).sectorPerformance?.name).toBe("반도체");
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits current sector performance when the user specifies a historical end date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(fetchedAt));
    try {
      const tool = await chartTool(
        withLookups("get_sector_performance", [receipt])
      );
      upstream
        .mockResolvedValueOnce(candlesResponse(sessions(16, 1, "KRW")))
        .mockResolvedValueOnce(candlesResponse([]));
      expect(
        await tool.execute({
          ...input,
          period: { kind: "dates", from: "2026-01-16", through: "2026-01-16" },
          includeSectorPerformance: true,
        })
      ).toMatchObject({
        status: "chart_ready",
        evidence: {
          sectorPerformance: { status: "historical_range_unsupported" },
        },
      });
      expect(
        vi.mocked(saveWorkspacePriceChart).mock.lastCall?.[1].sectorPerformance
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens with price alone and preloads the menu averages without extending the evidence range", async () => {
    const tool = await chartTool();
    upstream
      .mockResolvedValueOnce(candlesResponse(sessions(20, 60, "KRW")))
      .mockResolvedValueOnce(candlesResponse(sessions(-39, 60, "KRW")));
    const result = await tool.execute(input);
    expect(result).toHaveProperty("status", "chart_ready");
    expect(result).not.toHaveProperty("evidence.indicators");
    expect(result).toHaveProperty(
      "text",
      expect.stringMatching(/삼성전자 \(005930\) 흐름을 .* 일봉으로 볼게요/u)
    );
    expect(result).not.toHaveProperty("delivery");
    expect(result).toMatchObject({
      id,
      evidence: {
        count: 60,
        sampleLimited: true,
        summary: { lastClose: "9079", volume: 602970 },
      },
    });
    expect(recordCreatedPriceChart).toHaveBeenCalledWith(
      id,
      expect.anything(),
      expect.any(Boolean)
    );
    expect(upstream).toHaveBeenCalledTimes(2);
    const saved = vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1];
    expect(saved).toMatchObject({
      symbol: "005930",
      studies: [],
      visibleFrom: "2026-01-20T00:00:00.000Z",
      movingAverages: [],
      showVolume: false,
      period: input.period,
    });
    expect(saved).not.toHaveProperty("investorFlow");
    expect(saved).not.toHaveProperty("sectorPerformance");
    expect(saved?.candles).toHaveLength(119);
    expect(saved?.candles[59]).toMatchObject({
      at: saved?.visibleFrom,
      volume: "10020",
    });
    const endpoint = upstream.mock.calls[1]?.[0];
    expect(endpoint instanceof URL && endpoint.searchParams.get("before")).toBe(
      "2026-01-20T00:00:00.000Z"
    );
  });

  it.each(["channel:eve", "channel:chat-task"] as const)(
    "returns the plotted SMA and Wilder RSI from the %s snapshot",
    async (channel) => {
      const user = {
        ...webUser,
        authenticator:
          channel === "channel:eve" ? "authjs" : "chat-task-worker",
      };
      const tool = await chartTool(
        dynamicContextFor({
          auth: { current: user, initiator: user },
          channel: { kind: channel, metadata: {} },
        })
      );
      const bars = sessions(1, 21, "KRW");
      // The last two closes fall 14 won, then recover 1 won.
      for (const bar of bars.slice(-2)) {
        const close = Number(bar.closePrice) - 15;
        bar.lowPrice = String(close - 1);
        bar.closePrice = String(close);
      }
      upstream.mockResolvedValueOnce(candlesResponse(bars));
      const result = await tool.execute({
        ...input,
        movingAverages: [5, 20],
        indicators: ["sma(period=20)", "rsi", "rsi(period=14)"],
      });
      const saved = vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1];
      if (!saved) throw new Error("Expected the chart to be saved");
      const snapshot = chartSnapshot.parse(
        JSON.parse(JSON.stringify(buildChartSnapshot(saved)))
      );
      expect(snapshot.movingAverages).toEqual([5]);
      const [sma, rsi] = snapshot.studies;
      expect(snapshot.studies).toHaveLength(2);
      expect(sma).toMatchObject({
        type: "sma",
        pane: "price",
        parameters: { period: 20 },
      });
      expect(rsi).toMatchObject({
        type: "rsi",
        pane: "lower",
        parameters: { period: 14 },
      });
      expect(sma?.series[0]?.points).toEqual([
        [19, 9009.75],
        [20, 9010],
      ]);
      const latest = rsi?.series[0]?.points.at(-1)?.[1];
      const previous = rsi?.series[0]?.points.at(-2)?.[1];
      expect(latest).toBeCloseTo((100 * 183) / 365, 5);
      expect(previous).toBeCloseTo((100 * 13) / 27, 5);
      expect(result).toMatchObject({
        status: "chart_ready",
        evidence: {
          count: 21,
          indicatorHistory: { from: bars[0]?.timestamp, warmupBars: 0 },
          indicators: [
            { type: "sma", lines: [{ latest: 9010, previous: 9009.75 }] },
            {
              type: "rsi",
              asOf: bars[20]?.timestamp,
              lines: [{ latest, previous }],
            },
          ],
        },
      });
      expect(upstream).toHaveBeenCalledOnce();
    }
  );

  it("seeds an EMA 224 on the first requested bar across inclusive 200-bar gateway pages", async () => {
    const tool = await chartTool();
    const visible = sessions(240, 2, "KRW");
    const firstPage = sessions(42, 200, "KRW");
    upstream
      .mockResolvedValueOnce(
        Response.json({
          result: { candles: firstPage, nextBefore: firstPage[0]?.timestamp },
        })
      )
      .mockResolvedValueOnce(candlesResponse(sessions(17, 26, "KRW")));
    const result = await tool.execute({
      ...input,
      period: { kind: "latest", count: 2 },
      indicators: ["ema(period=224)"],
    });
    expect(
      upstream.mock.calls.map(
        ([url]) => url instanceof URL && url.searchParams.get("count")
      )
    ).toEqual(["200", "26"]);
    const saved = vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1];
    if (!saved) throw new Error("Expected the chart to be saved");
    const snapshot = buildChartSnapshot(saved);
    expect(snapshot.candles).toHaveLength(225);
    expect(snapshot.visibleFrom).toBe(visible[0]?.timestamp);
    expect(snapshot.studies[0]?.series[0]?.points).toEqual([
      [0, 9128.5],
      [1, 9129.5],
    ]);
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        count: 2,
        indicatorHistory: { warmupBars: 223 },
        indicators: [
          { type: "ema", lines: [{ latest: 9129.5, previous: 9128.5 }] },
        ],
      },
    });
  });

  it("keeps the requested range and reports missing lookback when an older page fails", async () => {
    const tool = await chartTool();
    const visible = sessions(240, 1, "KRW");
    const history = sessions(41, 200, "KRW");
    upstream
      .mockResolvedValueOnce(candlesResponse(visible))
      .mockResolvedValueOnce(
        Response.json({
          result: { candles: history, nextBefore: history[0]?.timestamp },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    const result = await tool.execute({
      ...input,
      period: { kind: "latest", count: 1 },
      indicators: ["ema(period=224)"],
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        count: 1,
        complete: true,
        firstAt: visible[0]?.timestamp,
        indicatorHistory: { warmupBars: 199, requestedStudyWarmupBars: 223 },
        indicators: [{ type: "ema", lines: [{ latest: null }] }],
      },
    });
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("returns null for an unseeded study on a short listing", async () => {
    const tool = await chartTool();
    upstream.mockResolvedValueOnce(candlesResponse(sessions(1, 21, "KRW")));
    const result = await tool.execute({
      ...input,
      indicators: ["ema(period=224)", "macd"],
    });
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        count: 21,
        indicatorHistory: { warmupBars: 0 },
        indicators: [
          { type: "ema", lines: [{ latest: null, previous: null }] },
          {
            type: "macd",
            lines: Array.from({ length: 3 }, () => ({
              latest: null,
              previous: null,
            })),
          },
        ],
      },
    });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("anchors VWAP and allocates profile volume only across the visible bars", async () => {
    const tool = await chartTool();
    const visible = sessions(100, 5, "KRW");
    upstream
      .mockResolvedValueOnce(candlesResponse(visible))
      .mockResolvedValueOnce(candlesResponse(sessions(41, 60, "KRW")));
    const result = await tool.execute({
      ...input,
      period: { kind: "latest", count: 5 },
      indicators: ["anchored_vwap", "volume_profile(binCount=3)"],
    });
    const saved = vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1];
    if (!saved) throw new Error("Expected the chart to be saved");
    const [vwap, profile] = buildChartSnapshot(saved).studies;
    expect(vwap).toMatchObject({ anchor: visible[0]?.timestamp });
    expect(vwap?.series[0]?.points[0]).toEqual([0, 9100]);
    expect(profile?.bins?.reduce((sum, bin) => sum + bin.value, 0)).toBeCloseTo(
      50_510
    );
    expect(result).toMatchObject({
      status: "chart_ready",
      evidence: {
        indicatorHistory: { warmupBars: 59 },
        indicators: [
          { type: "anchored_vwap", anchor: visible[0]?.timestamp },
          {
            type: "volume_profile",
            highestVolumeBin: { bottom: 9101, top: 9103, value: 20204 },
          },
        ],
      },
    });
  });

  it("saves selected volume and custom averages for exchange-local minute bars", async () => {
    const tool = await chartTool();
    const [bar] = sessions(1, 1, "USD");
    upstream
      .mockResolvedValueOnce(
        Response.json({
          result: {
            candles: [{ ...bar, timestamp: "2026-01-20T09:31:00-05:00" }],
            nextBefore: null,
          },
        })
      )
      .mockResolvedValueOnce(candlesResponse([]));
    const period = {
      kind: "dates" as const,
      from: "2026-01-20",
      through: "2026-01-20",
    };
    const result = await tool.execute({
      query: "NVDA",
      interval: "1m",
      period,
      movingAverages: [5, 120],
      showVolume: true,
    });
    expect(result).toHaveProperty("status", "chart_ready");
    expect(result).toHaveProperty(
      "text",
      expect.stringMatching(/미국 동부 시간 기준 .*09:31.*1분봉으로 볼게요/u)
    );
    expect(vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1]).toMatchObject(
      {
        symbol: "NVDA",
        unit: "USD",
        timeZone: "America/New_York",
        period,
        movingAverages: [5, 120],
        showVolume: true,
      }
    );
    expect(upstream).toHaveBeenCalledTimes(2);
    const endpoint = upstream.mock.calls[1]?.[0];
    expect(endpoint instanceof URL && endpoint.searchParams.get("count")).toBe(
      "200"
    );
  });

  it("keeps the turn open for clarification on ambiguous or unavailable data", async () => {
    const tool = await chartTool();
    const ambiguous = await tool.execute({
      ...input,
      query: "삼성",
      movingAverages: [],
    });
    expect(ambiguous).toHaveProperty("status", "ambiguous");
    expect(ambiguous).toHaveProperty("candidates", expect.any(Array));
    upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const unavailable = await tool.execute({ ...input, movingAverages: [] });
    expect(unavailable).toMatchObject({ status: "unavailable" });
    expect(recordCreatedPriceChart).not.toHaveBeenCalled();
    expect(saveWorkspacePriceChart).not.toHaveBeenCalled();
  });

  it("rechecks the WebChat scope before reading candles or writing a snapshot", async () => {
    const { definition, inputSchema } = await chartTool();
    await expect(
      definition.execute(inputSchema.parse(input), toolContextFor())
    ).rejects.toThrow("authenticated chart session");
    expect(upstream).not.toHaveBeenCalled();
    expect(saveWorkspacePriceChart).not.toHaveBeenCalled();
  });

  it("returns the verified evidence when the workspace snapshot cannot be saved", async () => {
    const tool = await chartTool();
    upstream.mockResolvedValueOnce(candlesResponse(sessions(1, 1, "KRW")));
    vi.mocked(saveWorkspacePriceChart).mockRejectedValueOnce(
      new Error("internal path")
    );
    const failed = await tool.execute({ ...input, movingAverages: [] });
    expect(failed).toMatchObject({
      status: "chart_save_failed",
      evidence: { summary: { lastClose: "9001" } },
    });
    expect(recordCreatedPriceChart).not.toHaveBeenCalled();
  });
});
