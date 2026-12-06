/* oxlint-disable typescript/no-non-null-assertion -- Window bounds and parallel arrays indexed by the same normalized candle sequence establish these indices. */
// Source: trading-history@61defc34, packages/core/src/market-data/technical-indicators.ts.
// Standalone moving averages also accept the Telegram chart's longer windows.
import {
  divideRoundHalfAwayFromZero,
  formatDecimal,
  parseDecimal,
} from "../market-data/decimal.ts";

export const maximumMovingAveragePeriod = 1_000;
export interface MarketCandle {
  close: string;
  high: string;
  low: string;
  open: string;
  timestamp: string;
  volume: string;
}

export interface TechnicalIndicatorLinePoint {
  timestamp: string;
  value: string;
}

export const genericTechnicalIndicatorTypes = [
  "mass_index",
  "momentum",
  "volume_oscillator",
  "bollinger_percent_b",
  "bollinger_bandwidth",
  "stochastic_rsi",
  "williams_r",
  "disparity",
  "intraday_intensity",
  "chaikin_oscillator",
  "trix",
  "price_oscillator",
  "ad_line",
  "adx",
  "cci",
  "dmi",
  "mfi",
  "roc",
  "rmi",
] as const;

type GenericTechnicalIndicatorType =
  (typeof genericTechnicalIndicatorTypes)[number];

export const specialTechnicalIndicatorTypes = [
  "ichimoku",
  "williams_fractal",
  "anchored_vwap",
  "volume_profile",
] as const;

export type TechnicalIndicatorRequest =
  | {
      period: number;
      type: "sma" | "ema";
    }
  | {
      period: number;
      standardDeviations: number;
      type: "bollinger";
    }
  | {
      period: number;
      type: "rsi" | "atr";
    }
  | {
      fastPeriod: number;
      signalPeriod: number;
      slowPeriod: number;
      type: "macd";
    }
  | {
      dPeriod: number;
      kPeriod: number;
      smoothKPeriod: number;
      type: "stochastic";
    }
  | {
      multiplier: number;
      period: number;
      type: "supertrend";
    }
  | {
      percentage: number;
      period: number;
      type: "envelope";
    }
  | {
      accelerationStep: number;
      initialAcceleration: number;
      maxAcceleration: number;
      type: "parabolic_sar";
    }
  | {
      period: number;
      type: "price_channel";
    }
  | {
      type: "obv" | "vwap";
    }
  | {
      period: number;
      type:
        | "mass_index"
        | "momentum"
        | "williams_r"
        | "disparity"
        | "intraday_intensity"
        | "trix"
        | "adx"
        | "dmi"
        | "mfi"
        | "roc";
    }
  | {
      fastPeriod: number;
      slowPeriod: number;
      type: "volume_oscillator" | "chaikin_oscillator" | "price_oscillator";
    }
  | {
      period: number;
      standardDeviations: number;
      type: "bollinger_percent_b" | "bollinger_bandwidth";
    }
  | {
      dPeriod: number;
      kPeriod: number;
      rsiPeriod: number;
      stochasticPeriod: number;
      type: "stochastic_rsi";
    }
  | {
      type: "ad_line";
    }
  | {
      period: number;
      signalPeriod: number;
      type: "cci";
    }
  | {
      momentumPeriod: number;
      period: number;
      type: "rmi";
    }
  | {
      basePeriod: number;
      conversionPeriod: number;
      displacement: number;
      spanBPeriod: number;
      type: "ichimoku";
    }
  | {
      period: number;
      type: "williams_fractal";
    }
  | {
      type: "anchored_vwap";
    }
  | {
      binCount: number;
      type: "volume_profile";
    };

interface MovingAverageIndicatorSeries {
  label: string;
  period: number;
  points: TechnicalIndicatorLinePoint[];
  type: "sma" | "ema";
}

interface BollingerBandsIndicatorSeries {
  label: string;
  lowerPoints: TechnicalIndicatorLinePoint[];
  middlePoints: TechnicalIndicatorLinePoint[];
  period: number;
  standardDeviations: number;
  type: "bollinger";
  upperPoints: TechnicalIndicatorLinePoint[];
}

interface SingleLineIndicatorSeries {
  label: string;
  period: number;
  points: TechnicalIndicatorLinePoint[];
  type: "rsi" | "atr";
}

interface MacdIndicatorSeries {
  fastPeriod: number;
  histogramPoints: TechnicalIndicatorLinePoint[];
  label: string;
  macdPoints: TechnicalIndicatorLinePoint[];
  signalPeriod: number;
  signalPoints: TechnicalIndicatorLinePoint[];
  slowPeriod: number;
  type: "macd";
}

interface StochasticIndicatorSeries {
  dPeriod: number;
  dPoints: TechnicalIndicatorLinePoint[];
  kPeriod: number;
  kPoints: TechnicalIndicatorLinePoint[];
  label: string;
  smoothKPeriod: number;
  type: "stochastic";
}

interface ObvIndicatorSeries {
  label: string;
  points: TechnicalIndicatorLinePoint[];
  type: "obv";
}

interface SupertrendIndicatorSeries {
  downPoints: TechnicalIndicatorLinePoint[];
  label: string;
  multiplier: number;
  period: number;
  type: "supertrend";
  upPoints: TechnicalIndicatorLinePoint[];
}

interface EnvelopeIndicatorSeries {
  label: string;
  lowerPoints: TechnicalIndicatorLinePoint[];
  middlePoints: TechnicalIndicatorLinePoint[];
  percentage: number;
  period: number;
  type: "envelope";
  upperPoints: TechnicalIndicatorLinePoint[];
}

interface ParabolicSarIndicatorSeries {
  accelerationStep: number;
  initialAcceleration: number;
  label: string;
  maxAcceleration: number;
  points: TechnicalIndicatorLinePoint[];
  type: "parabolic_sar";
}

interface PriceChannelIndicatorSeries {
  label: string;
  lowerPoints: TechnicalIndicatorLinePoint[];
  middlePoints: TechnicalIndicatorLinePoint[];
  period: number;
  type: "price_channel";
  upperPoints: TechnicalIndicatorLinePoint[];
}

interface VwapIndicatorSeries {
  label: string;
  points: TechnicalIndicatorLinePoint[];
  type: "vwap";
}

interface IchimokuIndicatorSeries {
  basePeriod: number;
  basePoints: TechnicalIndicatorLinePoint[];
  conversionPeriod: number;
  conversionPoints: TechnicalIndicatorLinePoint[];
  displacement: number;
  label: string;
  laggingPoints: TechnicalIndicatorLinePoint[];
  spanAPoints: TechnicalIndicatorLinePoint[];
  spanBPeriod: number;
  spanBPoints: TechnicalIndicatorLinePoint[];
  type: "ichimoku";
}

interface WilliamsFractalIndicatorSeries {
  highPoints: TechnicalIndicatorLinePoint[];
  label: string;
  lowPoints: TechnicalIndicatorLinePoint[];
  period: number;
  type: "williams_fractal";
}

interface AnchoredVwapIndicatorSeries {
  anchorTimestamp: string | null;
  label: string;
  points: TechnicalIndicatorLinePoint[];
  type: "anchored_vwap";
}

interface TechnicalIndicatorVolumeProfileBin {
  bottom: string;
  top: string;
  value: string;
}

interface VolumeProfileIndicatorSeries {
  binCount: number;
  bins: TechnicalIndicatorVolumeProfileBin[];
  label: string;
  type: "volume_profile";
}

interface TechnicalIndicatorNamedSeries {
  key: string;
  label: string;
  points: TechnicalIndicatorLinePoint[];
}

interface GenericTechnicalIndicatorSeries {
  label: string;
  parameters: Record<string, number>;
  series: TechnicalIndicatorNamedSeries[];
  type: GenericTechnicalIndicatorType;
}

export type TechnicalIndicatorSeries =
  | MovingAverageIndicatorSeries
  | BollingerBandsIndicatorSeries
  | SingleLineIndicatorSeries
  | MacdIndicatorSeries
  | StochasticIndicatorSeries
  | ObvIndicatorSeries
  | SupertrendIndicatorSeries
  | EnvelopeIndicatorSeries
  | ParabolicSarIndicatorSeries
  | PriceChannelIndicatorSeries
  | VwapIndicatorSeries
  | IchimokuIndicatorSeries
  | WilliamsFractalIndicatorSeries
  | AnchoredVwapIndicatorSeries
  | VolumeProfileIndicatorSeries
  | GenericTechnicalIndicatorSeries;

export function normalizeMarketCandles(
  candles: MarketCandle[]
): MarketCandle[] {
  const unique = new Map<string, MarketCandle>();

  for (const candle of candles) {
    if (Number.isNaN(Date.parse(candle.timestamp))) {
      throw new Error(`Invalid candle timestamp: ${candle.timestamp}`);
    }
    assertDecimal(candle.open);
    assertDecimal(candle.high);
    assertDecimal(candle.low);
    assertDecimal(candle.close);
    assertDecimal(candle.volume);
    unique.set(candle.timestamp, candle);
  }

  return [...unique.values()].toSorted(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp)
  );
}

