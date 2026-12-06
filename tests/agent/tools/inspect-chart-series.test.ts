import type { CallSettledData, JsonObject } from "eve/events";
import { viewOf } from "@tests/helpers/session-view";
import type { ToolContext } from "eve/tools";
import type * as EveTools from "eve/tools";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import {
  buildChartSnapshot,
  candleSource,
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
vi.mock("eve/context", () => ({
  defineState<T>(_name: string, initial: () => T) {
    let current = initial();
    return {
      get: () => current,
      update: (fn: (value: T) => T) => {
        current = fn(current);
      },
    };
  },
}));
vi.mock("@db/services/price-charts", () => ({
  readWorkspacePriceChart: vi.fn<typeof readWorkspacePriceChart>(),
}));

import { recordCreatedPriceChart } from "@agent/lib/market-quotes/chart-delivery";
import tool from "@agent/tools/inspect_chart_series";
import annotate from "@agent/tools/annotate_price_chart";

const id = "97846a8b-7e99-4a0d-a3cb-f369b55e004a";
const user = {
  principalId: "test-owner",
  principalType: "user" as const,
  authenticator: "authjs",
  attributes: { workspaceId: "test-workspace" },
};
const web = toolContextFor({ auth: { current: user, initiator: null } });
const at = (bar: number) =>
  new Date(Date.UTC(2026, 0, 4 + bar, 15)).toISOString();
const lastLow = [12, 9, 7, 8, 11, 9, 12, 7, 14];
const zeros = [28, 22, 0, 24, 30, 15, 28, 5, 18];
const candles = [20, ...lastLow].map((low, i) => ({
  at: at(i - 1),
  low,
  open: low + 1,
  close: low + 2,
  high: low + 3,
  volume: low * 100,
}));
const chart = buildChartSnapshot({
  symbol: "005930",
  name: "fixture",
  unit: "KRW",
  interval: "1d",
  timeZone: "Asia/Seoul",
  period: { kind: "latest", count: 9 },
  visibleFrom: at(0),
  observedAt: "2026-01-13T01:00:00Z",
  from: null,
  through: null,
  complete: true,
  source: candleSource,
  candles,
  movingAverages: [],
  studies: [
    {
      type: "rsi",
      parameters: { period: 7 },
      label: "RSI 7",
      pane: "lower",
      series: [
        {
          key: "rsi",
          label: "RSI",
          kind: "line",
          points: zeros.map((value, i) => [i, value]),
        },
      ],
    },
    {
      type: "rsi",
      parameters: { period: 14 },
      label: "RSI 14",
      pane: "lower",
      series: [
        {
          key: "rsi",
          label: "RSI",
          kind: "line",
          points: [
            [2, 35],
            [4, 25],
            [6, 39],
          ],
        },
      ],
    },
    {
      type: "ichimoku",
      parameters: {
        conversionPeriod: 2,
        basePeriod: 3,
        spanBPeriod: 5,
        displacement: 2,
      },
      label: "Ichimoku",
      pane: "price",
      series: [
        {
          key: "lagging",
          label: "lagging",
          kind: "line",
          points: zeros
            .slice(0, 7)
            .map((_, i) => [i, (lastLow[i + 2] ?? 0) + 2]),
        },
      ],
    },
  ],
});

function channel(kind: ToolContext["channel"]["kind"]) {
  return { kind, metadata: {} };
}
function afterChart(
  ctx: ToolContext,
  settlement: Partial<CallSettledData> = {
    output: { status: "chart_ready", id },
  },
  name = "create_price_chart"
) {
  const scope = { turnId: ctx.session.turn.id, runId: "model" };
  const base = dynamicContextFor({
    auth: ctx.session.auth,
    channel: ctx.channel,
    sessionId: ctx.session.id,
    view: viewOf([
      [
        {
          type: "model.requested",
          data: { runId: scope.runId, owner: { turnId: scope.turnId } },
        },
        {
          type: "call.requested",
          scope,
          data: {
            callId: ctx.callId,
            owner: { runId: scope.runId },
            capability: { kind: "tool", name },
            input: {},
          },
        },
        {
          type: "call.settled",
          scope,
          data: { callId: ctx.callId, outcome: "completed", ...settlement },
        },
      ],
    ]),
  });
  return {
    ...base,
    turn: { id: scope.turnId, input: [], status: "running" as const },
  };
}

async function inspect(request: JsonObject, ctx = web) {
  const resolved = await evaluateDynamic(tool, afterChart(ctx));
  const entry = dynamicTool(resolved, "inspect_chart_series");
  if (!(entry.inputSchema instanceof z.ZodType))
    throw new Error("Missing inspect schema");
  return entry.execute(
    entry.inputSchema.parse({ chartId: id, ...request }),
    ctx
  );
}

beforeEach(() => {
  vi.mocked(readWorkspacePriceChart).mockReset().mockResolvedValue(chart);
  recordCreatedPriceChart(id, web);
});

function entries(context: ReturnType<typeof dynamicContextFor>) {
  return Promise.all([
    evaluateDynamic(tool, context),
    evaluateDynamic(annotate, context),
  ]);
}

describe("inspect_chart_series", () => {
  it.each(["authjs", "chat-task-worker"])(
    "offers both post-chart tools on the next model step to %s",
    async (authenticator) => {
      const interactive = authenticator === "authjs";
      const caller = {
        ...user,
        authenticator,
        attributes: {
          ...user.attributes,
          chatTaskId: "task",
          chatTaskRevision: "1",
        },
      };
      const ctx = toolContextFor({
        auth: { current: caller, initiator: caller },
        channel: channel(interactive ? "channel:eve" : "channel:chat-task"),
        sessionId: "distinct-session-" + authenticator,
      });
      const issuedContext = afterChart(ctx);

      expect(await entries(issuedContext)).toEqual([null, null]);
      recordCreatedPriceChart(id, ctx);
      const [inspectEntry, annotateEntry] = await entries(issuedContext);
      expect(inspectEntry).toHaveProperty("inspect_chart_series");
      expect(annotateEntry).toHaveProperty("annotate_price_chart");
      // A cold step restores the durable issuance stamp even when chart evidence
      // has been offloaded out of the current view; no storage read is needed.
      expect((await entries(afterChart(ctx, {}))).every(Boolean)).toBe(true);
      expect(
        (
          await entries(
            afterChart(
              ctx,
              { output: { status: "chart_ready", id } },
              "annotate_price_chart"
            )
          )
        ).every(Boolean)
      ).toBe(true);
      const revised = {
        ...caller,
        attributes: { ...caller.attributes, chatTaskRevision: "2" },
      };
      const stale = {
        ...issuedContext,
        session: {
          ...issuedContext.session,
          auth: { current: revised, initiator: revised },
        },
      };
      await Promise.all(
        [
          afterChart(ctx, { output: { status: "chart_save_failed" } }),
          afterChart(ctx, { outcome: "failed" }),
          afterChart(ctx, { output: { status: "chart_ready", id: "bad" } }),
          afterChart(
            ctx,
            { output: { status: "chart_ready", id } },
            "web_fetch"
          ),
          {
            ...issuedContext,
            turn: { ...issuedContext.turn, id: "next-turn" },
          },
          stale,
        ].map(async (denied) => {
          expect(await entries(denied)).toEqual([null, null]);
        })
      );
      expect(readWorkspacePriceChart).not.toHaveBeenCalled();
    }
  );

  it("looks up daily exchange dates and offsets, excluding warm-up and preserving parameter variants and zero", async () => {
    await expect(
      inspect({
        columns: [
          { study: 0, series: "rsi" },
          { study: 1, series: "rsi" },
        ],
        at: ["2026-01-04", "2026-01-05", "2026-01-07T00:00:00+09:00"],
        limit: 1,
      })
    ).resolves.toMatchObject({
      status: "available",
      chartId: id,
      catalog: [
        { study: 0, parameters: { period: 7 } },
        { study: 1, parameters: { period: 14 } },
        { study: 2, pane: "price" },
      ],
      matched: 2,
      truncated: false,
      missingAt: ["2026-01-04"],
      rows: [
        {
          bar: 0,
          at: at(0),
          tradingDate: "2026-01-05",
          low: 12,
          readings: [{ value: 28 }, { value: null }],
        },
        { bar: 2, at: at(2), low: 7, readings: [{ value: 0 }, { value: 35 }] },
      ],
    });
    expect(readWorkspacePriceChart).toHaveBeenCalledWith(
      { userId: "test-owner", workspaceId: "test-workspace" },
      id
    );
  });

  it("returns strict pivot confirmations with closed flanks and synchronized cross-series readings", async () => {
    await expect(
      inspect({
        pivot: "low",
        pivotBars: 1,
        columns: [{ study: 0, series: "rsi" }],
      })
    ).resolves.toMatchObject({
      matched: 2,
      through: { bar: 8, closeStatus: "unverified" },
      rows: [
        {
          bar: 2,
          pivotConfirmedOn: { bar: 3, at: at(3) },
          readings: [{ value: 0 }],
        },
        {
          bar: 5,
          pivotConfirmedOn: { bar: 6, at: at(6) },
          readings: [{ value: 15 }],
        },
      ],
    });
    await expect(
      inspect({
        pivot: "low",
        pivotBars: 1,
        pivotSeries: { study: 0, series: "rsi" },
        columns: [],
        limit: 1,
      })
    ).resolves.toMatchObject({
      matched: 2,
      truncated: true,
      rows: [{ bar: 5, low: 9, readings: [{ series: "rsi", value: 15 }] }],
    });
    // A sparse row cannot be treated as adjacent to its next recorded point.
    await expect(
      inspect({
        pivot: "low",
        pivotBars: 1,
        pivotSeries: { study: 1, series: "rsi" },
      })
    ).resolves.toMatchObject({ matched: 0, rows: [] });
  });

  it("censors displaced values by the cutoff and requires the later source candle before reporting its pivot", async () => {
    const source = { study: 2, series: "lagging" };
    await expect(
      inspect({ at: [at(1)], through: at(2), columns: [source] })
    ).resolves.toMatchObject({ rows: [{ readings: [{ value: null }] }] });
    await expect(
      inspect({ at: [at(1)], through: at(3), columns: [source] })
    ).resolves.toMatchObject({
      rows: [{ readings: [{ value: 10, knownOnBar: 3, knownOnAt: at(3) }] }],
    });
    await expect(
      inspect({
        pivot: "low",
        pivotSeries: source,
        columns: [],
        pivotBars: 1,
        through: at(5),
      })
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      inspect({
        pivot: "low",
        pivotSeries: source,
        columns: [],
        pivotBars: 1,
        through: at(6),
      })
    ).resolves.toMatchObject({
      rows: [
        { bar: 3, pivotConfirmedOn: { bar: 6 }, readings: [{ value: 11 }] },
      ],
    });
  });

  it("reports unavailable series independently of a valid series with no displayed data", async () => {
    await expect(
      inspect({ columns: [{ study: 1, series: "histogram" }] })
    ).resolves.toMatchObject({
      status: "unknown_series",
      column: { study: 1, series: "histogram" },
    });
    await expect(inspect({ through: at(-1) })).resolves.toMatchObject({
      status: "cutoff_not_found",
    });
    await expect(inspect({ at: [at(8)] })).resolves.toMatchObject({
      rows: [{ bar: 8, closeStatus: "unverified" }],
    });
  });

  it("requires same-turn chart issuance and guards worker revision boundaries", async () => {
    const worker = {
      ...user,
      authenticator: "chat-task-worker",
      attributes: {
        ...user.attributes,
        chatTaskId: "task",
        chatTaskRevision: "1",
      },
    };
    const task = toolContextFor({
      auth: { current: worker, initiator: worker },
      channel: channel("channel:chat-task"),
    });
    recordCreatedPriceChart(id, task);
    await expect(inspect({ limit: 1 }, task)).resolves.toMatchObject({
      status: "available",
    });
    const off = dynamicContextFor({
      auth: {
        current: { ...user, authenticator: "telegram-pilot" },
        initiator: null,
      },
      channel: channel("channel:eve"),
    });
    await expect(evaluateDynamic(tool, off)).resolves.toBeNull();
  });
});
