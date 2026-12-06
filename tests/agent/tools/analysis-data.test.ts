import type * as EveTools from "eve/tools";
import type { JsonObject } from "eve/events";
import type { sessions } from "eve/server";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { resolveAnalysisDatasets } from "@agent/lib/market-quotes/analysis-data";
import {
  dynamicContextFor,
  isExecutableTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { viewOf } from "@tests/helpers/session-view";
import { toolContextFor } from "@tests/helpers/tool-context";

const attach = vi.hoisted(() => vi.fn<typeof sessions.attach>());
vi.mock("eve/server", () => ({ sessions: { attach } }));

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
import dynamicCandles from "@agent/tools/get_market_candles";
import dynamicFlow from "@agent/tools/get_investor_flow";

const caller = {
  principalType: "user" as const,
  principalId: "tester",
  authenticator: "chat-task-worker",
  attributes: { workspaceId: "workspace" },
};
const auth = { current: caller, initiator: caller };
const channel = { kind: "channel:chat-task" as const, metadata: {} };
const worker = dynamicContextFor({ auth, channel });
const execution = toolContextFor({ auth, channel, callId: "market-read" });
const receipt = z.object({
  dataset: z.object({
    id: z.string(),
    filename: z.string(),
    rowCount: z.number(),
    columns: z.array(z.string()),
  }),
});
const jsonObject = z.record(z.string(), z.json());

function withResult(name: string, output?: JsonObject) {
  const scope = { runId: "run", turnId: "turn-1" };
  return {
    ...worker,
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
            callId: execution.callId,
            owner: { runId: scope.runId },
            capability: { kind: "tool", name },
            input: {},
          },
        },
        {
          type: "call.settled",
          scope,
          data: {
            callId: execution.callId,
            outcome: "completed",
            ...(output && { output }),
          },
        },
      ],
    ]),
  };
}