export function calculateTechnicalIndicators(
  candles: MarketCandle[],
  requests: TechnicalIndicatorRequest[]
): TechnicalIndicatorSeries[] {
  const normalized = normalizeMarketCandles(candles);
  return requests.map((request) => {
    switch (request.type) {
      case "sma":
        return calculateSimpleMovingAverage(normalized, request.period);
      case "ema":
        return calculateExponentialMovingAverage(normalized, request.period);
      case "bollinger":
        return calculateBollingerBands(
          normalized,
          request.period,
          request.standardDeviations
        );
      case "rsi":
        return calculateRelativeStrengthIndex(normalized, request.period);
      case "macd":
        return calculateMacd(
          normalized,
          request.fastPeriod,
          request.slowPeriod,
          request.signalPeriod
        );
      case "stochastic":
        return calculateStochasticOscillator(
          normalized,
          request.kPeriod,
          request.smoothKPeriod,
          request.dPeriod
        );
      case "atr":
        return calculateAverageTrueRange(normalized, request.period);
      case "obv":
        return calculateOnBalanceVolume(normalized);
      case "supertrend":
        return calculateSupertrend(
          normalized,
          request.period,
          request.multiplier
        );
      case "envelope":
        return calculateEnvelope(
          normalized,
          request.period,
          request.percentage
        );
      case "parabolic_sar":
        return calculateParabolicSar(
          normalized,
          request.initialAcceleration,
          request.accelerationStep,
          request.maxAcceleration
        );
      case "price_channel":
        return calculatePriceChannel(normalized, request.period);
      case "vwap":
        return calculateVolumeWeightedAveragePrice(normalized);
      case "ichimoku":
        return calculateIchimoku(
          normalized,
          request.conversionPeriod,
          request.basePeriod,
          request.spanBPeriod,
          request.displacement
        );
      case "williams_fractal":
        return calculateWilliamsFractal(normalized, request.period);
      case "anchored_vwap":
        return calculateAnchoredVolumeWeightedAveragePrice(normalized);
      case "volume_profile":
        return calculateVolumeProfile(normalized, request.binCount);
      case "mass_index":
        return calculateMassIndex(normalized, request.period);
      case "momentum":
        return calculateMomentum(normalized, request.period);
      case "volume_oscillator":
        return calculateVolumeOscillator(
          normalized,
          request.fastPeriod,
          request.slowPeriod
        );
      case "bollinger_percent_b":
        return calculateBollingerPercentB(
          normalized,
          request.period,
          request.standardDeviations
        );
      case "bollinger_bandwidth":
        return calculateBollingerBandwidth(
          normalized,
          request.period,
          request.standardDeviations
        );
      case "stochastic_rsi":
        return calculateStochasticRsi(
          normalized,
          request.rsiPeriod,
          request.stochasticPeriod,
          request.kPeriod,
          request.dPeriod
        );
      case "williams_r":
        return calculateWilliamsR(normalized, request.period);
      case "disparity":
        return calculateDisparity(normalized, request.period);
      case "intraday_intensity":
        return calculateIntradayIntensity(normalized, request.period);
      case "chaikin_oscillator":
        return calculateChaikinOscillator(
          normalized,
          request.fastPeriod,
          request.slowPeriod
        );
      case "trix":
        return calculateTrix(normalized, request.period);
      case "price_oscillator":
        return calculatePriceOscillator(
          normalized,
          request.fastPeriod,
          request.slowPeriod
        );
      case "ad_line":
        return calculateAccumulationDistributionLine(normalized);
      case "adx":
        return calculateAverageDirectionalIndex(normalized, request.period);
      case "cci":
        return calculateCommodityChannelIndex(
          normalized,
          request.period,
          request.signalPeriod
        );
      case "dmi":
        return calculateDirectionalMovementIndex(normalized, request.period);
      case "mfi":
        return calculateMoneyFlowIndex(normalized, request.period);
      case "roc":
        return calculateRateOfChange(normalized, request.period);
      case "rmi":
        return calculateRelativeMomentumIndex(
          normalized,
          request.period,
          request.momentumPeriod
        );
    }
    throw new Error("Unsupported indicator", {
      cause: request satisfies never,
    });
  });
}

export function getTechnicalIndicatorWarmupCount(
  request: TechnicalIndicatorRequest
): number {
  switch (request.type) {
    case "sma":
    case "ema":
    case "bollinger":
    case "atr":
    case "envelope":
    case "price_channel":
      return request.period - 1;
    case "rsi":
      return request.period;
    case "macd":
      return request.slowPeriod + request.signalPeriod - 2;
    case "stochastic":
      return request.kPeriod + request.smoothKPeriod + request.dPeriod - 3;
    case "obv":
    case "vwap":
      return 200;
    case "ichimoku":
      return request.spanBPeriod + request.displacement - 1;
    case "williams_fractal":
      return request.period;
    case "anchored_vwap":
    case "volume_profile":
      return 0;
    case "supertrend":
      return request.period - 1;
    case "parabolic_sar":
      return 200;
    case "mass_index":
      return request.period * 3 - 3;
    case "momentum":
    case "roc":
      return request.period;
    case "volume_oscillator":
    case "chaikin_oscillator":
    case "price_oscillator":
      return request.slowPeriod - 1;
    case "bollinger_percent_b":
    case "bollinger_bandwidth":
    case "williams_r":
    case "disparity":
    case "intraday_intensity":
    case "mfi":
      return request.period - 1;
    case "stochastic_rsi":
      return (
        request.rsiPeriod +
        request.stochasticPeriod +
        request.kPeriod +
        request.dPeriod -
        3
      );
    case "trix":
      return request.period * 3 - 2;
    case "ad_line":
      return 200;
    case "adx":
      return request.period * 2 - 2;
    case "dmi":
      return request.period * 3 - 2;
    case "cci":
      return request.period + request.signalPeriod - 2;
    case "rmi":
      return request.period + request.momentumPeriod - 1;
  }
  throw new Error("Unsupported indicator", { cause: request satisfies never });
}

export function calculateSimpleMovingAverage(
  candles: MarketCandle[],
  period: number
): MovingAverageIndicatorSeries {
  assertPeriod("SMA", period, 1, maximumMovingAveragePeriod);

  const normalized = normalizeMarketCandles(candles);
  const points = calculateSimpleMovingAveragePoints(
    normalized.map((candle) => ({
      timestamp: candle.timestamp,
      value: candle.close,
    })),
    period
  );

  return { label: `SMA ${String(period)}`, period, points, type: "sma" };
}

export function calculateSimpleMovingAveragePoints(
  input: TechnicalIndicatorLinePoint[],
  period: number
): TechnicalIndicatorLinePoint[] {
  assertPeriod("SMA", period, 1, maximumMovingAveragePeriod);

  const unique = new Map<string, TechnicalIndicatorLinePoint>();
  for (const point of input) {
    if (Number.isNaN(Date.parse(point.timestamp))) {
      throw new Error(`Invalid indicator point timestamp: ${point.timestamp}`);
    }
    assertDecimal(point.value);
    unique.set(point.timestamp, point);
  }
  const points = [...unique.values()].toSorted(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp)
  );
  if (points.length === 0) return [];

  const parsed = points.map((point) => parseDecimal(point.value));
  const commonScale = Math.max(...parsed.map((value) => value.scale));
  const outputScale = Math.min(18, Math.max(8, commonScale));
  const units = parsed.map(
    (value) => value.units * 10n ** BigInt(commonScale - value.scale)
  );
  const scaleDifference = outputScale - commonScale;
  const scaleMultiplier =
    scaleDifference >= 0 ? 10n ** BigInt(scaleDifference) : 1n;
  const scaleDivisor =
    scaleDifference < 0 ? 10n ** BigInt(-scaleDifference) : 1n;
  const result: TechnicalIndicatorLinePoint[] = [];
  let windowSum = 0n;

  for (let index = 0; index < units.length; index += 1) {
    windowSum += units[index]!;
    if (index >= period) {
      windowSum -= units[index - period]!;
    }
    if (index < period - 1) continue;

    const averagedUnits = divideRoundHalfAwayFromZero(
      windowSum * scaleMultiplier,
      BigInt(period) * scaleDivisor
    );
    result.push({
      timestamp: points[index]!.timestamp,
      value: formatDecimal(averagedUnits, outputScale),
    });
  }

  return result;
}

export function calculateExponentialMovingAverage(
  candles: MarketCandle[],
  period: number
): MovingAverageIndicatorSeries {
  assertPeriod("EMA", period, 2, maximumMovingAveragePeriod);

  const normalized = normalizeMarketCandles(candles);
  if (normalized.length < period) {
    return { label: `EMA ${String(period)}`, period, points: [], type: "ema" };
  }

  const parsed = normalized.map((candle) => parseDecimal(candle.close));
  const commonScale = Math.max(...parsed.map((value) => value.scale));
  const outputScale = Math.min(18, Math.max(8, commonScale));
  const units = parsed.map(
    (value) => value.units * 10n ** BigInt(commonScale - value.scale)
  );
  const scaleDifference = outputScale - commonScale;
  const scaleMultiplier =
    scaleDifference >= 0 ? 10n ** BigInt(scaleDifference) : 1n;
  const scaleDivisor =
    scaleDifference < 0 ? 10n ** BigInt(-scaleDifference) : 1n;
  const seed = divideRoundHalfAwayFromZero(
    units.slice(0, period).reduce((sum, value) => sum + value, 0n) *
      scaleMultiplier,
    BigInt(period) * scaleDivisor
  );
  const points: MovingAverageIndicatorSeries["points"] = [
    {
      timestamp: normalized[period - 1]!.timestamp,
      value: formatDecimal(seed, outputScale),
    },
  ];
  let previous = seed;

  for (let index = period; index < units.length; index += 1) {
    const close = divideRoundHalfAwayFromZero(
      units[index]! * scaleMultiplier,
      scaleDivisor
    );
    previous = divideRoundHalfAwayFromZero(
      close * 2n + previous * BigInt(period - 1),
      BigInt(period + 1)
    );
    points.push({
      timestamp: normalized[index]!.timestamp,
      value: formatDecimal(previous, outputScale),
    });
  }

  return { label: `EMA ${String(period)}`, period, points, type: "ema" };
}

