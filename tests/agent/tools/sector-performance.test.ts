import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { readSectorPerformance as readSector } from "@agent/lib/market-quotes/sectors";

vi.mock("@shared/environment", () => ({
  env: {
    MARKET_QUOTE_GATEWAY_URL: "https://quotes.example.test",
    MARKET_QUOTE_GATEWAY_TOKEN: "test-gateway-token",
    MARKET_QUOTE_CLIENT_ID: "test-id",
    MARKET_QUOTE_CLIENT_SECRET: "test-secret",
  },
}));

const gateway = "https://quotes.example.test/toss/api/v1/sectors";
const upstream = vi.fn<typeof fetch>();
const routes = new Map<string, Response>();
const signal = new AbortController().signal;
const week = { market: "KR", period: "1w" } as const;
const tech = {
  sectorId: "10",
  name: "IT 하드웨어",
  depth: 0,
  parentSectorId: null,
};
const energy = {
  sectorId: "20",
  name: "에너지",
  depth: 0,
  parentSectorId: null,
};
const chips = {
  sectorId: "100",
  name: "반도체",
  depth: 1,
  parentSectorId: "10",
};
const parts = {
  sectorId: "101",
  name: "스마트폰 부품",
  depth: 1,
  parentSectorId: "10",
};
const oil = { sectorId: "201", name: "정유", depth: 1, parentSectorId: "20" };
const memory = {
  sectorId: "300",
  name: "메모리 반도체",
  depth: 2,
  parentSectorId: "100",
};
const taxonomy = [tech, energy, chips, parts, oil, memory];

let readSectorPerformance: typeof readSector;