function bars(start: number, count: number) {
  return Array.from({ length: count }, (_, i) => {
    const day = start + i;
    const close = String(100 + day);
    return {
      timestamp: new Date(Date.UTC(2025, 0, day, 21)).toISOString(),
      openPrice: close,
      closePrice: close,
      highPrice: close,
      lowPrice: close,
      volume: "20",
      currency: "KRW",
    };
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([22, 180])(
  "materializes %i original bars behind a sampled worker receipt, including chart-seeded RSI and local dates",
  async (count) => {
    const fetchCandles = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          result: { candles: bars(20, count), nextBefore: null },
        })
      )
      .mockResolvedValueOnce(
        Response.json({ result: { candles: bars(1, 20), nextBefore: null } })
      );
    vi.stubGlobal("fetch", fetchCandles);
    const tool = await evaluateDynamic(dynamicCandles, worker);
    if (!isExecutableTool(tool)) throw new Error("Missing candle tool");
    const result = await tool.execute(
      {
        query: "삼성전자",
        interval: "1d",
        period: { kind: "latest", count },
        includeRsi14: true,
      },
      execution
    );
    const output = jsonObject.parse(result);
    const { dataset } = receipt.parse(output);
    const preview = await tool.toModelOutput?.(result);
    expect(preview).toMatchObject({
      value: {
        dataset,
        sampleLimited: true,
        rsiWarmupBars: 19,
      },
    });
    expect(dataset.columns).toContain("rsi_14");
    // Operational worker views omit the inline output above 16 KiB. The public
    // fold used by viewOf retains everything, so supply its visible fields.
    const omitted = JSON.stringify(output).length > 16_384;
    const context = withResult(
      "get_market_candles",
      omitted ? undefined : output
    );
    expect(omitted).toBe(count === 180);
    if (count === 180) {
      attach.mockImplementation((id) => ({
        id,
        async *stream() {
          const settlement = {
            type: "call.settled" as const,
            data: {
              callId: execution.callId,
              outcome: "completed" as const,
              output,
            },
            meta: {
              at: "2025-12-31T00:00:00Z",
              position: { line: 1, index: 0 },
              endOfLine: true,
            },
          };
          yield {
            ...settlement,
            scope: { turnId: "wrong-turn" },
            data: { ...settlement.data, output: {} },
          };
          yield { ...settlement, scope: { turnId: "turn-1" } };
        },
      }));
    }
    const [file] =
      (await resolveAnalysisDatasets(
        context,
        [dataset.id],
        execution.abortSignal
      )) ?? [];
    expect(attach).toHaveBeenCalledTimes(count === 180 ? 1 : 0);
    expect(file?.filename).toBe(dataset.filename);
    const rows = z
      .array(
        z.object({ date: z.string(), rsi_14: z.number(), close: z.string() })
      )
      .parse(JSON.parse(file?.content ?? "null"));
    // Every displayed sample decodes to the corresponding full dataset row
    // without repeating field names for each observation in the model context.
    const samples = z
      .object({
        value: z.object({
          sample_values_in_dataset_column_order: z.array(z.array(z.json())),
        }),
      })
      .parse(preview).value.sample_values_in_dataset_column_order;
    const full = z
      .array(z.record(z.string(), z.json()))
      .parse(JSON.parse(file?.content ?? "null"));
    const selectedRows = [...full.slice(0, 2), ...full.slice(-8)];
    expect(samples).toEqual(
      selectedRows.map((bar) => dataset.columns.map((column) => bar[column]))
    );
    expect(preview).not.toHaveProperty("value.candles");
    expect(rows).toHaveLength(count);
    expect(rows[0]).toEqual({ date: "2025-01-21", rsi_14: 100, close: "120" });
    expect(
      await resolveAnalysisDatasets(
        {
          ...context,
          turn: { id: "other-turn", status: "running", input: [] },
        },
        [dataset.id],
        execution.abortSignal
      )
    ).toBeUndefined();
    expect(
      await resolveAnalysisDatasets(
        { ...context, session: { ...context.session, id: "other-session" } },
        [dataset.id],
        execution.abortSignal
      )
    ).toBeUndefined();
    expect(
      await resolveAnalysisDatasets(
        withResult("web_fetch", output),
        [dataset.id],
        execution.abortSignal
      )
    ).toBeUndefined();
    expect(
      await resolveAnalysisDatasets(
        context,
        [dataset.id, "ds_unknown"],
        execution.abortSignal
      )
    ).toBeUndefined();
  }
);

it("preserves every dated investor group and missing or provisional readings in the Python file", async () => {
  const volume = { buyVolume: "4", sellVolume: "7", netBuyVolume: "-3" };
  const records = Array.from({ length: 7 }, (_, i) => ({
    date: `2025-02-0${String(i + 1)}`,
    updatedAt: `2025-02-0${String(i + 1)}T17:30:00+09:00`,
    individual: null,
    foreigner: volume,
    institution: volume,
    otherCorporation: null,
  }));
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ result: { records, nextUntil: null } })
      )
  );
  const tool = await evaluateDynamic(dynamicFlow, worker);
  if (!isExecutableTool(tool)) throw new Error("Missing flow tool");
  const result = await tool.execute(
    { query: "삼성전자", from: "2025-02-01", through: "2025-02-07" },
    execution
  );
  const output = jsonObject.parse(result);
  const { dataset } = receipt.parse(output);
  expect(await tool.toModelOutput?.(result)).toMatchObject({
    value: { dataset, sampleLimited: true },
  });
  const file = (
    await resolveAnalysisDatasets(
      withResult("get_investor_flow", output),
      [dataset.id],
      execution.abortSignal
    )
  )?.[0];
  const rows = z
    .array(
      z.object({
        date: z.string(),
        individual: z.null(),
        publication: z.literal("partial"),
        foreigner: z.object({ netBuyVolume: z.string() }),
      })
    )
    .parse(JSON.parse(file?.content ?? "null"));
  expect(rows).toHaveLength(7);
  expect(rows[1]).toMatchObject({
    date: "2025-02-02",
    foreigner: { netBuyVolume: "-3" },
  });
});
