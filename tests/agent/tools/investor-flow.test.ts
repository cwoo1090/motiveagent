import type * as EveTools from "eve/tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  availableInvestorFlow,
  emptyInvestorFlow,
  investorFlowEvidence,
  readInvestorFlow,
} from "@agent/lib/market-quotes/investor-flow";
import {
  dynamicContextFor,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";

vi.mock("eve/tools", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveTools>())
);
vi.mock("@shared/environment", () => ({
  env: {
    MARKET_QUOTE_GATEWAY_URL: "https://quotes.example.test",
    MARKET_QUOTE_GATEWAY_TOKEN: "dummy-gateway",
    MARKET_QUOTE_CLIENT_ID: "dummy-id",
    MARKET_QUOTE_CLIENT_SECRET: "dummy-secret",
  },
}));

import dynamicFlow from "@agent/tools/get_investor_flow";
import dynamicSector from "@agent/tools/get_sector_performance";

const fetchFlow = vi.fn<typeof fetch>();
const signal = new AbortController().signal;
const range = { query: "삼성전자", from: "2026-11-27", through: "2026-12-01" };
const volume = { buyVolume: "40", sellVolume: "65", netBuyVolume: "-25" };
const breakdown = {
  financialInvestment: volume,
  insurance: volume,
  trust: volume,
  privateEquityFund: volume,
  bank: volume,
  otherFinancialInstitution: volume,
  pensionFund: volume,
};
function record(date: string) {
  return {
    date,
    updatedAt: `${date}T17:35:00+09:00`,
    foreigner: volume,
    individual: volume,
    institution: { ...volume, breakdown },
    otherCorporation: volume,
    foreignerHolding: {
      holdingQuantity: "150",
      limitQuantity: "300",
      holdingRate: "0.5",
    },
    cfd: null,
  };
}
function page(records: unknown[], nextUntil: string | null = null) {
  return Response.json({ result: { records, nextUntil } });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T23:30:00Z"));
  vi.stubGlobal("fetch", fetchFlow.mockReset());
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("KR investor flow", () => {
  it.each([
    ["authjs", "channel:eve", true],
    ["chat-task-worker", "channel:chat-task", false],
    ["authjs", "channel:linq", null],
    ["telegram-pilot", "channel:telegram", null],
    ["scheduled-worker", "channel:scheduled-run", null],
  ] as const)(
    "exposes market context for %s on %s",
    async (authenticator, kind, deferred) => {
      const caller = {
        principalType: "user",
        principalId: "tester",
        authenticator,
        attributes: { workspaceId: "test-workspace" },
      };
      const context = dynamicContextFor({
        auth: { current: caller, initiator: caller },
        channel: { kind, metadata: {} },
      });
      const tools = await Promise.all([
        evaluateDynamic(dynamicFlow, context),
        evaluateDynamic(dynamicSector, context),
      ]);
      const declaration = z
        .object({ deferred: z.boolean().default(false) })
        .nullable();
      const availability = tools.map(
        (tool) => declaration.parse(tool)?.deferred ?? null
      );
      expect(availability).toEqual([deferred, deferred]);
    }
  );

  it("normalizes documented records, deduplicates inclusive page edges and preserves missing values", async () => {
    const newest = {
      ...record("2026-12-01"),
      updatedAt: "2026-12-01T08:29:00+09:00",
      individual: null,
      otherCorporation: null,
      institution: { ...volume, breakdown: null },
      foreignerHolding: null,
    };
    fetchFlow
      .mockResolvedValueOnce(page([newest, record("2026-11-30")], "2026-11-30"))
      .mockResolvedValueOnce(
        page(
          [record("2026-11-30"), record("2026-11-27"), record("2026-11-26")],
          "2026-11-25"
        )
      );
    const result = availableInvestorFlow.parse(
      await readInvestorFlow(range, signal)
    );
    expect(result.records.map(({ date }) => date)).toEqual([
      "2026-11-27",
      "2026-11-30",
      "2026-12-01",
    ]);
    expect(result.records.at(-1)).toEqual({
      ...newest,
      publication: "provisional",
    });
    expect(result.records[0]).toEqual({
      ...record("2026-11-27"),
      publication: "reported",
    });
    expect(investorFlowEvidence(result)).toMatchObject({
      symbol: "005930",
      unit: "shares",
      complete: true,
      provisionalDays: 1,
      partialDays: 0,
      totals: {
        individual: { reportedDays: 2, netBuyVolume: "-50" },
        foreigner: { reportedDays: 3, netBuyVolume: "-75" },
      },
      institutionBreakdownTotals: {
        pensionFund: { reportedDays: 2, netBuyVolume: "-50" },
      },
    });
    expect(fetchFlow.mock.calls.map(([url]) => url)).toEqual([
      new URL(
        "https://quotes.example.test/toss/api/v1/stocks/005930/investor-trading?count=5&until=2026-12-01"
      ),
      new URL(
        "https://quotes.example.test/toss/api/v1/stocks/005930/investor-trading?count=4&until=2026-11-30"
      ),
    ]);
  });

  it("defaults to a Seoul-local trailing month and accepts a verified alphanumeric KR symbol", async () => {
    fetchFlow.mockResolvedValueOnce(page([]));
    const empty = emptyInvestorFlow.parse(
      await readInvestorFlow({ query: "0001A0" }, signal)
    );
    expect(empty).toMatchObject({
      status: "no_data",
      symbol: "0001A0",
      from: "2026-11-02",
      through: "2026-12-01",
    });
    expect(
      emptyInvestorFlow.safeParse({ ...empty, from: "2026-12-02" }).success
    ).toBe(false);
    expect(
      emptyInvestorFlow.safeParse({ ...empty, status: "unavailable" }).success
    ).toBe(false);
    expect(fetchFlow.mock.calls[0]?.[0]).toEqual(
      new URL(
        "https://quotes.example.test/toss/api/v1/stocks/0001A0/investor-trading?count=30&until=2026-12-01"
      )
    );
  });

  it.each([
    [{ ...range, query: "AAPL" }, "unsupported_instrument"],
    [{ ...range, query: "KOSPI" }, "unsupported_instrument"],
    [{ ...range, query: "Z998ZZ" }, "not_found"],
    [{ ...range, query: "삼성" }, "ambiguous"],
    [{ ...range, from: "2026-12-02" }, "invalid_range"],
    [{ ...range, through: "2026-12-02" }, "invalid_range"],
    [{ ...range, from: "2025-11-30" }, "invalid_range"],
    [{ ...range, from: "2026-02-30" }, "invalid_request"],
  ] as const)("returns %s locally", async (input, status) => {
    await expect(readInvestorFlow(input, signal)).resolves.toMatchObject({
      status,
    });
    expect(fetchFlow).not.toHaveBeenCalled();
  });

  it("distinguishes missing historical fields and preserves exact large signed integer totals", async () => {
    const big = {
      buyVolume: "0",
      sellVolume: "12345678901234567891",
      netBuyVolume: "-12345678901234567891",
    };
    fetchFlow.mockResolvedValueOnce(
      page(
        Array.from({ length: 6 }, (_, i) => {
          const date = `2026-11-${String(25 - i)}`;
          return {
            ...record(date),
            individual: undefined,
            institution: { ...volume, breakdown: undefined },
            foreigner: big,
          };
        })
      )
    );
    const result = availableInvestorFlow.parse(
      await readInvestorFlow({ ...range, from: "2026-11-01" }, signal)
    );
    expect(result.records).toHaveLength(6);
    const evidence = investorFlowEvidence(result);
    expect(evidence).toMatchObject({
      sampleLimited: true,
      partialDays: 6,
      provisionalDays: 0,
      totals: {
        foreigner: { reportedDays: 6, netBuyVolume: "-74074073407407407346" },
        individual: {
          reportedDays: 0,
          netBuyVolume: null,
          buyVolume: null,
          sellVolume: null,
        },
      },
    });
    expect(evidence.records).toHaveLength(5);
  });

  it.each([
    ["stuck cursor", page([record("2026-11-30")], "2026-11-30")],
    ["rate limit", new Response("dummy-secret", { status: 429 })],
  ] as const)("keeps known rows on %s", async (_kind, tail) => {
    fetchFlow
      .mockResolvedValueOnce(page([record("2026-11-30")], "2026-11-30"))
      .mockResolvedValueOnce(tail);
    const result = availableInvestorFlow.parse(
      await readInvestorFlow(range, signal)
    );
    expect(result.complete).toBe(false);
    expect(result.records.map(({ date }) => date)).toEqual(["2026-11-30"]);
    expect(fetchFlow).toHaveBeenCalledTimes(2);
  });

  it("bounds request count when every page makes minimal progress", async () => {
    for (let i = 0; i < 6; i++) {
      const date = `2026-11-${String(30 - i)}`;
      fetchFlow.mockResolvedValueOnce(page([record(date)], date));
    }
    const result = availableInvestorFlow.parse(
      await readInvestorFlow(
        { query: "005930", from: "2025-12-01", through: "2026-12-01" },
        signal
      )
    );
    expect(result.complete).toBe(false);
    expect(result.records).toHaveLength(6);
    expect(fetchFlow).toHaveBeenCalledTimes(6);
    expect(
      fetchFlow.mock.calls.every(
        ([url]) => url instanceof URL && url.searchParams.get("count") === "100"
      )
    ).toBe(true);
  });

  it.each([
    ["HTTP error", new Response("dummy-secret", { status: 503 })],
    [
      "wrong shape",
      Response.json({ result: { investors: [{ token: "dummy-secret" }] } }),
    ],
    [
      "fractional shares",
      page([
        {
          ...record("2026-11-30"),
          foreigner: { ...volume, netBuyVolume: "-2.5" },
        },
      ]),
    ],
  ] as const)("sanitizes %s", async (_kind, response) => {
    fetchFlow.mockResolvedValueOnce(response);
    const result = await readInvestorFlow(range, signal);
    expect(result.status).toBe("unavailable");
    expect(JSON.stringify(result)).not.toContain("dummy");
  });
});