export function calculateBollingerBands(
  candles: MarketCandle[],
  period: number,
  standardDeviations = 2
): BollingerBandsIndicatorSeries {
  assertPeriod("Bollinger Bands", period);
  if (
    !Number.isFinite(standardDeviations) ||
    standardDeviations < 0.5 ||
    standardDeviations > 5
  ) {
    throw new Error(
      "Bollinger Bands standard deviations must be between 0.5 and 5"
    );
  }

  const normalized = normalizeMarketCandles(candles);
  const emptyResult: BollingerBandsIndicatorSeries = {
    label: `Bollinger ${String(period)} ${String(standardDeviations)}σ`,
    lowerPoints: [],
    middlePoints: [],
    period,
    standardDeviations,
    type: "bollinger",
    upperPoints: [],
  };
  if (normalized.length < period) return emptyResult;

  const parsed = normalized.map((candle) => parseDecimal(candle.close));
  const multiplier = parseDecimal(String(standardDeviations));
  const commonScale = Math.max(...parsed.map((value) => value.scale));
  const outputScale = Math.min(18, Math.max(8, commonScale));
  const units = parsed.map(
    (value) => value.units * 10n ** BigInt(commonScale - value.scale)
  );
  const scaleDifference = outputScale - commonScale;
  const scaleMultiplier =
    scaleDifference >= 0 ? 10n ** BigInt(scaleDifference) : 1n;
  const scaleDivisor =
    scaleDifference < 0 ? 10n ** BigInt(-scaleDifference) : 1n;
  const multiplierScale = 10n ** BigInt(multiplier.scale);
  const lowerPoints: TechnicalIndicatorLinePoint[] = [];
  const middlePoints: TechnicalIndicatorLinePoint[] = [];
  const upperPoints: TechnicalIndicatorLinePoint[] = [];
  let windowSum = 0n;
  let windowSquareSum = 0n;

  for (let index = 0; index < units.length; index += 1) {
    const value = units[index]!;
    windowSum += value;
    windowSquareSum += value * value;
    if (index >= period) {
      const removed = units[index - period]!;
      windowSum -= removed;
      windowSquareSum -= removed * removed;
    }
    if (index < period - 1) continue;

    const periodUnits = BigInt(period);
    const middle = divideRoundHalfAwayFromZero(
      windowSum * scaleMultiplier,
      periodUnits * scaleDivisor
    );
    const varianceNumerator =
      periodUnits * windowSquareSum - windowSum * windowSum;
    const distance = multiplySquareRootAndRound(
      varianceNumerator,
      multiplier.units * scaleMultiplier,
      periodUnits * multiplierScale * scaleDivisor
    );
    const timestamp = normalized[index]!.timestamp;
    lowerPoints.push({
      timestamp,
      value: formatDecimal(middle - distance, outputScale),
    });
    middlePoints.push({
      timestamp,
      value: formatDecimal(middle, outputScale),
    });
    upperPoints.push({
      timestamp,
      value: formatDecimal(middle + distance, outputScale),
    });
  }

  return {
    ...emptyResult,
    lowerPoints,
    middlePoints,
    upperPoints,
  };
}

export function calculateRelativeStrengthIndex(
  candles: MarketCandle[],
  period = 14
): SingleLineIndicatorSeries {
  assertPeriod("RSI", period);

  const normalized = normalizeMarketCandles(candles);
  const result: SingleLineIndicatorSeries = {
    label: `RSI ${String(period)}`,
    period,
    points: [],
    type: "rsi",
  };
  if (normalized.length <= period) return result;

  const closes = normalized.map((candle) => finiteNumber(candle.close));
  let averageGain = 0;
  let averageLoss = 0;

  for (let index = 1; index <= period; index += 1) {
    const change = closes[index]! - closes[index - 1]!;
    averageGain += Math.max(change, 0);
    averageLoss += Math.max(-change, 0);
  }
  averageGain /= period;
  averageLoss /= period;
  result.points.push(
    numberPoint(
      normalized[period]!.timestamp,
      relativeStrengthValue(averageGain, averageLoss)
    )
  );

  for (let index = period + 1; index < normalized.length; index += 1) {
    const change = closes[index]! - closes[index - 1]!;
    averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
    result.points.push(
      numberPoint(
        normalized[index]!.timestamp,
        relativeStrengthValue(averageGain, averageLoss)
      )
    );
  }

  return result;
}

