import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/charts/[chartId]/[[...resource]]/route";
import { getAuthSession } from "@db/services/auth/session";
import { readWorkspacePriceChart } from "@db/services/price-charts";
import { accessScopeForUser } from "@shared/identity/access-scope";
import {
  buildChartSnapshot,
  candleSource,
  type PriceChartSnapshot,
} from "@shared/telegram-chart/contract";
import { chartHistoryPage } from "@shared/telegram-chart/history";
import { investorFlowSource } from "@shared/telegram-chart/investor-flow";
import { authSessionFor } from "@tests/helpers/auth-session";

vi.mock(import("@db/services/auth/session"), () => ({
  getAuthSession: vi.fn<typeof getAuthSession>(),
}));
vi.mock(import("@db/services/price-charts"), () => ({
  readWorkspacePriceChart: vi.fn<typeof readWorkspacePriceChart>(),
}));
vi.mock("@shared/environment", () => ({
  env: {
    MARKET_QUOTE_GATEWAY_URL: "https://gateway.example.test",
    MARKET_QUOTE_GATEWAY_TOKEN: "test-gateway",
    MARKET_QUOTE_CLIENT_ID: "test-client",
    MARKET_QUOTE_CLIENT_SECRET: "test-secret",
  },
}));

const upstream = vi.fn<typeof fetch>();
const id = randomUUID();
const owner = authSessionFor({
  id: "reader",
  phoneNumber: "+12025550123",
  phoneNumberVerified: true,
});
const originalId = { chartId: id, resource: ["history"] };
const day = (index: number) => new Date(Date.UTC(2025, 0, index)).toISOString();
const price = (at: string) => ({
  at,
  open: 100,
  high: 105,
  low: 97,
  close: 102,
  volume: 123,
});
function chart(times: string[], extra: Partial<PriceChartSnapshot> = {}) {
  const end = times.at(-1);
  if (!end) throw new Error("Expected fixture candles.");
  return buildChartSnapshot({
    symbol: "005930",
    name: "삼성전자",
    unit: "KRW",
    interval: "1d",
    timeZone: "Asia/Seoul",
    period: { kind: "latest", count: 1 },
    from: null,
    through: null,
    complete: true,
    visibleFrom: end,
    candles: times.map(price),
    movingAverages: [],
    source: candleSource,
    ...extra,
  });
}
function providerBar(at: string, currency: string | undefined = "KRW") {
  return {
    timestamp: at,
    openPrice: "100",
    highPrice: "105",
    lowPrice: "97",
    closePrice: "102",
    volume: "123",
    currency,
  };
}
function served(at: string, extra = "") {
  const request = new Request(
    "https://example.test/charts/" +
      id +
      "/history?before=" +
      encodeURIComponent(at) +
      extra
  );
  return GET(request, { params: Promise.resolve(originalId) });
}
const volume = { buyVolume: "10", sellVolume: "10", netBuyVolume: "0" };
function flowRecord(date: string) {
  return {
    date,
    updatedAt: date + "T17:00:00+09:00",
    individual: null,
    foreigner: volume,
    institution: { ...volume, netBuyVolume: "-12" },
  };
}
function withFlow(times: string[]) {
  const snapshot = chart(times);
  const selected = snapshot.visibleFrom.slice(0, 10);
  return chart(times, {
    investorFlow: {
      unit: "shares",
      investors: ["foreigner", "individual"],
      complete: false,
      source: investorFlowSource,
      rows: [
        {
          date: selected,
          updatedAt: selected + "T17:00:00+09:00",
          publication: "partial",
          individual: null,
          institution: 0,
          foreigner: 2,
          otherCorporation: null,
        },
      ],
    },
  });
}
beforeEach(() => {
  vi.stubGlobal("fetch", upstream);
  upstream.mockReset();
  vi.mocked(getAuthSession).mockReset().mockResolvedValue(owner);
  vi.mocked(readWorkspacePriceChart).mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("private chart history", () => {
  it("checks chart ownership before inspecting the cursor or contacting the market gateway", async () => {
    vi.mocked(getAuthSession).mockResolvedValueOnce(null);
    expect((await served(day(1))).status).toBe(404);
    expect(readWorkspacePriceChart).not.toHaveBeenCalled();
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(null);
    expect((await served("invalid")).status).toBe(404);
    expect(readWorkspacePriceChart).toHaveBeenCalledWith(
      accessScopeForUser("better-auth:reader"),
      id
    );
    expect(upstream).not.toHaveBeenCalled();
  });
  it("rejects ambiguous, forward and substituted-scope queries", async () => {
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(chart([day(1)]));
    for (const [date, extra] of [
      ["not-a-date", ""],
      [day(2), ""],
      [day(1), "&symbol=SPY"],
      [day(1), "&before=2020-01-01"],
      [day(1), "&warmup=1001"],
      [day(1), "&warmup=2&warmup=3"],
      [day(1), "&warmup=-3"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const response = await served(date ?? "", extra);
      expect(response.status).toBe(400);
    }
    expect(upstream).not.toHaveBeenCalled();
  });
  it("pages immutable stored candles first, even when fewer than a full page remain", async () => {
    const dates = Array.from({ length: 85 }, (_, i) => day(i + 1));
    const snapshot = chart(dates);
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(snapshot);
    const response = await served(day(85));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const first = chartHistoryPage.parse(await response.json());
    expect(first.candles).toEqual(snapshot.candles.slice(24, -1));
    expect(first.nextBefore).toBe(day(25));
    expect(first.investorFlowRows).toEqual([]);
    expect(first.flowStatus).toBeNull();
    const second = chartHistoryPage.parse(await (await served(day(25))).json());
    expect(second.candles).toEqual(snapshot.candles.slice(0, 24));
    expect(second.nextBefore).toBe(day(1));
    expect(upstream).not.toHaveBeenCalled();
  });
  it("uses the signed chart identity, excludes cursor overlap and deduplicates exchange dates", async () => {
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(chart([day(10)]));
    upstream.mockResolvedValueOnce(
      Response.json({
        result: {
          candles: [
            providerBar(day(10)),
            providerBar(day(9)),
            providerBar("2025-01-08T23:00:00Z"),
            providerBar(day(7)),
          ],
          nextBefore: null,
        },
      })
    );
    const result = chartHistoryPage.parse(await (await served(day(10))).json());
    expect(result.candles.map((bar) => bar.at)).toEqual([day(7), day(9)]);
    expect(result.nextBefore).toBeNull();
    const endpoint = upstream.mock.calls[0]?.[0];
    if (!(endpoint instanceof URL)) throw new Error("Expected a gateway URL");
    expect(endpoint.pathname).toBe("/toss/api/v1/candles");
    expect(Object.fromEntries(endpoint.searchParams)).toEqual({
      symbol: "005930",
      interval: "1d",
      count: "61",
      before: "2025-01-09T23:59:59.999Z",
      adjusted: "true",
    });
  });
  it("seeds long indicators from the archive without consuming the next visible page", async () => {
    const snapshot = chart(Array.from({ length: 300 }, (_, i) => day(i + 1)));
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(snapshot);
    const page = chartHistoryPage.parse(
      await (await served(day(300), "&warmup=210")).json()
    );
    expect(page.candles).toEqual(snapshot.candles.slice(239, 299));
    expect(page.warmupCandles).toEqual(snapshot.candles.slice(29, 239));
    expect(page.nextBefore).toBe(day(240));
    expect(upstream).not.toHaveBeenCalled();
  });
  it("extends seeds past the stored archive, keeping seed failures separate from valid prices", async () => {
    const snapshot = chart([day(8), day(9), day(10)]);
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(snapshot);
    upstream.mockResolvedValueOnce(
      Response.json({
        result: {
          candles: [
            providerBar(day(8)),
            providerBar(day(7)),
            providerBar(day(6)),
          ],
          nextBefore: null,
        },
      })
    );
    const page = chartHistoryPage.parse(
      await (await served(day(10), "&warmup=200")).json()
    );
    expect(page.candles).toEqual(snapshot.candles.slice(0, 2));
    expect(page.nextBefore).toBe(day(8));
    expect(page.warmupCandles?.map((bar) => bar.at)).toEqual([day(6), day(7)]);
    expect(page.warmupUnavailable).toBeUndefined();
    upstream.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const partial = chartHistoryPage.parse(
      await (await served(day(10), "&warmup=200")).json()
    );
    expect(partial).toMatchObject({
      candles: page.candles,
      nextBefore: page.nextBefore,
      warmupCandles: [],
      warmupUnavailable: true,
    });
  });
  it("keeps a continuation for an overfilled last price page and makes progress across inclusive overlap", async () => {
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(chart([day(100)]));
    const older = Array.from({ length: 61 }, (_, i) =>
      providerBar(day(99 - i))
    );
    upstream.mockResolvedValueOnce(
      Response.json({ result: { candles: older, nextBefore: null } })
    );
    const first = chartHistoryPage.parse(await (await served(day(100))).json());
    expect(first.candles).toHaveLength(60);
    expect(first.nextBefore).toBe(day(40));
    upstream
      .mockResolvedValueOnce(
        Response.json({
          result: { candles: [providerBar(day(40))], nextBefore: day(39) },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          result: { candles: [providerBar(day(39))], nextBefore: null },
        })
      );
    const second = chartHistoryPage.parse(await (await served(day(40))).json());
    expect(second.candles.map((candle) => candle.at)).toEqual([day(39)]);
    expect(second.nextBefore).toBeNull();
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("reads flow across long suspensions with bounded calendar windows", async () => {
    const dates = ["2023-01-02", "2025-02-03", "2025-02-04"];
    const snapshot = withFlow(dates.map((date) => date + "T00:00:00.000Z"));
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(snapshot);
    upstream
      .mockResolvedValueOnce(
        Response.json({
          result: { records: [flowRecord("2023-01-02")], nextUntil: null },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          result: { records: [flowRecord("2025-02-03")], nextUntil: null },
        })
      );
    const result = chartHistoryPage.parse(
      await (await served(snapshot.visibleFrom)).json()
    );
    expect(result.investorFlowRows.map((row) => row.date)).toEqual(
      dates.slice(0, 2)
    );
    expect(
      upstream.mock.calls.map(
        ([endpoint]) =>
          endpoint instanceof URL && endpoint.searchParams.get("count")
      )
    ).toEqual(["1", "1"]);
  });

  it("paginates index minute history by instant (including across a session boundary)", async () => {
    const boundary = "2025-01-10T00:00:00Z";
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(
      chart([boundary], {
        symbol: "KOSPI",
        unit: "POINTS",
        interval: "1m",
        name: "코스피",
      })
    );
    const previous = "2025-01-09T06:29:00.000Z";
    upstream.mockResolvedValueOnce(
      Response.json({
        result: {
          candles: [providerBar(boundary), providerBar(previous)],
          nextBefore: previous,
        },
      })
    );
    const page = chartHistoryPage.parse(await (await served(boundary)).json());
    expect(page.candles.map((bar) => bar.at)).toEqual([previous]);
    expect(page.nextBefore).toBe(previous);
    const endpoint = upstream.mock.calls[0]?.[0];
    if (!(endpoint instanceof URL)) throw new Error("Expected a gateway URL");
    expect(endpoint.pathname).toBe(
      "/toss/api/v1/market-indicators/KOSPI/candles"
    );
    expect(endpoint.searchParams.get("count")).toBe("121");
    expect(endpoint.searchParams.has("adjusted")).toBe(false);
    expect(endpoint.searchParams.has("symbol")).toBe(false);
  });
  it("treats provider errors and stalled overlap cursors as retryable, not as end of history", async () => {
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(chart([day(10)]));
    upstream
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(
        Response.json({
          result: { candles: [providerBar(day(10))], nextBefore: day(10) },
        })
      )
      .mockResolvedValueOnce(
        Response.json({ result: { candles: [], nextBefore: null } })
      );
    expect((await served(day(10))).status).toBe(503);
    expect((await served(day(10))).status).toBe(503);
    expect(
      chartHistoryPage.parse(await (await served(day(10))).json())
    ).toMatchObject({ candles: [], nextBefore: null });
  });
  it("preserves zero, missing data and publication metadata, while allowing flow-only retry", async () => {
    const snapshot = withFlow([day(7), day(8), day(9), day(10)]);
    vi.mocked(readWorkspacePriceChart).mockResolvedValue(snapshot);
    upstream
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        Response.json({
          result: {
            records: [flowRecord("2025-01-09"), flowRecord("2025-01-07")],
            nextUntil: null,
          },
        })
      );
    const failed = chartHistoryPage.parse(await (await served(day(10))).json());
    expect(failed).toMatchObject({
      candles: snapshot.candles.slice(0, 3),
      flowStatus: "unavailable",
      investorFlowRows: [],
    });
    const retry = chartHistoryPage.parse(await (await served(day(10))).json());
    expect(retry.flowStatus).toBe("partial");
    expect(retry.investorFlowRows.map(({ date }) => date)).toEqual([
      "2025-01-07",
      "2025-01-09",
    ]);
    expect(retry.investorFlowRows[0]).toMatchObject({
      foreigner: 0,
      individual: null,
      institution: -12,
      publication: "partial",
      updatedAt: "2025-01-07T17:00:00+09:00",
    });
    expect(snapshot.investorFlow?.rows[0]?.foreigner).toBe(2);
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});
