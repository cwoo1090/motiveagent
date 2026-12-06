import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import * as Database from "@db";
import * as schema from "@db/schema";
import {
  readMarketCandles,
  availableMarketCandles,
} from "@agent/lib/market-quotes/candles";
import { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import { backtestInput } from "@agent/lib/backtest/input";
import backtest from "@agent/tools/run_backtest";
import { GET } from "@app/telegram/backtest/[runId]/data/route";
import { accessScopeForUser } from "@shared/identity/access-scope";
import { candleSource } from "@shared/telegram-chart/contract";
import { backtestView } from "@shared/backtest/result";
import {
  dynamicContextFor,
  evaluateDynamic,
  isExecutableTool,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock(import("eve/tools"), async (original) => {
  const { withEvaluableDynamic } = await import("@tests/helpers/dynamic");
  return withEvaluableDynamic(await original());
});
vi.mock(import("@agent/lib/market-quotes/candles"), async (original) => ({
  ...(await original()),
  readMarketCandles: vi.fn<typeof readMarketCandles>(),
}));
vi.mock(import("@agent/lib/python-analysis/execution"), () => ({
  runPythonAnalysis: vi.fn<typeof runPythonAnalysis>(),
}));
vi.mock(import("@shared/environment/origin"), () => ({
  applicationOrigin: () => "https://backtests.example.test",
}));

const client = new PGlite();
const token = "backtest-fixture-token";
const owner = accessScopeForUser("telegram:123");
const launch = (id: number) => {
  const data = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id }),
  });
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  data.set(
    "hash",
    createHmac("sha256", secret)
      .update(
        [...data.entries()].map(([key, value]) => `${key}=${value}`).join("\n")
      )
      .digest("hex")
  );
  return data.toString();
};
const mark = z.object({
  status: z.literal("ok"),
  runId: z.uuid(),
  returnPercent: z.number(),
  fills: z.number(),
});

beforeAll(async () => {
  vi.stubEnv("TELEGRAM_ALLOWED_USER_IDS", "123,234");
  vi.stubEnv("TELEGRAM_BOT_TOKEN", token);
  const fixture = drizzle(client, { schema });
  await migrate(fixture, { migrationsFolder: "./db/migrations" });
  // SAFETY: PGlite runs the same backtest membership queries against the real migration.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  vi.spyOn(Database, "db", "get").mockReturnValue(fixture as never);
}, 20_000);
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await client.close();
});

it("advertises named function arguments while requiring the fields for each run kind", () => {
  const inputSchema = z.toJSONSchema(backtestInput, { io: "input" });
  expect(inputSchema.type).toBe("object");
  expect(inputSchema.properties).toHaveProperty("instruments");
  const request = { strategy: "이동평균 교차", request: "백테스트해 줘" };
  expect(backtestInput.safeParse({ ...request, kind: "new" }).success).toBe(
    false
  );
  expect(backtestInput.safeParse({ ...request, kind: "replay" }).success).toBe(
    false
  );
});

