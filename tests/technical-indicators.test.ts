import { describe, expect, it } from "vitest";

import {
  calculateAnchoredVolumeWeightedAveragePrice,
  calculateAverageTrueRange,
  calculateBollingerBands,
  calculateEnvelope,
  calculateExponentialMovingAverage,
  calculateIchimoku,
  calculateMacd,
  calculateOnBalanceVolume,
  calculateParabolicSar,
  calculatePriceChannel,
  calculateRelativeStrengthIndex,
  calculateSimpleMovingAverage,
  calculateSimpleMovingAveragePoints,
  calculateStochasticOscillator,
  calculateSupertrend,
  calculateTechnicalIndicators,
  calculateVolumeProfile,
  calculateVolumeWeightedAveragePrice,
  calculateWilliamsFractal,
  genericTechnicalIndicatorTypes,
  getTechnicalIndicatorWarmupCount,
  normalizeMarketCandles,
  specialTechnicalIndicatorTypes,
  technicalIndicatorRegistry,
  type MarketCandle,
  type TechnicalIndicatorRequest,
} from "@shared/telegram-chart/technical-indicators";

function candle(day: number, close: string): MarketCandle {
  return {
    close,
    high: close,
    low: close,
    open: close,
    timestamp: `2026-07-${String(day).padStart(2, "0")}T09:00:00+09:00`,
    volume: "100",
  };
}

