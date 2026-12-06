import type { JsonObject } from "eve/events";
import type * as EveTools from "eve/tools";
import { z } from "zod";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import {
  readAnalysisSnapshot,
  saveAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";
import { datasetId } from "@agent/lib/python-analysis/dataset-id";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import python from "@agent/tools/run_python";

const gateway = vi.hoisted(() => ({ configured: true }));
vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock("@shared/environment", () => ({
  env: {
    MARKET_QUOTE_GATEWAY_URL: "https://quotes.example.test",
    MARKET_QUOTE_GATEWAY_TOKEN: "test",
    MARKET_QUOTE_CLIENT_ID: "t",
    MARKET_QUOTE_CLIENT_SECRET: "t",
  },
}));
vi.mock(import("@shared/market-data/toss"), async (original) => ({
  ...(await original()),
  get tossMarketQuoteConfigured() {
    return gateway.configured;
  },
}));
vi.mock(import("@agent/lib/python-analysis/execution"), () => ({
  runPythonAnalysis: vi.fn<typeof runPythonAnalysis>(),
}));
vi.mock(import("@agent/lib/python-analysis/snapshots"), () => ({
  readAnalysisSnapshot: vi.fn<typeof readAnalysisSnapshot>(),
  saveAnalysisSnapshot: vi.fn<typeof saveAnalysisSnapshot>(),
}));
const caller = {
  principalType: "user" as const,
  principalId: "qa",
  authenticator: "chat-task-worker",
  attributes: {
    workspaceId: "workspace",
    chatTaskId: "task",
    chatTaskRevision: "1",
  },
};
const identity = {
  auth: { current: caller, initiator: caller },
  channel: { kind: "channel:chat-task" as const, metadata: {} },
};
const execution = toolContextFor(identity);
const context = {
  ...dynamicContextFor(identity),
  turn: {
    id: execution.session.turn.id,
    status: "running" as const,
    input: [],
  },
};
const snapshot = "00000000-0000-4000-8000-000000000001";
const request = {
  instruments: ["삼성전자", "KOSPI"],
  from: "2025-01-01",
  through: "2025-01-31",
};
const code =
  "emit({'common trading dates': len({r['date'] for r in load_rows(0)} & {r['date'] for r in load_rows(1)})})";
const fetchBars = vi.fn<typeof fetch>();
function requestUrl(target: Parameters<typeof fetch>[0]) {
  if (!(target instanceof URL)) throw new Error("Expected a gateway URL.");
  return target;
}
async function tool() {
  const result = dynamicTool(
    await evaluateDynamic(python, context),
    "run_python"
  );
  const { inputSchema } = result;
  if (!(inputSchema instanceof z.ZodType))
    throw new Error("Missing input schema");
  return {
    invoke: (args: JsonObject, ctx = execution) =>
      result.execute(inputSchema.parse(args), ctx),
  };
}
function page(
  price: string,
  currency?: string,
  date = "2025-01-03T00:00:00+09:00",
  nextBefore: string | null = null
) {
  return Response.json({
    result: {
      candles: [
        {
          timestamp: date,
          openPrice: price,
          closePrice: price,
          highPrice: price,
          lowPrice: price,
          volume: "120",
          ...(currency && { currency }),
        },
      ],
      nextBefore,
    },
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  gateway.configured = true;
  vi.stubGlobal("fetch", fetchBars);
  vi.mocked(runPythonAnalysis).mockResolvedValue({
    status: "ok",
    result: { "common trading dates": 1 },
  });
  vi.mocked(saveAnalysisSnapshot).mockImplementation(async (_ctx, calc) => ({
    id: snapshot,
    result: calc.result,
    sourceUrls: ["https://developers.tossinvest.com/docs/market-data"],
    dailyPriceSources: calc.files.flatMap(({ id, source }) =>
      source?.dailyPrices
        ? [{ id, source: { ...source, dailyPrices: source.dailyPrices } }]
        : []
    ),
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("fetches stock and index in parallel, preserving their exact source and load_rows order", async () => {
  const gate = Promise.withResolvers<boolean>();
  fetchBars.mockImplementation(async (url) => {
    await gate.promise;
    return requestUrl(url).pathname.includes("market-indicators")
      ? page("2100.30")
      : page("50500", "KRW");
  });
  const { invoke } = await tool();
  const run = invoke({ code, daily_prices: request, deliver_values: true });
  await vi.waitFor(() => {
    expect(fetchBars).toHaveBeenCalledTimes(2);
  });
  gate.resolve(true);
  const result = await run;
  expect(result).toMatchObject({
    status: "answer_ready",
    snapshot_id: snapshot,
  });
  expect(result).toHaveProperty(
    "answer",
    expect.stringContaining("KOSPI (POINTS)")
  );
  const urls = fetchBars.mock.calls.map(([url]) => requestUrl(url));
  expect(urls[0]?.searchParams.get("symbol")).toBe("005930");
  expect(urls[0]?.searchParams.get("adjusted")).toBe("true");
  expect(urls[1]?.pathname).toContain("/market-indicators/KOSPI/");
  expect(urls[1]?.searchParams.get("adjusted")).toBeNull();
  const inputs = vi.mocked(saveAnalysisSnapshot).mock.calls[0]?.[1].files;
  expect(inputs?.map(({ id }) => id)).toEqual(
    ["005930", "KOSPI"].map((symbol) =>
      datasetId(execution.session.id, execution.callId, symbol)
    )
  );
  expect(inputs?.map(({ source }) => source?.dailyPrices)).toEqual([
    {
      symbol: "005930",
      unit: "KRW",
      timeZone: "Asia/Seoul",
      from: request.from,
      through: request.through,
      firstDate: "2025-01-03",
      lastDate: "2025-01-03",
      count: 1,
    },
    {
      symbol: "KOSPI",
      unit: "POINTS",
      timeZone: "Asia/Seoul",
      from: request.from,
      through: request.through,
      firstDate: "2025-01-03",
      lastDate: "2025-01-03",
      count: 1,
    },
  ]);
  const files = vi.mocked(runPythonAnalysis).mock.calls[0]?.[0].files ?? [];
  expect(files.map((f) => f.path)).toEqual(inputs?.map((f) => f.filename));
  expect(JSON.parse(files[1]?.content ?? "null")).toEqual([
    {
      date: "2025-01-03",
      at: "2025-01-03T00:00:00+09:00",
      open: "2100.30",
      high: "2100.30",
      low: "2100.30",
      close: "2100.30",
      volume: "120",
    },
  ]);
});

it.each([
  { daily_prices: { ...request, instruments: ["삼성전자", "005930"] } },
  {
    daily_prices: {
      ...request,
      instruments: ["삼성전자", "NO_SUCH_LISTING_123"],
    },
  },
  { daily_prices: { ...request, through: "2999-01-01" } },
  { daily_prices: { ...request, through: "2024-12-01" } },
  { daily_prices: request, dataset_ids: ["another"] },
  { daily_prices: request, snapshot_id: snapshot },
  {
    daily_prices: request,
    sources: [{ url: "https://example.com", passage: "Revenue was 20." }],
  },
])(
  "makes no provider or sandbox calls for an invalid batch %j",
  async (args) => {
    const { invoke } = await tool();
    expect(
      await invoke(z.record(z.string(), z.json()).parse({ code, ...args }))
    ).toMatchObject({ status: "error" });
    expect(fetchBars).not.toHaveBeenCalled();
    expect(runPythonAnalysis).not.toHaveBeenCalled();
    expect(readAnalysisSnapshot).not.toHaveBeenCalled();
  }
);

it("withholds new price reads in a stale worker or without a market connection", async () => {
  const { invoke } = await tool();
  await expect(
    invoke({ code, daily_prices: request }, toolContextFor())
  ).resolves.toMatchObject({ status: "error" });
  gateway.configured = false;
  await expect(invoke({ code, daily_prices: request })).resolves.toMatchObject({
    status: "error",
  });
  expect(fetchBars).not.toHaveBeenCalled();
});
it("refuses the whole calculation on partial coverage even when one series is complete", async () => {
  fetchBars.mockImplementation(async (url) => {
    const u = requestUrl(url);
    if (u.pathname.includes("market-indicators")) {
      if (u.searchParams.get("before") === "2025-01-03T00:00:00+09:00")
        return new Response("", { status: 429 });
      return page("2100", undefined, undefined, "2025-01-03T00:00:00+09:00");
    }
    return page("50500", "KRW");
  });
  expect(
    await (await tool()).invoke({ code, daily_prices: request })
  ).toMatchObject({ status: "error" });
  expect(fetchBars).toHaveBeenCalledTimes(3);
  expect(runPythonAnalysis).not.toHaveBeenCalled();
  expect(saveAnalysisSnapshot).not.toHaveBeenCalled();
});
it("reuses the immutable snapshot on follow-up without any price fetch", async () => {
  const files = [
    {
      id: "ds_saved",
      filename: "ds_saved.json",
      content: '[{"date":"2025-01-03","close":"4.80"}]',
    },
  ];
  vi.mocked(readAnalysisSnapshot).mockResolvedValue({
    id: snapshot,
    taskId: "task",
    revision: 1,
    taskTitle: "Historic comparison",
    createdAt: "2025-02-01T00:00:00Z",
    code: "print(1)",
    result: 1,
    sources: [],
    files,
  });
  expect(
    await (
      await tool()
    ).invoke({ code: "emit(load_rows()[0]['close'])", snapshot_id: snapshot })
  ).toMatchObject({ status: "ok" });
  expect(fetchBars).not.toHaveBeenCalled();
  expect(vi.mocked(runPythonAnalysis).mock.calls[0]?.[0].files[0]).toEqual({
    path: files[0]?.filename,
    content: files[0]?.content,
  });
});
