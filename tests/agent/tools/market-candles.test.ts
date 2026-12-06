import type * as EveTools from "eve/tools";
import { toolContextFor } from "@tests/helpers/tool-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  availableMarketCandles,
  candleEvidence,
  readMarketCandles,
  readMarketCandleWindow,
  candlesWithWarmup,
} from "@agent/lib/market-quotes/candles";
import {
  dynamicContextFor,
  isExecutableTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";

vi.mock("eve/tools", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveTools>())
);
vi.mock("@shared/environment", () => ({
  env: {
    MARKET_QUOTE_GATEWAY_URL: "https://quotes.example.test",
    MARKET_QUOTE_GATEWAY_TOKEN: "test-gateway-token",
    MARKET_QUOTE_CLIENT_ID: "test-id",
    MARKET_QUOTE_CLIENT_SECRET: "test-secret",
  },
}));

import dynamicCandles from "@agent/tools/get_market_candles";

const fetchCandles = vi.fn<typeof fetch>();
const signal = new AbortController().signal;

beforeEach(() => {
  fetchCandles.mockReset();
  vi.stubGlobal("fetch", fetchCandles);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Toss market candles", () => {
  it("keeps only matching prior bars already returned by a bounded-date request, even if older history fails", async () => {
    const period = {
      kind: "dates" as const,
      from: "2025-11-24",
      through: "2025-11-25",
    };
    const day = (date: number, currency = "USD") =>
      bar(`2025-11-${String(date)}T00:00:00-05:00`, "100", "110", currency);
    const prior = day(20);
    const visible = [day(24), day(25)];
    fetchCandles
      .mockResolvedValueOnce(
        page([prior, day(21, "KRW"), ...visible, day(26)], null)
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const { result, preceding } = await readMarketCandleWindow(
      { query: "NVDA", interval: "1d", period },
      signal,
      3
    );
    if (result.status !== "available")
      throw new Error("Expected two visible bars");
    expect(result.candles.map((item) => item.at)).toEqual(
      visible.map((item) => item.timestamp)
    );
    expect(result).toMatchObject({
      count: 2,
      complete: true,
      summary: {
        volume: 10,
      },
    });
    expect(preceding.map((item) => item.at)).toEqual([prior.timestamp]);
    const history = await candlesWithWarmup(
      result,
      period,
      3,
      signal,
      preceding
    );
    expect(history.map((item) => item.at)).toEqual([
      prior.timestamp,
      ...result.candles.map((item) => item.at),
    ]);
    const next = fetchCandles.mock.calls[1]?.[0];
    expect(next instanceof URL && next.searchParams.get("before")).toBe(
      prior.timestamp
    );
    expect(next instanceof URL && next.searchParams.get("count")).toBe("3");
  });

  it("keeps older bars out of empty visible date ranges", async () => {
    fetchCandles.mockResolvedValueOnce(
      page([bar("2025-11-21T00:00:00-05:00", "100", "110")], null)
    );
    const window = await readMarketCandleWindow(
      {
        query: "NVDA",
        interval: "1d",
        period: { kind: "dates", from: "2025-11-22", through: "2025-11-23" },
      },
      signal,
      200
    );
    expect(window.result.status).toBe("no_data");
    expect(window.preceding).toEqual([]);
    expect(fetchCandles).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      interval: "1d" as const,
      timestamp: "2026-11-30T00:00:00-05:00",
      status: "closed",
    },
    {
      interval: "1d" as const,
      timestamp: "2026-12-01T00:00:00-05:00",
      status: "close_unverified",
    },
    {
      interval: "1m" as const,
      timestamp: "2026-12-01T11:29:00-05:00",
      status: "closed",
    },
    {
      interval: "1m" as const,
      timestamp: "2026-12-01T11:30:00-05:00",
      status: "close_unverified",
    },
  ])(
    "preserves the close status of the $interval bar at $timestamp when the observation is replayed",
    async ({ interval, timestamp, status }) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const observedAt = "2026-12-01T16:30:00.000Z";
      vi.setSystemTime(new Date(observedAt));
      fetchCandles.mockResolvedValueOnce(
        page([bar(timestamp, "100", "115")], null)
      );
      const result = await readMarketCandles(
        { query: "NVDA", interval, period: { kind: "latest", count: 1 } },
        signal
      );
      const stored = availableMarketCandles.parse(result);
      vi.setSystemTime(new Date("2026-12-02T16:30:00.000Z"));
      expect(candleEvidence(stored)).toMatchObject({
        observedAt,
        latestCandleStatus: status,
        summary: {
          lastClose: "115",
          changePercentBasis: "first candle open to last observed candle price",
        },
      });
      const { observedAt: _capturedAt, ...olderReceipt } = stored;
      expect(
        candleEvidence(availableMarketCandles.parse(olderReceipt))
          .latestCandleStatus
      ).toBe("close_unverified");
      expect(
        candleEvidence(olderReceipt, Date.parse(observedAt)).latestCandleStatus
      ).toBe(status);
    }
  );

  it("makes the normal WebChat and research definitions directly callable for a historical close", async () => {
    const caller = {
      principalId: "tester",
      principalType: "user",
      authenticator: "chat-task-worker",
      attributes: {},
    };
    const user = {
      ...caller,
      authenticator: "authjs",
      attributes: { workspaceId: "workspace" },
    };
    const chatContext = dynamicContextFor({
      auth: { current: user, initiator: user },
    });
    const taskContext = dynamicContextFor({
      auth: { current: caller, initiator: caller },
      channel: { kind: "channel:chat-task", metadata: {} },
    });
    const chatTool = await evaluateDynamic(dynamicCandles, chatContext);
    const taskTool = await evaluateDynamic(dynamicCandles, taskContext);
    expect(taskTool).toBeTruthy();
    expect(taskTool).not.toHaveProperty("deferred", true);
    expect(chatTool).toBe(taskTool);
    if (!isExecutableTool(chatTool)) throw new Error("Missing candle tool");
    fetchCandles.mockResolvedValueOnce(
      page([bar("2025-11-25T00:00:00-05:00", "110", "115")], null)
    );
    const result = await chatTool.execute(
      {
        query: "NVDA",
        interval: "1d",
        period: { kind: "dates", from: "2025-11-25", through: "2025-11-25" },
      },
      toolContextFor({
        auth: chatContext.session.auth,
        channel: chatContext.channel,
      })
    );
    expect(result).toMatchObject({
      status: "available",
      count: 1,
      summary: { lastClose: "115" },
    });
    expect(fetchCandles).toHaveBeenCalledTimes(1);
  });

  it("paginates by market-local dates and deduplicates the inclusive cursor", async () => {
    fetchCandles
      .mockResolvedValueOnce(
        page(
          [
            bar("2025-11-25T10:30:00-05:00", "120", "115"),
            bar("2025-11-25T09:30:00-05:00", "100", "110"),
          ],
          "2025-11-25T09:30:00-05:00"
        )
      )
      .mockResolvedValueOnce(
        page(
          [
            bar("2025-11-25T14:30:00Z", "100", "110"),
            bar("2025-11-24T15:30:00-05:00", "80", "90"),
          ],
          "2025-11-24T15:30:00-05:00"
        )
      );

    await expect(
      readMarketCandles(
        {
          query: "엔비디아",
          interval: "1m",
          period: { kind: "dates", from: "2025-11-25", through: "2025-11-25" },
        },
        signal
      )
    ).resolves.toMatchObject({
      status: "available",
      complete: true,
      timeZone: "America/New_York",
      symbol: "NVDA",
      count: 2,
      firstAt: "2025-11-25T09:30:00-05:00",
      lastAt: "2025-11-25T10:30:00-05:00",
      summary: {
        firstOpen: "100",
        lastClose: "115",
        volume: 10,
        changePercent: "15.0000",
      },
    });
    expect(fetchCandles).toHaveBeenCalledTimes(2);
    expect(fetchCandles.mock.calls[0]?.[0]).toEqual(
      new URL(
        "https://quotes.example.test/toss/api/v1/candles?symbol=NVDA&interval=1m&count=200&before=2025-11-25T23%3A59%3A59.999-05%3A00&adjusted=true"
      )
    );
    expect(fetchCandles.mock.calls[1]?.[0]).toEqual(
      new URL(
        "https://quotes.example.test/toss/api/v1/candles?symbol=NVDA&interval=1m&count=200&before=2025-11-25T09%3A30%3A00-05%3A00&adjusted=true"
      )
    );
  });

  it("returns the actual covered range if a later page is rate limited", async () => {
    fetchCandles
      .mockResolvedValueOnce(
        page(
          [bar("2025-11-25T00:00:00-05:00", "100", "110")],
          "2025-11-25T00:00:00-05:00"
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(
      readMarketCandles(
        {
          query: "NVDA",
          interval: "1d",
          period: { kind: "latest", count: 200 },
        },
        signal
      )
    ).resolves.toMatchObject({
      status: "available",
      complete: false,
      count: 1,
      firstAt: "2025-11-25T00:00:00-05:00",
      lastAt: "2025-11-25T00:00:00-05:00",
    });
    expect(fetchCandles).toHaveBeenCalledTimes(2);
  });

  it("reads the dedicated endpoint for an index", async () => {
    const { currency: _, ...indexBar } = bar(
      "2025-11-25T00:00:00+09:00",
      "2400",
      "2410"
    );
    fetchCandles.mockResolvedValueOnce(page([indexBar], null));

    await expect(
      readMarketCandles(
        {
          query: "코스피",
          interval: "1d",
          period: { kind: "latest", count: 1 },
        },
        signal
      )
    ).resolves.toMatchObject({ status: "available", unit: "POINTS", count: 1 });
    expect(fetchCandles.mock.calls[0]?.[0]).toEqual(
      new URL(
        "https://quotes.example.test/toss/api/v1/market-indicators/KOSPI/candles?interval=1d&count=1"
      )
    );
  });
});

function page(
  candles: (Omit<ReturnType<typeof bar>, "currency"> & { currency?: string })[],
  nextBefore: string | null
) {
  return Response.json({ result: { candles, nextBefore } });
}

function bar(
  timestamp: string,
  openPrice: string,
  closePrice: string,
  currency = "USD"
) {
  return {
    timestamp,
    openPrice,
    closePrice,
    highPrice: String(Math.max(Number(openPrice), Number(closePrice))),
    lowPrice: String(Math.min(Number(openPrice), Number(closePrice))),
    volume: "5",
    currency,
  };
}
