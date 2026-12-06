import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readMarketQuote } from "@agent/lib/market-quotes/toss";

vi.mock("@shared/environment", () => ({
  env: {
    MARKET_QUOTE_GATEWAY_URL: "https://quotes.example.test",
    MARKET_QUOTE_GATEWAY_TOKEN: "test-gateway-token",
    MARKET_QUOTE_CLIENT_ID: "test-id",
    MARKET_QUOTE_CLIENT_SECRET: "test-secret",
  },
}));

const upstream = vi.fn<typeof fetch>();
const signal = new AbortController().signal;

beforeEach(() => {
  upstream.mockReset();
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => vi.unstubAllGlobals());

describe("direct Toss market quotes", () => {
  it("resolves Korean aliases and makes a new provider request each time", async () => {
    upstream.mockResolvedValueOnce(quote("005930", "KRW", "72500"));
    upstream.mockResolvedValueOnce(quote("005930", "KRW", "72600"));

    await expect(readMarketQuote("삼전", false, signal)).resolves.toMatchObject(
      {
        status: "available",
        symbol: "005930",
        price: "72500",
        changePercent: null,
      }
    );
    await expect(
      readMarketQuote("삼성전자", false, signal)
    ).resolves.toMatchObject({
      status: "available",
      symbol: "005930",
      price: "72600",
    });
    expect(upstream).toHaveBeenCalledTimes(2);
    for (const [url, options] of upstream.mock.calls) {
      expect(url).toEqual(
        new URL("https://quotes.example.test/toss/api/v1/prices?symbols=005930")
      );
      expect(options).toMatchObject({
        cache: "no-store",
        redirect: "error",
        headers: {
          authorization: `Basic ${Buffer.from("test-id:test-secret").toString("base64")}`,
          "x-trading-history-gateway-key": "test-gateway-token",
        },
      });
    }
  });

  it("uses the latest previous market day when the percentage move is requested", async () => {
    upstream.mockResolvedValueOnce(quote("NVDA", "USD", "110"));
    upstream.mockResolvedValueOnce(
      Response.json({
        result: {
          candles: [
            candle("2026-11-24T00:00:00-05:00", "90"),
            candle("2026-11-27T00:00:00-05:00", "120"),
            candle("2026-11-25T00:00:00-05:00", "100"),
          ],
        },
      })
    );

    await expect(
      readMarketQuote("엔비디아", true, signal)
    ).resolves.toMatchObject({
      status: "available",
      symbol: "NVDA",
      price: "110",
      changePercent: "10.0000",
    });
    expect(upstream.mock.calls[1]?.[0]).toEqual(
      new URL(
        "https://quotes.example.test/toss/api/v1/candles?symbol=NVDA&interval=1d&count=5&adjusted=true"
      )
    );
  });

  it("uses the index endpoint and skips a provider call for an ambiguous name", async () => {
    await expect(
      readMarketQuote("Berkshire Hathaway", false, signal)
    ).resolves.toMatchObject({
      status: "ambiguous",
    });
    expect(upstream).not.toHaveBeenCalled();
    upstream.mockResolvedValueOnce(quote("KOSPI", undefined, "2400"));

    await expect(
      readMarketQuote("코스피", false, signal)
    ).resolves.toMatchObject({
      status: "available",
      symbol: "KOSPI",
      unit: "POINTS",
      price: "2400",
    });
    expect(upstream.mock.calls[0]?.[0]).toEqual(
      new URL(
        "https://quotes.example.test/toss/api/v1/market-indicators/prices?symbols=KOSPI"
      )
    );
  });

  it("does not quote an unrelated fund on a partial company name", async () => {
    await expect(
      readMarketQuote("버크셔", false, signal)
    ).resolves.toMatchObject({
      status: "ambiguous",
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["SI=F", "JPY=X"])(
    "does not turn %s into an equity ticker",
    async (query) => {
      await expect(readMarketQuote(query, false, signal)).resolves.toEqual({
        status: "not_found",
      });
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  it("reports unavailable when the upstream rate limit is reached", async () => {
    upstream.mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(readMarketQuote("NVDA", false, signal)).resolves.toEqual({
      status: "unavailable",
    });
    expect(upstream).toHaveBeenCalledOnce();
  });
});

function quote(
  symbol: string,
  currency: string | undefined,
  lastPrice: string
) {
  return Response.json({
    result: [
      {
        symbol,
        currency,
        lastPrice,
        timestamp: "2026-11-27T10:30:00-05:00",
      },
    ],
  });
}

function candle(timestamp: string, closePrice: string) {
  return { timestamp, closePrice, currency: "USD" };
}