export function calculateMacd(
  candles: MarketCandle[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9
): MacdIndicatorSeries {
  assertPeriod("MACD fast", fastPeriod);
  assertPeriod("MACD slow", slowPeriod);
  assertPeriod("MACD signal", signalPeriod);
  if (fastPeriod >= slowPeriod) {
    throw new Error("MACD fast period must be shorter than slow period");
  }

  const normalized = normalizeMarketCandles(candles);
  const result: MacdIndicatorSeries = {
    fastPeriod,
    histogramPoints: [],
    label: `MACD ${String(fastPeriod)}·${String(slowPeriod)}·${String(signalPeriod)}`,
    macdPoints: [],
    signalPeriod,
    signalPoints: [],
    slowPeriod,
    type: "macd",
  };
  if (normalized.length < slowPeriod) return result;

  const closes = normalized.map((candle) => finiteNumber(candle.close));
  const fast = exponentialMovingAverageValues(closes, fastPeriod);
  const slow = exponentialMovingAverageValues(closes, slowPeriod);
  const macdValues: number[] = [];
  const macdIndexes: number[] = [];

  for (let index = slowPeriod - 1; index < normalized.length; index += 1) {
    const fastValue = fast[index];
    const slowValue = slow[index];
    if (fastValue == null || slowValue == null) continue;
    const value = fastValue - slowValue;
    macdValues.push(value);
    macdIndexes.push(index);
    result.macdPoints.push(numberPoint(normalized[index]!.timestamp, value));
  }

  const signalValues = exponentialMovingAverageValues(macdValues, signalPeriod);
  for (let index = 0; index < signalValues.length; index += 1) {
    const signal = signalValues[index];
    if (signal == null) continue;
    const candleIndex = macdIndexes[index]!;
    const macd = macdValues[index]!;
    const timestamp = normalized[candleIndex]!.timestamp;
    result.signalPoints.push(numberPoint(timestamp, signal));
    result.histogramPoints.push(numberPoint(timestamp, macd - signal));
  }

  return result;
}

export function calculateStochasticOscillator(
  candles: MarketCandle[],
  kPeriod = 14,
  smoothKPeriod = 3,
  dPeriod = 3
): StochasticIndicatorSeries {
  assertPeriod("Stochastic %K", kPeriod);
  assertSmoothingPeriod("Stochastic smooth %K", smoothKPeriod);
  assertSmoothingPeriod("Stochastic %D", dPeriod);

  const normalized = normalizeMarketCandles(candles);
  const result: StochasticIndicatorSeries = {
    dPeriod,
    dPoints: [],
    kPeriod,
    kPoints: [],
    label: `스토캐스틱 ${String(kPeriod)}·${String(smoothKPeriod)}·${String(dPeriod)}`,
    smoothKPeriod,
    type: "stochastic",
  };
  if (normalized.length < kPeriod) return result;

  const rawK: number[] = [];
  const rawIndexes: number[] = [];
  for (let index = kPeriod - 1; index < normalized.length; index += 1) {
    const window = normalized.slice(index - kPeriod + 1, index + 1);
    const highest = Math.max(
      ...window.map((candle) => finiteNumber(candle.high))
    );
    const lowest = Math.min(
      ...window.map((candle) => finiteNumber(candle.low))
    );
    const close = finiteNumber(normalized[index]!.close);
    rawK.push(
      highest === lowest ? 50 : ((close - lowest) / (highest - lowest)) * 100
    );
    rawIndexes.push(index);
  }

  const smoothK = simpleMovingAverageValues(rawK, smoothKPeriod);
  const smoothKValues: number[] = [];
  const smoothKIndexes: number[] = [];
  for (let index = 0; index < smoothK.length; index += 1) {
    const value = smoothK[index];
    if (value == null) continue;
    const candleIndex = rawIndexes[index]!;
    smoothKValues.push(value);
    smoothKIndexes.push(candleIndex);
    result.kPoints.push(numberPoint(normalized[candleIndex]!.timestamp, value));
  }

  const dValues = simpleMovingAverageValues(smoothKValues, dPeriod);
  for (let index = 0; index < dValues.length; index += 1) {
    const value = dValues[index];
    if (value == null) continue;
    result.dPoints.push(
      numberPoint(normalized[smoothKIndexes[index]!]!.timestamp, value)
    );
  }

  return result;
}

export function calculateAverageTrueRange(
  candles: MarketCandle[],
  period = 14
): SingleLineIndicatorSeries {
  assertPeriod("ATR", period);

  const normalized = normalizeMarketCandles(candles);
  const result: SingleLineIndicatorSeries = {
    label: `ATR ${String(period)}`,
    period,
    points: [],
    type: "atr",
  };
  if (normalized.length < period) return result;

  const trueRanges = normalized.map((candle, index) => {
    const high = finiteNumber(candle.high);
    const low = finiteNumber(candle.low);
    if (index === 0) return high - low;
    const previousClose = finiteNumber(normalized[index - 1]!.close);
    return Math.max(
      high - low,
      Math.abs(high - previousClose),
      Math.abs(low - previousClose)
    );
  });
  let average =
    trueRanges.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  result.points.push(numberPoint(normalized[period - 1]!.timestamp, average));

  for (let index = period; index < normalized.length; index += 1) {
    average = (average * (period - 1) + trueRanges[index]!) / period;
    result.points.push(numberPoint(normalized[index]!.timestamp, average));
  }

  return result;
}

export function calculateSupertrend(
  candles: MarketCandle[],
  period = 10,
  multiplier = 3
): SupertrendIndicatorSeries {
  assertPeriod("Supertrend", period);
  assertFiniteRange("Supertrend multiplier", multiplier, 0.1, 20);

  const normalized = normalizeMarketCandles(candles);
  const result: SupertrendIndicatorSeries = {
    downPoints: [],
    label: `슈퍼트렌드 ${String(period)}·${formatParameter(multiplier)}`,
    multiplier,
    period,
    type: "supertrend",
    upPoints: [],
  };
  if (normalized.length < period) return result;

  const atr = new Map(
    calculateAverageTrueRange(normalized, period).points.map((point) => [
      point.timestamp,
      finiteNumber(point.value),
    ])
  );
  let finalUpper = 0;
  let finalLower = 0;
  let direction: "up" | "down" = "up";

  for (let index = 0; index < normalized.length; index += 1) {
    const candle = normalized[index]!;
    const averageRange = atr.get(candle.timestamp);
    if (averageRange === undefined) continue;

    const high = finiteNumber(candle.high);
    const low = finiteNumber(candle.low);
    const close = finiteNumber(candle.close);
    const midpoint = (high + low) / 2;
    const basicUpper = midpoint + multiplier * averageRange;
    const basicLower = midpoint - multiplier * averageRange;

    if (index === period - 1) {
      finalUpper = basicUpper;
      finalLower = basicLower;
    } else {
      const previousClose = finiteNumber(normalized[index - 1]!.close);
      finalUpper =
        basicUpper < finalUpper || previousClose > finalUpper
          ? basicUpper
          : finalUpper;
      finalLower =
        basicLower > finalLower || previousClose < finalLower
          ? basicLower
          : finalLower;
    }

    if (direction === "down" && close > finalUpper) direction = "up";
    else if (direction === "up" && close < finalLower) direction = "down";

    const point = numberPoint(
      candle.timestamp,
      direction === "up" ? finalLower : finalUpper
    );
    if (direction === "up") result.upPoints.push(point);
    else result.downPoints.push(point);
  }

  return result;
}

export function calculateEnvelope(
  candles: MarketCandle[],
  period = 20,
  percentage = 10
): EnvelopeIndicatorSeries {
  assertPeriod("Envelope", period);
  assertFiniteRange("Envelope percentage", percentage, 0.1, 100);

  const normalized = normalizeMarketCandles(candles);
  const middlePoints = calculateSimpleMovingAverage(normalized, period).points;
  const ratio = percentage / 100;
  return {
    label: `엔벨로프 ${String(period)}·${formatParameter(percentage)}%`,
    lowerPoints: middlePoints.map((point) =>
      numberPoint(point.timestamp, finiteNumber(point.value) * (1 - ratio))
    ),
    middlePoints,
    percentage,
    period,
    type: "envelope",
    upperPoints: middlePoints.map((point) =>
      numberPoint(point.timestamp, finiteNumber(point.value) * (1 + ratio))
    ),
  };
}

export function calculateParabolicSar(
  candles: MarketCandle[],
  initialAcceleration = 0.02,
  accelerationStep = 0.02,
  maxAcceleration = 0.2
): ParabolicSarIndicatorSeries {
  assertFiniteRange(
    "Parabolic SAR initial acceleration",
    initialAcceleration,
    0.001,
    1
  );
  assertFiniteRange(
    "Parabolic SAR acceleration step",
    accelerationStep,
    0.001,
    1
  );
  assertFiniteRange(
    "Parabolic SAR maximum acceleration",
    maxAcceleration,
    0.001,
    1
  );
  if (
    initialAcceleration > maxAcceleration ||
    accelerationStep > maxAcceleration
  ) {
    throw new Error(
      "Parabolic SAR acceleration values must not exceed the maximum"
    );
  }

  const normalized = normalizeMarketCandles(candles);
  const result: ParabolicSarIndicatorSeries = {
    accelerationStep,
    initialAcceleration,
    label: `파라볼릭 SAR ${formatParameter(initialAcceleration)}·${formatParameter(accelerationStep)}·${formatParameter(maxAcceleration)}`,
    maxAcceleration,
    points: [],
    type: "parabolic_sar",
  };
  if (normalized.length === 0) return result;

  let rising = true;
  let acceleration = initialAcceleration;
  let extreme = finiteNumber(normalized[0]!.high);
  let sar = finiteNumber(normalized[0]!.low);
  result.points.push(numberPoint(normalized[0]!.timestamp, sar));

  for (let index = 1; index < normalized.length; index += 1) {
    const candle = normalized[index]!;
    const high = finiteNumber(candle.high);
    const low = finiteNumber(candle.low);
    sar += acceleration * (extreme - sar);

    if (rising) {
      sar = Math.min(sar, finiteNumber(normalized[index - 1]!.low));
      if (index > 1) {
        sar = Math.min(sar, finiteNumber(normalized[index - 2]!.low));
      }
      if (low < sar) {
        rising = false;
        sar = extreme;
        extreme = low;
        acceleration = initialAcceleration;
      } else if (high > extreme) {
        extreme = high;
        acceleration = Math.min(
          maxAcceleration,
          acceleration + accelerationStep
        );
      }
    } else {
      sar = Math.max(sar, finiteNumber(normalized[index - 1]!.high));
      if (index > 1) {
        sar = Math.max(sar, finiteNumber(normalized[index - 2]!.high));
      }
      if (high > sar) {
        rising = true;
        sar = extreme;
        extreme = high;
        acceleration = initialAcceleration;
      } else if (low < extreme) {
        extreme = low;
        acceleration = Math.min(
          maxAcceleration,
          acceleration + accelerationStep
        );
      }
    }
    result.points.push(numberPoint(candle.timestamp, sar));
  }

  return result;
}

export function calculatePriceChannel(
  candles: MarketCandle[],
  period = 20
): PriceChannelIndicatorSeries {
  assertPeriod("Price Channel", period);

  const normalized = normalizeMarketCandles(candles);
  const result: PriceChannelIndicatorSeries = {
    label: `프라이스 채널 ${String(period)}`,
    lowerPoints: [],
    middlePoints: [],
    period,
    type: "price_channel",
    upperPoints: [],
  };
  for (let index = period - 1; index < normalized.length; index += 1) {
    const window = normalized.slice(index - period + 1, index + 1);
    const upper = Math.max(
      ...window.map((candle) => finiteNumber(candle.high))
    );
    const lower = Math.min(...window.map((candle) => finiteNumber(candle.low)));
    const timestamp = normalized[index]!.timestamp;
    result.upperPoints.push(numberPoint(timestamp, upper));
    result.middlePoints.push(numberPoint(timestamp, (upper + lower) / 2));
    result.lowerPoints.push(numberPoint(timestamp, lower));
  }
  return result;
}

export function calculateVolumeWeightedAveragePrice(
  candles: MarketCandle[]
): VwapIndicatorSeries {
  const normalized = normalizeMarketCandles(candles);
  const result: VwapIndicatorSeries = {
    label: "VWAP",
    points: [],
    type: "vwap",
  };
  let cumulativePriceVolume = 0;
  let cumulativeVolume = 0;

  for (const candle of normalized) {
    const volume = finiteNumber(candle.volume);
    const typicalPrice =
      (finiteNumber(candle.high) +
        finiteNumber(candle.low) +
        finiteNumber(candle.close)) /
      3;
    cumulativePriceVolume += typicalPrice * volume;
    cumulativeVolume += volume;
    if (cumulativeVolume === 0) continue;
    result.points.push(
      numberPoint(candle.timestamp, cumulativePriceVolume / cumulativeVolume)
    );
  }
  return result;
}

export function calculateIchimoku(
  candles: MarketCandle[],
  conversionPeriod = 9,
  basePeriod = 26,
  spanBPeriod = 52,
  displacement = 26
): IchimokuIndicatorSeries {
  assertBoundedPeriod("Ichimoku conversion", conversionPeriod, 100);
  assertBoundedPeriod("Ichimoku base", basePeriod, 100);
  assertBoundedPeriod("Ichimoku span B", spanBPeriod, 150);
  assertSmoothingPeriod("Ichimoku displacement", displacement);
  if (
    conversionPeriod > basePeriod ||
    basePeriod > spanBPeriod ||
    spanBPeriod + displacement - 1 > 200
  ) {
    throw new Error(
      "Ichimoku periods must be ordered and require at most 200 warm-up candles"
    );
  }

  const normalized = normalizeMarketCandles(candles);
  const high = normalized.map((candle) => finiteNumber(candle.high));
  const low = normalized.map((candle) => finiteNumber(candle.low));
  const close = normalized.map((candle) => finiteNumber(candle.close));
  const conversion = midpointValues(high, low, conversionPeriod);
  const base = midpointValues(high, low, basePeriod);
  const spanA = shiftForwardNullableValues(
    conversion.map((value, index) =>
      value === null || base[index] === null ? null : (value + base[index]!) / 2
    ),
    displacement
  );
  const spanB = shiftForwardNullableValues(
    midpointValues(high, low, spanBPeriod),
    displacement
  );
  const lagging = close.map(
    (_value, index) => close[index + displacement] ?? null
  );

  return {
    basePeriod,
    basePoints: namedSeries("base", "기준선", normalized, base).points,
    conversionPeriod,
    conversionPoints: namedSeries(
      "conversion",
      "전환선",
      normalized,
      conversion
    ).points,
    displacement,
    label: `일목균형표 ${String(conversionPeriod)}·${String(basePeriod)}·${String(spanBPeriod)}·${String(displacement)}`,
    laggingPoints: namedSeries("lagging", "후행스팬", normalized, lagging)
      .points,
    spanAPoints: namedSeries("span_a", "선행스팬 1", normalized, spanA).points,
    spanBPeriod,
    spanBPoints: namedSeries("span_b", "선행스팬 2", normalized, spanB).points,
    type: "ichimoku",
  };
}

export function calculateWilliamsFractal(
  candles: MarketCandle[],
  period = 2
): WilliamsFractalIndicatorSeries {
  assertSmoothingPeriod("Williams Fractal", period);
  const normalized = normalizeMarketCandles(candles);
  const high = normalized.map((candle) => finiteNumber(candle.high));
  const low = normalized.map((candle) => finiteNumber(candle.low));
  const highValues = normalized.map((_candle, index) => {
    if (index < period || index >= normalized.length - period) return null;
    const center = high[index]!;
    for (let offset = 1; offset <= period; offset += 1) {
      if (center <= high[index - offset]! || center <= high[index + offset]!) {
        return null;
      }
    }
    return center;
  });
  const lowValues = normalized.map((_candle, index) => {
    if (index < period || index >= normalized.length - period) return null;
    const center = low[index]!;
    for (let offset = 1; offset <= period; offset += 1) {
      if (center >= low[index - offset]! || center >= low[index + offset]!) {
        return null;
      }
    }
    return center;
  });

  return {
    highPoints: namedSeries("high", "고점 프랙탈", normalized, highValues)
      .points,
    label: `윌리엄스 프랙탈 ${String(period)}`,
    lowPoints: namedSeries("low", "저점 프랙탈", normalized, lowValues).points,
    period,
    type: "williams_fractal",
  };
}

export function calculateAnchoredVolumeWeightedAveragePrice(
  candles: MarketCandle[]
): AnchoredVwapIndicatorSeries {
  const normalized = normalizeMarketCandles(candles);
  const result = calculateVolumeWeightedAveragePrice(normalized);
  return {
    anchorTimestamp: normalized[0]?.timestamp ?? null,
    label: "고정된 VWAP",
    points: result.points,
    type: "anchored_vwap",
  };
}

export function calculateVolumeProfile(
  candles: MarketCandle[],
  binCount = 7
): VolumeProfileIndicatorSeries {
  if (!Number.isInteger(binCount) || binCount < 2 || binCount > 50) {
    throw new Error(
      "Volume Profile bin count must be an integer between 2 and 50"
    );
  }
  const normalized = normalizeMarketCandles(candles);
  if (normalized.length === 0) {
    return {
      binCount,
      bins: [],
      label: `매물대분석 ${String(binCount)}`,
      type: "volume_profile",
    };
  }

  const minimum = Math.min(
    ...normalized.map((candle) => finiteNumber(candle.low))
  );
  const maximum = Math.max(
    ...normalized.map((candle) => finiteNumber(candle.high))
  );
  const step = (maximum - minimum) / binCount;
  if (!Number.isFinite(step) || step <= 0) {
    return {
      binCount,
      bins: [],
      label: `매물대분석 ${String(binCount)}`,
      type: "volume_profile",
    };
  }
  const bins = Array.from({ length: binCount }, (_, index) => ({
    bottom: minimum + index * step,
    top: minimum + (index + 1) * step,
    value: 0,
  }));

  for (const candle of normalized) {
    const high = finiteNumber(candle.high);
    const low = finiteNumber(candle.low);
    const volume = finiteNumber(candle.volume);
    const firstIndex = Math.min(
      binCount - 1,
      Math.max(0, Math.floor((low - minimum) / step))
    );
    const lastIndex = Math.min(
      binCount - 1,
      Math.max(0, Math.floor((high - minimum) / step))
    );
    const candleRange = high - low;
    if (candleRange <= 0 || firstIndex === lastIndex) {
      bins[firstIndex]!.value += volume;
      continue;
    }

    const overlaps: { index: number; value: number }[] = [];
    for (let index = firstIndex; index <= lastIndex; index += 1) {
      const bin = bins[index]!;
      overlaps.push({
        index,
        value: Math.max(0, Math.min(high, bin.top) - Math.max(low, bin.bottom)),
      });
    }
    const totalOverlap = overlaps.reduce((sum, item) => sum + item.value, 0);
    if (totalOverlap <= 0) {
      bins[firstIndex]!.value += volume;
      continue;
    }

    let allocated = 0;
    overlaps.forEach((overlap, overlapIndex) => {
      const share =
        overlapIndex === overlaps.length - 1
          ? volume - allocated
          : volume * (overlap.value / totalOverlap);
      bins[overlap.index]!.value += share;
      allocated += share;
    });
  }

  return {
    binCount,
    bins: bins.map((bin) => ({
      bottom: decimalValue(bin.bottom),
      top: decimalValue(bin.top),
      value: decimalValue(bin.value),
    })),
    label: `매물대분석 ${String(binCount)}`,
    type: "volume_profile",
  };
}

function calculateMassIndex(
  candles: MarketCandle[],
  period = 10
): GenericTechnicalIndicatorSeries {
  assertBoundedPeriod("Mass Index", period, 50);
  const normalized = normalizeMarketCandles(candles);
  const ranges = normalized.map(
    (candle) => finiteNumber(candle.high) - finiteNumber(candle.low)
  );
  const single = exponentialMovingAverageValues(ranges, period);
  const double = exponentialMovingAverageNullableValues(single, period);
  const ratio = single.map((value, index) =>
    value === null || double[index] === null || double[index] === 0
      ? null
      : value / double[index]!
  );
  return genericIndicator(
    "mass_index",
    `매스 인덱스 ${String(period)}`,
    { period },
    [
      namedSeries(
        "mass_index",
        "Mass Index",
        normalized,
        rollingSumNullableValues(ratio, period)
      ),
    ]
  );
}

function calculateMomentum(
  candles: MarketCandle[],
  period = 12
): GenericTechnicalIndicatorSeries {
  assertPeriod("Momentum", period);
  const normalized = normalizeMarketCandles(candles);
  const closes = normalized.map((candle) => finiteNumber(candle.close));
  const values = closes.map((value, index) =>
    index < period ? null : value - closes[index - period]!
  );
  return genericIndicator("momentum", `모멘텀 ${String(period)}`, { period }, [
    namedSeries("momentum", `Momentum ${String(period)}`, normalized, values),
  ]);
}

function calculateVolumeOscillator(
  candles: MarketCandle[],
  fastPeriod = 5,
  slowPeriod = 10
): GenericTechnicalIndicatorSeries {
  assertOrderedPeriods("Volume Oscillator", fastPeriod, slowPeriod);
  const normalized = normalizeMarketCandles(candles);
  const volume = normalized.map((candle) => finiteNumber(candle.volume));
  const fast = exponentialMovingAverageValues(volume, fastPeriod);
  const slow = exponentialMovingAverageValues(volume, slowPeriod);
  const values = fast.map((value, index) =>
    value === null || slow[index] === null || slow[index] === 0
      ? null
      : ((value - slow[index]!) / slow[index]!) * 100
  );
  return genericIndicator(
    "volume_oscillator",
    `볼륨 오실레이터 ${String(fastPeriod)}·${String(slowPeriod)}`,
    { fastPeriod, slowPeriod },
    [namedSeries("volume_oscillator", "Volume Oscillator", normalized, values)]
  );
}

function calculateBollingerPercentB(
  candles: MarketCandle[],
  period = 20,
  standardDeviations = 2
): GenericTechnicalIndicatorSeries {
  const normalized = normalizeMarketCandles(candles);
  const bands = calculateBollingerBands(normalized, period, standardDeviations);
  const upper = valuesAtCandles(normalized, bands.upperPoints);
  const lower = valuesAtCandles(normalized, bands.lowerPoints);
  const values = normalized.map((candle, index) =>
    upper[index] === null ||
    lower[index] === null ||
    upper[index] === lower[index]
      ? null
      : (finiteNumber(candle.close) - lower[index]!) /
        (upper[index]! - lower[index]!)
  );
  return genericIndicator(
    "bollinger_percent_b",
    `볼린저 밴드 %B ${String(period)}·${formatParameter(standardDeviations)}`,
    { period, standardDeviations },
    [namedSeries("percent_b", "%B", normalized, values)]
  );
}

function calculateBollingerBandwidth(
  candles: MarketCandle[],
  period = 20,
  standardDeviations = 2
): GenericTechnicalIndicatorSeries {
  const normalized = normalizeMarketCandles(candles);
  const bands = calculateBollingerBands(normalized, period, standardDeviations);
  const upper = valuesAtCandles(normalized, bands.upperPoints);
  const middle = valuesAtCandles(normalized, bands.middlePoints);
  const lower = valuesAtCandles(normalized, bands.lowerPoints);
  const values = middle.map((value, index) =>
    value === null || value === 0
      ? null
      : (upper[index]! - lower[index]!) / value
  );
  return genericIndicator(
    "bollinger_bandwidth",
    `볼린저 밴드폭 ${String(period)}·${formatParameter(standardDeviations)}`,
    { period, standardDeviations },
    [namedSeries("bandwidth", "Bandwidth", normalized, values)]
  );
}

function calculateStochasticRsi(
  candles: MarketCandle[],
  rsiPeriod = 14,
  stochasticPeriod = 14,
  kPeriod = 3,
  dPeriod = 3
): GenericTechnicalIndicatorSeries {
  assertBoundedPeriod("Stochastic RSI RSI", rsiPeriod, 100);
  assertBoundedPeriod("Stochastic RSI range", stochasticPeriod, 100);
  assertSmoothingPeriod("Stochastic RSI %K", kPeriod);
  assertSmoothingPeriod("Stochastic RSI %D", dPeriod);
  const normalized = normalizeMarketCandles(candles);
  const rsi = valuesAtCandles(
    normalized,
    calculateRelativeStrengthIndex(normalized, rsiPeriod).points
  );
  const raw = stochasticNullableValues(rsi, stochasticPeriod);
  const k = simpleMovingAverageNullableValues(raw, kPeriod);
  const d = simpleMovingAverageNullableValues(k, dPeriod);
  return genericIndicator(
    "stochastic_rsi",
    `스토캐스틱 RSI ${String(rsiPeriod)}·${String(stochasticPeriod)}·${String(kPeriod)}·${String(dPeriod)}`,
    { dPeriod, kPeriod, rsiPeriod, stochasticPeriod },
    [
      namedSeries("k", "Stoch RSI", normalized, k),
      namedSeries("d", "Signal", normalized, d),
    ]
  );
}

function calculateWilliamsR(
  candles: MarketCandle[],
  period = 14
): GenericTechnicalIndicatorSeries {
  assertPeriod("Williams %R", period);
  const normalized = normalizeMarketCandles(candles);
  const high = normalized.map((candle) => finiteNumber(candle.high));
  const low = normalized.map((candle) => finiteNumber(candle.low));
  const close = normalized.map((candle) => finiteNumber(candle.close));
  const highest = rollingMaximumValues(high, period);
  const lowest = rollingMinimumValues(low, period);
  const values = close.map((value, index) =>
    highest[index] === null ||
    lowest[index] === null ||
    highest[index] === lowest[index]
      ? null
      : ((highest[index]! - value) / (highest[index]! - lowest[index]!)) * -100
  );
  return genericIndicator(
    "williams_r",
    `윌리엄스 R ${String(period)}`,
    { period },
    [namedSeries("williams_r", "Williams %R", normalized, values)]
  );
}

function calculateDisparity(
  candles: MarketCandle[],
  period = 20
): GenericTechnicalIndicatorSeries {
  assertPeriod("Disparity", period);
  const normalized = normalizeMarketCandles(candles);
  const close = normalized.map((candle) => finiteNumber(candle.close));
  const average = simpleMovingAverageValues(close, period);
  const values = close.map((value, index) =>
    average[index] === null || average[index] === 0
      ? null
      : (value / average[index]!) * 100
  );
  return genericIndicator("disparity", `이격도 ${String(period)}`, { period }, [
    namedSeries("disparity", "이격도", normalized, values),
  ]);
}

function calculateIntradayIntensity(
  candles: MarketCandle[],
  period = 21
): GenericTechnicalIndicatorSeries {
  assertPeriod("Intraday Intensity", period);
  const normalized = normalizeMarketCandles(candles);
  const intensity = normalized.map((candle) => {
    const high = finiteNumber(candle.high);
    const low = finiteNumber(candle.low);
    const range = high - low;
    return range === 0
      ? 0
      : ((2 * finiteNumber(candle.close) - high - low) / range) *
          finiteNumber(candle.volume);
  });
  return genericIndicator(
    "intraday_intensity",
    `일중 강도 지수 ${String(period)}`,
    { period },
    [
      namedSeries(
        "intraday_intensity",
        "Intraday Intensity",
        normalized,
        rollingSumNullableValues(intensity, period)
      ),
    ]
  );
}

function calculateChaikinOscillator(
  candles: MarketCandle[],
  fastPeriod = 3,
  slowPeriod = 10
): GenericTechnicalIndicatorSeries {
  assertOrderedPeriods("Chaikin Oscillator", fastPeriod, slowPeriod);
  const normalized = normalizeMarketCandles(candles);
  const adl = accumulationDistributionValues(normalized);
  const fast = exponentialMovingAverageValues(adl, fastPeriod);
  const slow = exponentialMovingAverageValues(adl, slowPeriod);
  const values = fast.map((value, index) =>
    value === null || slow[index] === null ? null : value - slow[index]!
  );
  return genericIndicator(
    "chaikin_oscillator",
    `체이킨 오실레이터 ${String(fastPeriod)}·${String(slowPeriod)}`,
    { fastPeriod, slowPeriod },
    [namedSeries("chaikin", "Chaikin", normalized, values)]
  );
}

function calculateTrix(
  candles: MarketCandle[],
  period = 18
): GenericTechnicalIndicatorSeries {
  assertBoundedPeriod("TRIX", period, 50);
  const normalized = normalizeMarketCandles(candles);
  const close = normalized.map((candle) => finiteNumber(candle.close));
  const first = exponentialMovingAverageValues(close, period);
  const second = exponentialMovingAverageNullableValues(first, period);
  const triple = exponentialMovingAverageNullableValues(second, period);
  const values = triple.map((value, index) =>
    index === 0 ||
    value === null ||
    triple[index - 1] === null ||
    triple[index - 1] === 0
      ? null
      : ((value - triple[index - 1]!) / triple[index - 1]!) * 100
  );
  return genericIndicator("trix", `트릭스 ${String(period)}`, { period }, [
    namedSeries("trix", "TRIX", normalized, values),
  ]);
}

function calculatePriceOscillator(
  candles: MarketCandle[],
  fastPeriod = 10,
  slowPeriod = 21
): GenericTechnicalIndicatorSeries {
  assertOrderedPeriods("Price Oscillator", fastPeriod, slowPeriod);
  const normalized = normalizeMarketCandles(candles);
  const close = normalized.map((candle) => finiteNumber(candle.close));
  const fast = exponentialMovingAverageValues(close, fastPeriod);
  const slow = exponentialMovingAverageValues(close, slowPeriod);
  const values = fast.map((value, index) =>
    value === null || slow[index] === null || slow[index] === 0
      ? null
      : ((value - slow[index]!) / slow[index]!) * 100
  );
  return genericIndicator(
    "price_oscillator",
    `프라이스 오실레이터 ${String(fastPeriod)}·${String(slowPeriod)}`,
    { fastPeriod, slowPeriod },
    [namedSeries("price_oscillator", "Price Oscillator", normalized, values)]
  );
}

function calculateAccumulationDistributionLine(
  candles: MarketCandle[]
): GenericTechnicalIndicatorSeries {
  const normalized = normalizeMarketCandles(candles);
  return genericIndicator("ad_line", "AD 라인", {}, [
    namedSeries(
      "ad_line",
      "A/D",
      normalized,
      accumulationDistributionValues(normalized)
    ),
  ]);
}

function calculateAverageDirectionalIndex(
  candles: MarketCandle[],
  period = 14
): GenericTechnicalIndicatorSeries {
  assertBoundedPeriod("ADX", period, 100);
  const normalized = normalizeMarketCandles(candles);
  const directional = directionalMovementValues(normalized, period);
  return genericIndicator("adx", `ADX ${String(period)}`, { period }, [
    namedSeries("adx", "ADX", normalized, directional.adx),
  ]);
}

function calculateCommodityChannelIndex(
  candles: MarketCandle[],
  period = 20,
  signalPeriod = 20
): GenericTechnicalIndicatorSeries {
  assertBoundedPeriod("CCI", period, 100);
  assertBoundedPeriod("CCI signal", signalPeriod, 100);
  const normalized = normalizeMarketCandles(candles);
  const typical = normalized.map(
    (candle) =>
      (finiteNumber(candle.high) +
        finiteNumber(candle.low) +
        finiteNumber(candle.close)) /
      3
  );
  const average = simpleMovingAverageValues(typical, period);
  const values = typical.map((value, index) => {
    if (index < period - 1 || average[index] === null) return null;
    const window = typical.slice(index - period + 1, index + 1);
    const deviation =
      window.reduce((sum, item) => sum + Math.abs(item - average[index]!), 0) /
      period;
    return deviation === 0
      ? 0
      : (value - average[index]!) / (0.015 * deviation);
  });
  const signal = simpleMovingAverageNullableValues(values, signalPeriod);
  return genericIndicator(
    "cci",
    `CCI ${String(period)}·${String(signalPeriod)}`,
    { period, signalPeriod },
    [
      namedSeries("cci", "CCI", normalized, values),
      namedSeries("signal", "Signal", normalized, signal),
    ]
  );
}

function calculateDirectionalMovementIndex(
  candles: MarketCandle[],
  period = 14
): GenericTechnicalIndicatorSeries {
  assertBoundedPeriod("DMI", period, 67);
  const normalized = normalizeMarketCandles(candles);
  const values = directionalMovementValues(normalized, period);
  return genericIndicator("dmi", `DMI ${String(period)}`, { period }, [
    namedSeries("plus_di", "+DI", normalized, values.plusDi),
    namedSeries("minus_di", "-DI", normalized, values.minusDi),
    namedSeries("dx", "DX", normalized, values.dx),
    namedSeries("adx", "ADX", normalized, values.adx),
    namedSeries("adxr", "ADXR", normalized, values.adxr),
  ]);
}

function calculateMoneyFlowIndex(
  candles: MarketCandle[],
  period = 14
): GenericTechnicalIndicatorSeries {
  assertPeriod("MFI", period);
  const normalized = normalizeMarketCandles(candles);
  const typical = normalized.map(
    (candle) =>
      (finiteNumber(candle.high) +
        finiteNumber(candle.low) +
        finiteNumber(candle.close)) /
      3
  );
  const positive = typical.map((value, index) =>
    index === 0 || value <= typical[index - 1]!
      ? 0
      : value * finiteNumber(normalized[index]!.volume)
  );
  const negative = typical.map((value, index) =>
    index === 0 || value >= typical[index - 1]!
      ? 0
      : value * finiteNumber(normalized[index]!.volume)
  );
  const positiveSum = rollingSumNullableValues(positive, period);
  const negativeSum = rollingSumNullableValues(negative, period);
  const values = positiveSum.map((value, index) => {
    if (value === null || negativeSum[index] === null) return null;
    if (negativeSum[index] === 0) return 100;
    const ratio = value / negativeSum[index]!;
    return 100 - 100 / (1 + ratio);
  });
  return genericIndicator("mfi", `MFI ${String(period)}`, { period }, [
    namedSeries("mfi", "MFI", normalized, values),
  ]);
}

function calculateRateOfChange(
  candles: MarketCandle[],
  period = 12
): GenericTechnicalIndicatorSeries {
  assertPeriod("ROC", period);
  const normalized = normalizeMarketCandles(candles);
  const close = normalized.map((candle) => finiteNumber(candle.close));
  const values = close.map((value, index) =>
    index < period || close[index - period] === 0
      ? null
      : ((value - close[index - period]!) / close[index - period]!) * 100
  );
  return genericIndicator("roc", `ROC ${String(period)}`, { period }, [
    namedSeries("roc", `ROC ${String(period)}`, normalized, values),
  ]);
}

function calculateRelativeMomentumIndex(
  candles: MarketCandle[],
  period = 14,
  momentumPeriod = 5
): GenericTechnicalIndicatorSeries {
  assertBoundedPeriod("RMI", period, 100);
  assertBoundedPeriod("RMI momentum", momentumPeriod, 100);
  const normalized = normalizeMarketCandles(candles);
  const close = normalized.map((candle) => finiteNumber(candle.close));
  const gains = close.map((value, index) =>
    index < momentumPeriod
      ? 0
      : Math.max(0, value - close[index - momentumPeriod]!)
  );
  const losses = close.map((value, index) =>
    index < momentumPeriod
      ? 0
      : Math.max(0, close[index - momentumPeriod]! - value)
  );
  const averageGain = wilderAverageValues(gains, period);
  const averageLoss = wilderAverageValues(losses, period);
  const values = averageGain.map((gain, index) => {
    const loss = averageLoss[index];
    if (gain == null || loss == null) return null;
    if (gain === 0 && loss === 0) return 50;
    if (loss === 0) return 100;
    if (gain === 0) return 0;
    return 100 - 100 / (1 + gain / loss);
  });
  return genericIndicator(
    "rmi",
    `RMI ${String(period)}·${String(momentumPeriod)}`,
    { momentumPeriod, period },
    [namedSeries("rmi", "RMI", normalized, values)]
  );
}

export function calculateOnBalanceVolume(
  candles: MarketCandle[]
): ObvIndicatorSeries {
  const normalized = normalizeMarketCandles(candles);
  const result: ObvIndicatorSeries = {
    label: "OBV",
    points: [],
    type: "obv",
  };
  if (normalized.length === 0) return result;

  let value = 0;
  result.points.push(numberPoint(normalized[0]!.timestamp, value));
  for (let index = 1; index < normalized.length; index += 1) {
    const close = finiteNumber(normalized[index]!.close);
    const previousClose = finiteNumber(normalized[index - 1]!.close);
    const volume = finiteNumber(normalized[index]!.volume);
    if (close > previousClose) value += volume;
    if (close < previousClose) value -= volume;
    result.points.push(numberPoint(normalized[index]!.timestamp, value));
  }

  return result;
}

export const technicalIndicatorRegistry = {
  ad_line: calculateAccumulationDistributionLine,
  adx: calculateAverageDirectionalIndex,
  anchored_vwap: calculateAnchoredVolumeWeightedAveragePrice,
  atr: calculateAverageTrueRange,
  bollinger: calculateBollingerBands,
  bollinger_bandwidth: calculateBollingerBandwidth,
  bollinger_percent_b: calculateBollingerPercentB,
  cci: calculateCommodityChannelIndex,
  chaikin_oscillator: calculateChaikinOscillator,
  disparity: calculateDisparity,
  dmi: calculateDirectionalMovementIndex,
  ema: calculateExponentialMovingAverage,
  envelope: calculateEnvelope,
  ichimoku: calculateIchimoku,
  intraday_intensity: calculateIntradayIntensity,
  macd: calculateMacd,
  mass_index: calculateMassIndex,
  mfi: calculateMoneyFlowIndex,
  momentum: calculateMomentum,
  obv: calculateOnBalanceVolume,
  parabolic_sar: calculateParabolicSar,
  price_oscillator: calculatePriceOscillator,
  price_channel: calculatePriceChannel,
  rmi: calculateRelativeMomentumIndex,
  roc: calculateRateOfChange,
  rsi: calculateRelativeStrengthIndex,
  sma: calculateSimpleMovingAverage,
  stochastic: calculateStochasticOscillator,
  stochastic_rsi: calculateStochasticRsi,
  supertrend: calculateSupertrend,
  trix: calculateTrix,
  volume_oscillator: calculateVolumeOscillator,
  volume_profile: calculateVolumeProfile,
  vwap: calculateVolumeWeightedAveragePrice,
  williams_r: calculateWilliamsR,
  williams_fractal: calculateWilliamsFractal,
};

function assertPeriod(
  label: string,
  period: number,
  minimum = 2,
  maximum = 200
): void {
  if (!Number.isInteger(period) || period < minimum || period > maximum) {
    throw new Error(
      `${label} period must be an integer between ${String(minimum)} and ${String(maximum)}`
    );
  }
}

function assertSmoothingPeriod(label: string, period: number): void {
  if (!Number.isInteger(period) || period < 1 || period > 50) {
    throw new Error(`${label} period must be an integer between 1 and 50`);
  }
}

function assertFiniteRange(
  label: string,
  value: number,
  minimum: number,
  maximum: number
): void {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(
      `${label} must be between ${String(minimum)} and ${String(maximum)}`
    );
  }
}