beforeEach(async () => {
  vi.resetModules();
  routes.clear();
  upstream
    .mockReset()
    .mockImplementation((input) => Promise.resolve(mockResponse(input)));
  vi.stubGlobal("fetch", upstream);
  ({ readSectorPerformance } =
    await import("@agent/lib/market-quotes/sectors"));
  catalog(taxonomy);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mockResponse(input: Parameters<typeof fetch>[0]) {
  const response = routes.get(new Request(input).url);
  if (!response)
    throw new Error(`Unexpected test URL ${new Request(input).url}`);
  return response.clone();
}

function catalog(sectors: typeof taxonomy) {
  routes.set(gateway, Response.json({ result: { sectors } }));
}

function stocks(sectorId: string, symbols: string[], market = "KR") {
  routes.set(
    `${gateway}/${sectorId}/stocks?marketCountry=${market}`,
    Response.json({
      result: {
        stocks: symbols.map((symbol) => ({
          symbol,
          name: symbol,
          volume: null,
          tradingAmount: null,
          marketCapitalization: null,
          currency: "KRW",
        })),
      },
    })
  );
}

function detail(
  sector: (typeof taxonomy)[number],
  weeklyRate: string | null,
  market = "KR"
) {
  routes.set(
    `${gateway}/${sector.sectorId}?marketCountry=${market}`,
    Response.json({
      result: {
        ...sector,
        summary: null,
        performance: {
          changeRates: ["1d", "1w", "1mo", "3mo", "6mo", "1y"].map(
            (duration) => ({
              duration,
              changeRate: duration === "1w" ? weeklyRate : "0.05",
            })
          ),
        },
      },
    })
  );
}

function countRequests(path: string) {
  return upstream.mock.calls.filter(
    ([input]) => new Request(input).url === gateway + path
  ).length;
}

describe("Toss sector performance", () => {
  it("exposes a model-readable market and trading period with a sector or stock lookup", async () => {
    const { sectorPerformanceInput } =
      await import("@agent/lib/market-quotes/sectors");
    const schema = z.toJSONSchema(sectorPerformanceInput, { io: "input" });
    expect(schema).toMatchObject({
      type: "object",
      required: ["market", "period"],
      properties: {
        market: { enum: ["KR", "US"] },
        period: { enum: ["1d", "1w", "1mo", "3mo", "6mo", "1y"] },
        stock: { type: "string" },
        sector: { type: "string" },
      },
    });
    expect(sectorPerformanceInput.safeParse(week).success).toBe(false);
    expect(
      sectorPerformanceInput.safeParse({ ...week, stock: "삼전" }).success
    ).toBe(true);
    expect(
      sectorPerformanceInput.safeParse({ ...week, sector: "반도체" }).success
    ).toBe(true);
  });

  it.each(["100", "반도체"])(
    "resolves the exact sector %s ahead of overlapping names",
    async (sector) => {
      detail(chips, "-0.0231", "US");
      await expect(
        readSectorPerformance({ sector, market: "US", period: "1w" }, signal)
      ).resolves.toMatchObject({
        status: "available",
        sector: { sectorId: "100", name: "반도체" },
        market: "US",
        period: "1w",
        changePercent: -2.31,
        asOf: null,
      });
      expect(upstream).toHaveBeenCalledTimes(2);
    }
  );

  it("offers both matches for a partial industry name", async () => {
    await expect(
      readSectorPerformance({ ...week, sector: "반도" }, signal)
    ).resolves.toMatchObject({
      status: "choose_sector",
      candidates: [chips, memory],
    });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("caches reference data per market, refreshes performance, and expires the catalog", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T00:00:00Z"));
    stocks("100", ["005930"]);
    stocks("100", ["NVDA"], "US");
    detail(chips, "0.014");
    detail(chips, "-0.017", "US");
    const input = { ...week, sector: "100", stock: "삼성전자" };
    await expect(readSectorPerformance(input, signal)).resolves.toMatchObject({
      changePercent: 1.4,
    });
    detail(chips, "0");
    await expect(readSectorPerformance(input, signal)).resolves.toMatchObject({
      changePercent: 0,
    });
    await expect(
      readSectorPerformance({ ...input, stock: "NVDA", market: "US" }, signal)
    ).resolves.toMatchObject({
      changePercent: -1.7,
      market: "US",
    });

    expect(countRequests("")).toBe(1);
    expect(countRequests("/100/stocks?marketCountry=KR")).toBe(1);
    expect(countRequests("/100/stocks?marketCountry=US")).toBe(1);
    expect(countRequests("/100?marketCountry=KR")).toBe(2);
    vi.setSystemTime(new Date("2026-11-27T01:00:00Z"));
    detail(chips, "0.05");
    await expect(readSectorPerformance(input, signal)).resolves.toMatchObject({
      changePercent: 5,
    });
    expect(countRequests("")).toBe(2);
    expect(countRequests("/100/stocks?marketCountry=KR")).toBe(2);
  });

  it("shares concurrent reference reads even when the initiating chat is cancelled", async () => {
    stocks("100", ["005930"]);
    detail(chips, "0.02");
    const started = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<boolean>();
    const membershipPath = "/100/stocks?marketCountry=KR";
    upstream.mockImplementation(async (input) => {
      if (new Request(input).url === gateway + membershipPath) {
        started.resolve(true);
        await release.promise;
      }
      return mockResponse(input);
    });
    const input = { ...week, sector: "100", stock: "삼전" };
    const controller = new AbortController();
    const first = readSectorPerformance(input, controller.signal);
    const second = readSectorPerformance(input, signal);
    await started.promise;
    controller.abort();
    release.resolve(true);

    await expect(first).resolves.toMatchObject({ status: "unavailable" });
    await expect(second).resolves.toMatchObject({
      status: "available",
      changePercent: 2,
    });
    expect(countRequests("")).toBe(1);
    expect(countRequests(membershipPath)).toBe(1);
    expect(countRequests("/100?marketCountry=KR")).toBe(1);
  });

  it("preserves an unavailable period when other durations have returns", async () => {
    detail(chips, null);
    await expect(
      readSectorPerformance({ ...week, sector: "100" }, signal)
    ).resolves.toMatchObject({ status: "no_data" });
  });

  it("rejects a user-named peer sector whose constituent list excludes the stock", async () => {
    stocks("100", ["000660"]);
    await expect(
      readSectorPerformance(
        { ...week, stock: "삼전", sector: "반도체" },
        signal
      )
    ).resolves.toMatchObject({ status: "not_a_member" });
    expect(countRequests("/100?marketCountry=KR")).toBe(0);
  });

  it("finds the most specific verified descendant and prunes an unrelated branch", async () => {
    stocks("10", ["005930"]);
    stocks("20", []);
    stocks("100", ["000660", "005930"]);
    stocks("101", []);
    stocks("300", ["005930"]);
    detail(memory, "0.035");
    await expect(
      readSectorPerformance({ ...week, stock: "삼성전자" }, signal)
    ).resolves.toMatchObject({
      status: "available",
      sector: memory,
      changePercent: 3.5,
    });
    expect(countRequests("/201/stocks?marketCountry=KR")).toBe(0);
  });

  it("keeps independent verified memberships even at different depths", async () => {
    stocks("10", ["005930"]);
    stocks("20", ["005930"]);
    stocks("100", ["005930"]);
    stocks("101", []);
    stocks("201", ["005930"]);
    stocks("300", ["005930"]);
    const result = await readSectorPerformance(
      { ...week, stock: "삼성전자" },
      signal
    );
    expect(result).toMatchObject({
      status: "choose_sector",
      complete: true,
    });
    if (result.status !== "choose_sector")
      throw new Error("Expected verified sectors");
    expect(result.candidates).toContainEqual(memory);
    expect(result.candidates).toContainEqual(oil);
  });

  it("distinguishes an incomplete membership search from no membership", async () => {
    const many = Array.from({ length: 150 }, (_, i) => ({
      sectorId: String(i),
      name: `업종 ${String(i)}`,
      depth: 0,
      parentSectorId: null,
    }));
    catalog(many);
    for (const sector of many) stocks(sector.sectorId, []);
    let active = 0;
    let maxActive = 0;
    upstream.mockImplementation(async (input) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await setImmediate();
      active -= 1;
      return mockResponse(input);
    });
    const result = await readSectorPerformance(
      { ...week, stock: "삼전" },
      signal
    );
    expect(result).toMatchObject({ status: "choose_sector", complete: false });
    expect(upstream.mock.calls.length - countRequests("")).toBeLessThanOrEqual(
      20
    );
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it("does not turn a rate-limited upstream call into a missing membership", async () => {
    routes.set(
      `${gateway}/100/stocks?marketCountry=KR`,
      new Response(null, { status: 429 })
    );
    await expect(
      readSectorPerformance({ ...week, stock: "삼전", sector: "100" }, signal)
    ).resolves.toMatchObject({ status: "unavailable" });
    stocks("100", ["005930"]);
    detail(chips, "0.02");
    await expect(
      readSectorPerformance({ ...week, stock: "삼전", sector: "100" }, signal)
    ).resolves.toMatchObject({ status: "available", changePercent: 2 });
  });

  it("rejects a provider detail response for a different sector", async () => {
    detail(parts, "0.08");
    const wrongDetail = routes.get(`${gateway}/101?marketCountry=KR`);
    if (!wrongDetail) throw new Error("Missing test detail response");
    routes.set(`${gateway}/100?marketCountry=KR`, wrongDetail);
    await expect(
      readSectorPerformance({ ...week, sector: "100" }, signal)
    ).resolves.toMatchObject({ status: "unavailable" });
  });
});