it.skipIf(spawnSync("python3", ["-V"]).status !== 0)(
  "runs generated logic, replays exactly the saved prices, and guards the result to the owner",
  async () => {
    const candles = ["02", "05", "06", "07"].map((day, index) => ({
      at: `2026-01-${day}T06:30:00+00:00`,
      open: String(100 + index * 10),
      high: "135",
      low: "99",
      close: String(101 + index * 10),
      volume: "100",
    }));
    const observedAt = "2026-01-08T00:00:00+00:00";
    vi.mocked(readMarketCandles).mockResolvedValue({
      ...availableMarketCandles.parse({
        status: "available",
        symbol: "005930",
        name: "삼성전자",
        interval: "1d",
        unit: "KRW",
        timeZone: "Asia/Seoul",
        from: "2026-01-02",
        through: "2026-01-07",
        complete: true,
        count: candles.length,
        firstAt: candles[0]?.at,
        lastAt: candles.at(-1)?.at,
        observedAt,
        summary: {
          firstOpen: "100",
          high: "135",
          low: "99",
          lastClose: "131",
          volume: 400,
          changePercent: "31",
        },
        source: candleSource,
        candles,
      }),
      observedAt,
    });
    vi.mocked(runPythonAnalysis).mockImplementation(async ({ code, files }) => {
      const spawned = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          [
            "import sys, json",
            "def load_rows(): return json.load(sys.stdin)",
            "def emit(value): print(json.dumps(value, allow_nan=False))",
            code,
          ].join("\n"),
        ],
        { input: files[0]?.content, encoding: "utf8", timeout: 5000 }
      );
      expect(spawned.stderr).toBe("");
      expect(spawned.status).toBe(0);
      return {
        status: "ok",
        result: z.json().parse(JSON.parse(spawned.stdout)),
      };
    });
    const principal = {
      principalType: "user" as const,
      principalId: owner.userId,
      authenticator: "telegram-pilot",
      attributes: {
        workspaceId: owner.workspaceId,
        conversationChannel: "telegram",
        telegramInviteUserId: "123",
      },
    };
    const auth = { current: principal, initiator: principal };
    const channel = { kind: "channel:telegram" as const, metadata: {} };
    const context = {
      ...dynamicContextFor({ auth, channel }),
      now: new Date(observedAt),
    };
    const tool = await evaluateDynamic(backtest, context);
    if (!isExecutableTool(tool) || !(tool.inputSchema instanceof z.ZodType))
      throw new Error("Expected the private backtest tool.");
    expect(tool.deferred).not.toBe(true);
    const { inputSchema } = tool;
    expect(
      inputSchema.safeParse({
        kind: "new",
        strategy: "삼성전자",
        request: "최근 5년",
        assumptions: "다음 시가",
        instruments: ["삼성전자"],
        from: "2021-01-08",
        through: "2026-01-08",
        feeBps: 0,
        code: "def decide(context): return {'targets': {}}",
      }).error?.issues
    ).toContainEqual(expect.objectContaining({ path: ["through"] }));
    const execute = (input: z.input<typeof backtestInput>, callId: string) =>
      tool.execute(inputSchema.parse(input), {
        ...toolContextFor({ auth, channel, callId }),
        session: {
          id: context.session.id,
          auth,
          parent: undefined,
          turn: { id: "turn-1", sequence: 0 },
        },
      });
    const result = mark.parse(
      await execute(
        {
          kind: "new",
          strategy: "상승률 조건",
          request:
            "당일 상승률이 0.5% 이상이면 삼성전자를 사는 전략을 시험해줘.",
          assumptions: "당일 상승폭이 0.5% 이상이면 매수",
          instruments: ["005930"],
          from: "2026-01-02",
          through: "2026-01-07",
          feeBps: 0,
          parameters: { threshold: 0.005 },
          code: `def decide(context):
    ticker = context["symbols"][0]
    bar = context["history"][ticker][-1]
    if not context["positions"][ticker]["quantity"] and bar["close"] / bar["open"] - 1 >= context["parameters"]["threshold"]:
        return {"targets": {ticker: 1}, "reason": "상승폭 충족"}
    return {"targets": {}}`,
        },
        "initial"
      )
    );
    expect(result.fills).toBe(1);
    const rerun = mark.parse(
      await execute(
        {
          kind: "replay",
          runId: result.runId,
          strategy: "상승률 조건 2%",
          request: "상승률 조건만 2%로 바꿔줘.",
          assumptions: "당일 상승폭이 2% 이상이면 매수",
          parameters: { threshold: 0.02 },
        },
        "comparison"
      )
    );
    expect(rerun.fills).toBe(0);
    expect(readMarketCandles).toHaveBeenCalledOnce();

    const request = (id: number) =>
      GET(
        new Request(
          `https://backtests.example.test/telegram/backtest/${rerun.runId}/data`,
          { headers: { "x-telegram-init-data": launch(id) } }
        ),
        { params: Promise.resolve({ runId: rerun.runId }) }
      );
    const authorized = await request(123);
    expect(authorized.status).toBe(200);
    expect(
      backtestView.parse(await authorized.json()).comparison?.strategy
    ).toBe("상승률 조건");
    expect((await request(234)).status).toBe(404);
    vi.mocked(readMarketCandles).mockResolvedValueOnce({ status: "not_found" });
    const unavailable = z
      .object({ status: z.literal("error"), message: z.string() })
      .parse(
        await execute(
          {
            kind: "new",
            strategy: "데이터 부족",
            request: "삼성전자 일봉을 사용하는 전략을 시험해줘.",
            assumptions: "다음 거래일 시가 체결",
            instruments: ["005930"],
            from: "2026-01-02",
            through: "2026-01-07",
            feeBps: 0,
            code: "def decide(context): return {'targets': {}}",
          },
          "unavailable"
        )
      );
    expect(unavailable.message).toContain("Complete closed daily prices");
    expect(runPythonAnalysis).toHaveBeenCalledTimes(2);
  }
);