function assertBoundedPeriod(
  label: string,
  period: number,
  maximum: number
): void {
  assertPeriod(label, period);
  if (period > maximum) {
    throw new Error(
      `${label} period must be an integer between 2 and ${String(maximum)}`
    );
  }
}

function assertOrderedPeriods(
  label: string,
  fastPeriod: number,
  slowPeriod: number
): void {
  assertPeriod(`${label} fast`, fastPeriod);
  assertPeriod(`${label} slow`, slowPeriod);
  if (fastPeriod >= slowPeriod) {
    throw new Error(`${label} fast period must be shorter than slow period`);
  }
}

function finiteNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed))
    throw new Error(`Invalid decimal value: ${value}`);
  return parsed;
}

function numberPoint(
  timestamp: string,
  value: number
): TechnicalIndicatorLinePoint {
  if (!Number.isFinite(value)) {
    throw new Error(
      "Technical indicator calculation produced a non-finite value"
    );
  }
  const fixed = value.toFixed(8).replace(/\.?0+$/, "");
  return { timestamp, value: fixed === "-0" ? "0" : fixed };
}

function decimalValue(value: number): string {
  return numberPoint("1970-01-01T00:00:00.000Z", value).value;
}

function formatParameter(value: number): string {
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 4,
    useGrouping: false,
  }).format(value);
}

