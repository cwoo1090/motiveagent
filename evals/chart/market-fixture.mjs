// The chart eval supervisor binds only its market provider to this synthetic
// domain. Keep the real model transport and local Eve channel unchanged.
const originalFetch = globalThis.fetch;
const candles = [
  [26, 105_000, 900],
  [25, 102_000, 9_000],
  [24, 103_000, 1_300],
  [21, 104_000, 1_200],
  [20, 99_000, 1_500],
  [19, 102_000, 7_000],
  [18, 101_000, 1_000],
  [17, 100_000, 800],
].map(([day, close, volume]) => ({
  timestamp: `2025-11-${String(day)}T00:00:00.000Z`,
  openPrice: String(close - 100),
  highPrice: String(close + 300),
  lowPrice: String(close - 400),
  closePrice: String(close),
  volume: String(volume),
  currency: "KRW",
}));

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://chart-eval.invalid")
    return originalFetch(input, init);
  if (
    url.pathname !== "/toss/api/v1/candles" ||
    url.searchParams.get("symbol") !== "005930" ||
    url.searchParams.get("interval") !== "1d"
  )
    return Promise.resolve(new Response(null, { status: 404 }));

  const before = url.searchParams.get("before");
  const available = candles.filter(
    ({ timestamp }) => !before || Date.parse(timestamp) <= Date.parse(before)
  );
  const page = available.slice(0, Number(url.searchParams.get("count")));
  return Promise.resolve(
    Response.json({
      result: {
        candles: page,
        nextBefore:
          page.length < available.length ? page.at(-1)?.timestamp : null,
      },
    })
  );
};