describe("technical indicators", () => {
  it("normalizes newest-first candles and removes inclusive-page duplicates", () => {
    const duplicate = candle(2, "20");
    expect(
      normalizeMarketCandles([
        candle(3, "30"),
        duplicate,
        duplicate,
        candle(1, "10"),
      ]).map((item) => item.close)
    ).toEqual(["10", "20", "30"]);
  });

  it("calculates an exact decimal SMA after the warm-up window", () => {
    const result = calculateSimpleMovingAverage(
      [candle(4, "4.4"), candle(3, "3.3"), candle(2, "2.2"), candle(1, "1.1")],
      3
    );

    expect(result.points).toEqual([
      { timestamp: candle(3, "0").timestamp, value: "2.2" },
      { timestamp: candle(4, "0").timestamp, value: "3.3" },
    ]);
  });

  it("applies the same exact SMA calculation to another indicator series", () => {
    const result = calculateSimpleMovingAveragePoints(
      [
        { timestamp: candle(3, "0").timestamp, value: "3.3" },
        { timestamp: candle(1, "0").timestamp, value: "1.1" },
        { timestamp: candle(2, "0").timestamp, value: "2.2" },
      ],
      2
    );

    expect(result).toEqual([
      { timestamp: candle(2, "0").timestamp, value: "1.65" },
      { timestamp: candle(3, "0").timestamp, value: "2.75" },
    ]);
  });

  it("rounds inputs with more than 18 decimal places without overflowing", () => {
    const result = calculateSimpleMovingAverage(
      [
        candle(1, "1.123456789012345678901"),
        candle(2, "2.123456789012345678901"),
      ],
      2
    );

    expect(result.points[0]?.value).toBe("1.623456789012345679");
  });

  it("seeds an EMA with an SMA and weights later closes exponentially", () => {
    const result = calculateExponentialMovingAverage(
      [candle(4, "4"), candle(3, "3"), candle(2, "2"), candle(1, "1")],
      3
    );

    expect(result.points).toEqual([
      { timestamp: candle(3, "0").timestamp, value: "2" },
      { timestamp: candle(4, "0").timestamp, value: "3" },
    ]);
  });

  it("calculates Bollinger Bands with population standard deviation", () => {
    const result = calculateBollingerBands(
      [candle(3, "3"), candle(2, "2"), candle(1, "1")],
      3,
      2
    );

    expect(result.middlePoints[0]?.value).toBe("2");
    expect(result.upperPoints[0]?.value).toBe("3.63299316");
    expect(result.lowerPoints[0]?.value).toBe("0.36700684");
  });

  it("collapses Bollinger Bands when prices are constant", () => {
    const result = calculateBollingerBands(
      [candle(3, "5"), candle(2, "5"), candle(1, "5")],
      3,
      2
    );

    expect(result.lowerPoints[0]?.value).toBe("5");
    expect(result.middlePoints[0]?.value).toBe("5");
    expect(result.upperPoints[0]?.value).toBe("5");
  });

  it("uses the registered calculator and rejects arbitrary periods", () => {
    const [result] = calculateTechnicalIndicators(
      [candle(1, "1"), candle(2, "2"), candle(3, "3")],
      [{ period: 2, type: "sma" }]
    );
    expect(result?.type).toBe("sma");
    if (result?.type !== "sma") throw new Error("Expected an SMA result");
    expect(result.points.at(-1)?.value).toBe("2.5");

    expect(() => calculateSimpleMovingAverage([candle(1, "1")], 1001)).toThrow(
      "SMA period"
    );
  });

  it("seeds a 224-bar EMA after 223 hidden candles and weights the next close", () => {
    const bars = Array.from({ length: 225 }, (_, index) => {
      const bar = candle(1, index === 224 ? "337.5" : String(index + 1));
      bar.timestamp = new Date(Date.UTC(2025, 0, index + 1)).toISOString();
      return bar;
    });
    const request = { type: "ema", period: 224 } as const;
    expect(getTechnicalIndicatorWarmupCount(request)).toBe(223);
    expect(
      calculateExponentialMovingAverage(bars.slice(0, 223), 224).points
    ).toEqual([]);
    const [series] = calculateTechnicalIndicators(bars, [request]);
    if (series?.type !== "ema") throw new Error("Expected an EMA result");
    expect(series.points).toEqual([
      { timestamp: bars[223]?.timestamp, value: "112.5" },
      { timestamp: bars[224]?.timestamp, value: "114.5" },
    ]);
  });

  it("retains legacy one-bar SMA and limits larger periods to standalone averages", () => {
    const bar = candle(1, "3.125");
    expect(calculateSimpleMovingAverage([bar], 1).points).toEqual([
      { timestamp: bar.timestamp, value: bar.close },
    ]);
    expect(calculateSimpleMovingAverage([], 1_000).points).toEqual([]);
    expect(calculateExponentialMovingAverage([], 1_000).points).toEqual([]);
    expect(() => calculateExponentialMovingAverage([], 1_001)).toThrow(
      "EMA period"
    );
    expect(() => calculateExponentialMovingAverage([], 1)).toThrow(
      "EMA period"
    );
    expect(() => calculateBollingerBands([], 201)).toThrow(
      "Bollinger Bands period"
    );
  });

  it("reports the hidden candle count required before the visible window", () => {
    expect(
      getTechnicalIndicatorWarmupCount({
        period: 20,
        standardDeviations: 2,
        type: "bollinger",
      })
    ).toBe(19);
    expect(
      getTechnicalIndicatorWarmupCount({
        fastPeriod: 12,
        signalPeriod: 9,
        slowPeriod: 26,
        type: "macd",
      })
    ).toBe(33);
    expect(
      getTechnicalIndicatorWarmupCount({
        dPeriod: 3,
        kPeriod: 14,
        smoothKPeriod: 3,
        type: "stochastic",
      })
    ).toBe(17);
    expect(getTechnicalIndicatorWarmupCount({ type: "obv" })).toBe(200);
    expect(
      getTechnicalIndicatorWarmupCount({
        multiplier: 3,
        period: 10,
        type: "supertrend",
      })
    ).toBe(9);
    expect(
      getTechnicalIndicatorWarmupCount({
        percentage: 10,
        period: 20,
        type: "envelope",
      })
    ).toBe(19);
    expect(
      getTechnicalIndicatorWarmupCount({
        accelerationStep: 0.02,
        initialAcceleration: 0.02,
        maxAcceleration: 0.2,
        type: "parabolic_sar",
      })
    ).toBe(200);
    expect(
      getTechnicalIndicatorWarmupCount({
        period: 20,
        type: "price_channel",
      })
    ).toBe(19);
    expect(getTechnicalIndicatorWarmupCount({ type: "vwap" })).toBe(200);
  });

  it("calculates Wilder RSI and handles a neutral flat market", () => {
    const result = calculateRelativeStrengthIndex(
      ["1", "2", "3", "2", "3"].map((close, index) => candle(index + 1, close)),
      3
    );
    const flat = calculateRelativeStrengthIndex(
      ["5", "5", "5", "5"].map((close, index) => candle(index + 1, close)),
      3
    );

    expect(result.points.map((point) => point.value)).toEqual([
      "66.66666667",
      "77.77777778",
    ]);
    expect(flat.points[0]?.value).toBe("50");
  });

  it("calculates MACD, signal, and histogram series", () => {
    const result = calculateMacd(
      ["1", "2", "3", "4", "5"].map((close, index) => candle(index + 1, close)),
      2,
      3,
      2
    );

    expect(result.macdPoints.map((point) => point.value)).toEqual([
      "0.5",
      "0.5",
      "0.5",
    ]);
    expect(result.signalPoints.map((point) => point.value)).toEqual([
      "0.5",
      "0.5",
    ]);
    expect(result.histogramPoints.map((point) => point.value)).toEqual([
      "0",
      "0",
    ]);
  });

  it("calculates slow stochastic %K and %D in a bounded range", () => {
    const result = calculateStochasticOscillator(
      ["1", "2", "3", "4", "5", "6"].map((close, index) =>
        candle(index + 1, close)
      ),
      3,
      2,
      2
    );

    expect(result.kPoints.map((point) => point.value)).toEqual([
      "100",
      "100",
      "100",
    ]);
    expect(result.dPoints.map((point) => point.value)).toEqual(["100", "100"]);
  });

  it("calculates Wilder ATR from true ranges", () => {
    const candles = ["10", "11", "12", "13"].map((close, index) => {
      const bar = candle(index + 1, close);
      bar.high = String(Number(close) + 1);
      bar.low = String(Number(close) - 1);
      return bar;
    });

    expect(
      calculateAverageTrueRange(candles, 3).points.map((point) => point.value)
    ).toEqual(["2", "2"]);
  });

  it("calculates OBV from close direction and volume", () => {
    const result = calculateOnBalanceVolume(
      ["1", "2", "1", "1", "3"].map((close, index) => candle(index + 1, close))
    );

    expect(result.points.map((point) => point.value)).toEqual([
      "0",
      "100",
      "0",
      "0",
      "100",
    ]);
  });

  it("calculates shared price overlays with canonical defaults", () => {
    const candles = ["1", "2", "3"].map((close, index) =>
      candle(index + 1, close)
    );
    const envelope = calculateEnvelope(candles, 2, 10);
    const channel = calculatePriceChannel(candles, 3);
    const supertrend = calculateSupertrend(candles, 2, 1);
    const sar = calculateParabolicSar(candles);
    const vwap = calculateVolumeWeightedAveragePrice(candles);

    expect(envelope.middlePoints.map((point) => point.value)).toEqual([
      "1.5",
      "2.5",
    ]);
    expect(envelope.upperPoints.map((point) => point.value)).toEqual([
      "1.65",
      "2.75",
    ]);
    expect(envelope.lowerPoints.map((point) => point.value)).toEqual([
      "1.35",
      "2.25",
    ]);
    expect(channel.upperPoints[0]?.value).toBe("3");
    expect(channel.middlePoints[0]?.value).toBe("2");
    expect(channel.lowerPoints[0]?.value).toBe("1");
    expect(supertrend.upPoints.map((point) => point.value)).toEqual([
      "1.5",
      "2.25",
    ]);
    expect(supertrend.downPoints).toEqual([]);
    expect(sar.points.map((point) => point.value)).toEqual(["1", "1", "1"]);
    expect(vwap.points.map((point) => point.value)).toEqual(["1", "1.5", "2"]);
  });

  it("registers the shared price overlays and validates their parameters", () => {
    const result = calculateTechnicalIndicators(
      [candle(1, "1"), candle(2, "2"), candle(3, "3")],
      [
        { multiplier: 1, period: 2, type: "supertrend" },
        { percentage: 10, period: 2, type: "envelope" },
        {
          accelerationStep: 0.02,
          initialAcceleration: 0.02,
          maxAcceleration: 0.2,
          type: "parabolic_sar",
        },
        { period: 2, type: "price_channel" },
        { type: "vwap" },
      ]
    );

    expect(result.map((series) => series.type)).toEqual([
      "supertrend",
      "envelope",
      "parabolic_sar",
      "price_channel",
      "vwap",
    ]);
    expect(() => calculateEnvelope([candle(1, "1")], 20, 200)).toThrow(
      "Envelope percentage"
    );
  });

  it("calculates every special chart study in the shared engine", () => {
    const candles = waveCandles(180);
    const ichimoku = calculateIchimoku(candles);
    const fractal = calculateWilliamsFractal(candles);
    const anchoredVwap = calculateAnchoredVolumeWeightedAveragePrice(candles);
    const profile = calculateVolumeProfile(candles);

    expect(ichimoku.conversionPoints.length).toBeGreaterThan(0);
    expect(ichimoku.basePoints.length).toBeGreaterThan(0);
    expect(ichimoku.spanAPoints.length).toBeGreaterThan(0);
    expect(ichimoku.spanBPoints.length).toBeGreaterThan(0);
    expect(ichimoku.laggingPoints.length).toBeGreaterThan(0);
    expect(
      fractal.highPoints.length + fractal.lowPoints.length
    ).toBeGreaterThan(0);
    expect(anchoredVwap.anchorTimestamp).toBe(candles[0]?.timestamp);
    expect(anchoredVwap.points).toEqual(
      calculateVolumeWeightedAveragePrice(candles).points
    );
    expect(profile.bins).toHaveLength(7);
    expect(
      profile.bins.reduce((sum, bin) => sum + Number(bin.value), 0)
    ).toBeCloseTo(
      candles.reduce((sum, item) => sum + Number(item.volume), 0),
      5
    );
    expect(
      profile.bins.every(
        (bin) =>
          /^-?\d+(?:\.\d+)?$/.test(bin.bottom) &&
          /^-?\d+(?:\.\d+)?$/.test(bin.top) &&
          /^-?\d+(?:\.\d+)?$/.test(bin.value)
      )
    ).toBe(true);
  });

  it("registers special studies and keeps their warm-up bounded", () => {
    const requests: TechnicalIndicatorRequest[] = [
      {
        basePeriod: 26,
        conversionPeriod: 9,
        displacement: 26,
        spanBPeriod: 52,
        type: "ichimoku",
      },
      { period: 2, type: "williams_fractal" },
      { type: "anchored_vwap" },
      { binCount: 7, type: "volume_profile" },
    ];
    const results = calculateTechnicalIndicators(waveCandles(180), requests);

    expect(results.map((result) => result.type)).toEqual(
      specialTechnicalIndicatorTypes
    );
    expect(requests.map(getTechnicalIndicatorWarmupCount)).toEqual([
      77, 2, 0, 0,
    ]);
    expect(Object.keys(technicalIndicatorRegistry)).toEqual(
      expect.arrayContaining([...specialTechnicalIndicatorTypes])
    );
  });

  it("calculates every generic lower-panel indicator as named decimal series", () => {
    const candles = waveCandles(180);
    const requests: TechnicalIndicatorRequest[] = [
      { period: 10, type: "mass_index" },
      { period: 12, type: "momentum" },
      { fastPeriod: 5, slowPeriod: 10, type: "volume_oscillator" },
      {
        period: 20,
        standardDeviations: 2,
        type: "bollinger_percent_b",
      },
      {
        period: 20,
        standardDeviations: 2,
        type: "bollinger_bandwidth",
      },
      {
        dPeriod: 3,
        kPeriod: 3,
        rsiPeriod: 14,
        stochasticPeriod: 14,
        type: "stochastic_rsi",
      },
      { period: 14, type: "williams_r" },
      { period: 20, type: "disparity" },
      { period: 21, type: "intraday_intensity" },
      { fastPeriod: 3, slowPeriod: 10, type: "chaikin_oscillator" },
      { period: 18, type: "trix" },
      { fastPeriod: 10, slowPeriod: 21, type: "price_oscillator" },
      { type: "ad_line" },
      { period: 14, type: "adx" },
      { period: 20, signalPeriod: 20, type: "cci" },
      { period: 14, type: "dmi" },
      { period: 14, type: "mfi" },
      { period: 12, type: "roc" },
      { momentumPeriod: 5, period: 14, type: "rmi" },
    ];
    const results = calculateTechnicalIndicators(candles, requests);

    expect(results.map((result) => result.type)).toEqual(
      genericTechnicalIndicatorTypes
    );
    for (const result of results) {
      expect("series" in result).toBe(true);
      if (!("series" in result)) continue;
      expect(result.series.length).toBeGreaterThan(0);
      for (const series of result.series) {
        expect(series.points.length).toBeGreaterThan(0);
        expect(
          series.points.every((point) => /^-?\d+(?:\.\d+)?$/.test(point.value))
        ).toBe(true);
      }
    }
  });

  it("keeps every registered lower-panel warm-up within the fetch budget", () => {
    const requests: TechnicalIndicatorRequest[] = [
      { period: 50, type: "mass_index" },
      { period: 200, type: "momentum" },
      { fastPeriod: 100, slowPeriod: 200, type: "volume_oscillator" },
      {
        period: 100,
        standardDeviations: 2,
        type: "bollinger_percent_b",
      },
      {
        period: 100,
        standardDeviations: 2,
        type: "bollinger_bandwidth",
      },
      {
        dPeriod: 20,
        kPeriod: 20,
        rsiPeriod: 50,
        stochasticPeriod: 50,
        type: "stochastic_rsi",
      },
      { period: 200, type: "williams_r" },
      { period: 200, type: "disparity" },
      { period: 200, type: "intraday_intensity" },
      { fastPeriod: 100, slowPeriod: 200, type: "chaikin_oscillator" },
      { period: 50, type: "trix" },
      { fastPeriod: 100, slowPeriod: 200, type: "price_oscillator" },
      { type: "ad_line" },
      { period: 100, type: "adx" },
      { period: 100, signalPeriod: 100, type: "cci" },
      { period: 67, type: "dmi" },
      { period: 200, type: "mfi" },
      { period: 200, type: "roc" },
      { momentumPeriod: 100, period: 100, type: "rmi" },
    ];

    expect(
      Math.max(...requests.map(getTechnicalIndicatorWarmupCount))
    ).toBeLessThanOrEqual(200);
    expect(Object.keys(technicalIndicatorRegistry)).toEqual(
      expect.arrayContaining([...genericTechnicalIndicatorTypes])
    );
  });
});

function waveCandles(count: number): MarketCandle[] {
  return Array.from({ length: count }, (_, index) => {
    const base = 100 + index * 0.2 + Math.sin(index / 5) * 8;
    const open = base - Math.cos(index / 4);
    const close = base + Math.sin(index / 3);
    return {
      close: close.toFixed(6),
      high: (Math.max(open, close) + 2 + (index % 3) * 0.1).toFixed(6),
      low: (Math.min(open, close) - 2 - (index % 4) * 0.1).toFixed(6),
      open: open.toFixed(6),
      timestamp: new Date(Date.UTC(2025, 0, index + 1)).toISOString(),
      volume: String(1_000 + index * 13),
    };
  });
}