function genericIndicator(
  type: GenericTechnicalIndicatorType,
  label: string,
  parameters: Record<string, number>,
  series: TechnicalIndicatorNamedSeries[]
): GenericTechnicalIndicatorSeries {
  return { label, parameters, series, type };
}

function namedSeries(
  key: string,
  label: string,
  candles: MarketCandle[],
  values: (number | null)[]
): TechnicalIndicatorNamedSeries {
  return {
    key,
    label,
    points: values.flatMap((value, index) =>
      value === null || !Number.isFinite(value) || !candles[index]
        ? []
        : [numberPoint(candles[index].timestamp, value)]
    ),
  };
}

function valuesAtCandles(
  candles: MarketCandle[],
  points: TechnicalIndicatorLinePoint[]
): (number | null)[] {
  const byTimestamp = new Map(
    points.map((point) => [point.timestamp, finiteNumber(point.value)])
  );
  return candles.map((candle) => byTimestamp.get(candle.timestamp) ?? null);
}

function simpleMovingAverageNullableValues(
  values: (number | null)[],
  period: number
): (number | null)[] {
  const result: (number | null)[] = Array.from(
    { length: values.length },
    () => null
  );
  for (let index = period - 1; index < values.length; index += 1) {
    const window = values.slice(index - period + 1, index + 1);
    if (window.some((value) => value === null)) continue;
    result[index] =
      window.reduce<number>((sum, value) => sum + (value ?? 0), 0) / period;
  }
  return result;
}

function exponentialMovingAverageNullableValues(
  values: (number | null)[],
  period: number
): (number | null)[] {
  const result: (number | null)[] = Array.from(
    { length: values.length },
    () => null
  );
  const numericValues: number[] = [];
  const indexes: number[] = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value == null) continue;
    numericValues.push(value);
    indexes.push(index);
  }
  const averages = exponentialMovingAverageValues(numericValues, period);
  for (let index = 0; index < averages.length; index += 1) {
    const value = averages[index];
    if (value == null) continue;
    result[indexes[index]!] = value;
  }
  return result;
}

function rollingSumNullableValues(
  values: (number | null)[],
  period: number
): (number | null)[] {
  const result: (number | null)[] = Array.from(
    { length: values.length },
    () => null
  );
  for (let index = period - 1; index < values.length; index += 1) {
    const window = values.slice(index - period + 1, index + 1);
    if (window.some((value) => value === null)) continue;
    result[index] = window.reduce<number>(
      (sum, value) => sum + (value ?? 0),
      0
    );
  }
  return result;
}

function rollingMaximumValues(
  values: number[],
  period: number
): (number | null)[] {
  return values.map((_value, index) =>
    index < period - 1
      ? null
      : Math.max(...values.slice(index - period + 1, index + 1))
  );
}

function rollingMinimumValues(
  values: number[],
  period: number
): (number | null)[] {
  return values.map((_value, index) =>
    index < period - 1
      ? null
      : Math.min(...values.slice(index - period + 1, index + 1))
  );
}

function midpointValues(
  high: number[],
  low: number[],
  period: number
): (number | null)[] {
  const maximum = rollingMaximumValues(high, period);
  const minimum = rollingMinimumValues(low, period);
  return maximum.map((value, index) =>
    value === null || minimum[index] === null
      ? null
      : (value + minimum[index]!) / 2
  );
}

function shiftForwardNullableValues(
  values: (number | null)[],
  count: number
): (number | null)[] {
  return values.map((_value, index) =>
    index < count ? null : (values[index - count] ?? null)
  );
}

function stochasticNullableValues(
  values: (number | null)[],
  period: number
): (number | null)[] {
  return values.map((value, index) => {
    if (value === null || index < period - 1) return null;
    const window = values.slice(index - period + 1, index + 1);
    if (window.some((item) => item === null)) return null;
    const numeric = window.filter((item): item is number => item !== null);
    const minimum = Math.min(...numeric);
    const maximum = Math.max(...numeric);
    return maximum === minimum
      ? 0
      : ((value - minimum) / (maximum - minimum)) * 100;
  });
}

function accumulationDistributionValues(candles: MarketCandle[]): number[] {
  let total = 0;
  return candles.map((candle) => {
    const high = finiteNumber(candle.high);
    const low = finiteNumber(candle.low);
    const range = high - low;
    const multiplier =
      range === 0 ? 0 : (2 * finiteNumber(candle.close) - low - high) / range;
    total += multiplier * finiteNumber(candle.volume);
    return total;
  });
}

function wilderAverageValues(
  values: number[],
  period: number
): (number | null)[] {
  const result: (number | null)[] = Array.from(
    { length: values.length },
    () => null
  );
  if (values.length < period) return result;
  let previous =
    values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  result[period - 1] = previous;
  for (let index = period; index < values.length; index += 1) {
    previous = (previous * (period - 1) + values[index]!) / period;
    result[index] = previous;
  }
  return result;
}

function wilderAverageNullableValues(
  values: (number | null)[],
  period: number
): (number | null)[] {
  const result: (number | null)[] = Array.from(
    { length: values.length },
    () => null
  );
  const seed: number[] = [];
  let previous: number | null = null;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value == null) continue;
    if (previous === null) {
      seed.push(value);
      if (seed.length < period) continue;
      previous = seed.reduce((sum, item) => sum + item, 0) / period;
      result[index] = previous;
      continue;
    }
    previous = (previous * (period - 1) + value) / period;
    result[index] = previous;
  }
  return result;
}

function directionalMovementValues(candles: MarketCandle[], period: number) {
  const high = candles.map((candle) => finiteNumber(candle.high));
  const low = candles.map((candle) => finiteNumber(candle.low));
  const close = candles.map((candle) => finiteNumber(candle.close));
  const plusDm = high.map((value, index) => {
    if (index === 0) return 0;
    const up = value - high[index - 1]!;
    const down = low[index - 1]! - low[index]!;
    return up > down && up > 0 ? up : 0;
  });
  const minusDm = low.map((value, index) => {
    if (index === 0) return 0;
    const up = high[index]! - high[index - 1]!;
    const down = low[index - 1]! - value;
    return down > up && down > 0 ? down : 0;
  });
  const trueRange = high.map((value, index) =>
    index === 0
      ? value - low[index]!
      : Math.max(
          value - low[index]!,
          Math.abs(value - close[index - 1]!),
          Math.abs(low[index]! - close[index - 1]!)
        )
  );
  const atr = wilderAverageValues(trueRange, period);
  const smoothedPlus = wilderAverageValues(plusDm, period);
  const smoothedMinus = wilderAverageValues(minusDm, period);
  const plusDi = smoothedPlus.map((value, index) =>
    value === null || atr[index] === null || atr[index] === 0
      ? null
      : (value / atr[index]!) * 100
  );
  const minusDi = smoothedMinus.map((value, index) =>
    value === null || atr[index] === null || atr[index] === 0
      ? null
      : (value / atr[index]!) * 100
  );
  const dx = plusDi.map((value, index) => {
    const minus = minusDi[index];
    if (value === null || minus == null) return null;
    const total = value + minus;
    return total === 0 ? 0 : (Math.abs(value - minus) / total) * 100;
  });
  const adx = wilderAverageNullableValues(dx, period);
  const adxr = adx.map((value, index) =>
    value === null || index < period || adx[index - period] === null
      ? null
      : (value + adx[index - period]!) / 2
  );
  return { adx, adxr, dx, minusDi, plusDi };
}

function relativeStrengthValue(
  averageGain: number,
  averageLoss: number
): number {
  if (averageGain === 0 && averageLoss === 0) return 50;
  if (averageLoss === 0) return 100;
  if (averageGain === 0) return 0;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

function simpleMovingAverageValues(
  values: number[],
  period: number
): (number | null)[] {
  const result: (number | null)[] = Array.from(
    { length: values.length },
    () => null
  );
  let sum = 0;
  for (let index = 0; index < values.length; index += 1) {
    sum += values[index]!;
    if (index >= period) sum -= values[index - period]!;
    if (index >= period - 1) result[index] = sum / period;
  }
  return result;
}

function exponentialMovingAverageValues(
  values: number[],
  period: number
): (number | null)[] {
  const result: (number | null)[] = Array.from(
    { length: values.length },
    () => null
  );
  if (values.length < period) return result;

  let previous =
    values.slice(0, period).reduce((sum, value) => sum + value, 0) / period;
  result[period - 1] = previous;
  const multiplier = 2 / (period + 1);
  for (let index = period; index < values.length; index += 1) {
    previous = (values[index]! - previous) * multiplier + previous;
    result[index] = previous;
  }
  return result;
}

function assertDecimal(value: string): void {
  parseDecimal(value);
}

function multiplySquareRootAndRound(
  radicand: bigint,
  multiplier: bigint,
  divisor: bigint
): bigint {
  if (radicand < 0n || multiplier < 0n || divisor <= 0n) {
    throw new Error("Invalid square root calculation");
  }
  if (radicand === 0n || multiplier === 0n) return 0n;

  const scaledRadicand = radicand * multiplier * multiplier;
  const quotient = integerSquareRoot(scaledRadicand) / divisor;
  const midpoint = 2n * quotient + 1n;
  return 4n * scaledRadicand >= divisor * divisor * midpoint * midpoint
    ? quotient + 1n
    : quotient;
}

function integerSquareRoot(value: bigint): bigint {
  if (value < 0n) {
    throw new Error("Cannot calculate the square root of a negative value");
  }
  if (value < 2n) return value;

  let previous = value;
  let current = (previous + 1n) / 2n;
  while (current < previous) {
    previous = current;
    current = (current + value / current) / 2n;
  }
  return previous;
}
