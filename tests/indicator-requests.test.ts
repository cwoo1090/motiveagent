import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  indicatorExpression,
  indicatorRequest,
  indicatorType,
} from "@shared/telegram-chart/indicator-requests";
import {
  calculateTechnicalIndicators,
  getTechnicalIndicatorWarmupCount,
  technicalIndicatorRegistry,
} from "@shared/telegram-chart/technical-indicators";

describe("chart indicator requests", () => {
  it("exposes a plain string to the provider and checks all 36 engine study names locally", () => {
    const json = indicatorExpression["~standard"].jsonSchema.input({
      target: "draft-07",
    });
    expect(json).toMatchObject({ type: "string", maxLength: 160 });
    expect(Object.keys(json).toSorted()).toEqual([
      "$schema",
      "description",
      "maxLength",
      "minLength",
      "type",
    ]);
    expect(indicatorType.options).toHaveLength(36);
    expect(indicatorType.options.toSorted()).toEqual(
      Object.keys(technicalIndicatorRegistry).toSorted()
    );
  });

  it("resolves every study into parameters accepted by the original calculator", () => {
    for (const type of Object.keys(technicalIndicatorRegistry)) {
      const required = ["sma", "ema", "bollinger"].includes(type)
        ? { period: 20 }
        : {};
      const request = indicatorRequest.parse({ type, ...required });
      const expression = "period" in required ? `${type}(period=20)` : type;
      expect(indicatorExpression.parse(expression)).toEqual(request);
      expect(indicatorRequest.parse(request)).toEqual(request);
      expect(getTechnicalIndicatorWarmupCount(request)).toBeLessThanOrEqual(
        200
      );
      expect(calculateTechnicalIndicators([], [request])[0]?.type).toBe(type);
    }
  });

  it("keeps a distinct length for each requested EMA", () => {
    const requests = [15, 56, 112, 224, 1000].map((period) => ({
      type: "ema",
      period,
    }));
    const parsed = z.array(indicatorRequest).parse(requests);
    expect(parsed).toEqual(requests);
    expect(parsed.map(getTechnicalIndicatorWarmupCount)).toEqual([
      14, 55, 111, 223, 999,
    ]);
    expect(
      calculateTechnicalIndicators([], parsed).map((series) => series.label)
    ).toEqual(["EMA 15", "EMA 56", "EMA 112", "EMA 224", "EMA 1000"]);
  });

  it("fills only the unspecified parameters and preserves decimal overrides", () => {
    expect(indicatorRequest.parse({ type: "macd", slowPeriod: 33 })).toEqual({
      type: "macd",
      fastPeriod: 12,
      signalPeriod: 9,
      slowPeriod: 33,
    });
    expect(
      indicatorRequest.parse({ type: "ichimoku", displacement: 20 })
    ).toEqual({
      type: "ichimoku",
      basePeriod: 26,
      conversionPeriod: 9,
      displacement: 20,
      spanBPeriod: 52,
    });
    expect(indicatorRequest.parse({ type: "rmi" })).toEqual({
      type: "rmi",
      period: 14,
      momentumPeriod: 5,
    });
    expect(
      indicatorRequest.parse({
        type: "bollinger",
        period: 34,
        standardDeviations: 2.5,
      })
    ).toEqual({
      type: "bollinger",
      period: 34,
      standardDeviations: 2.5,
    });
    expect(indicatorRequest.parse({ type: "volume_profile" })).toEqual({
      type: "volume_profile",
      binCount: 7,
    });
  });

  it("parses numeric named arguments, including whitespace and decimal values", () => {
    expect(indicatorExpression.parse("ema(period=224)")).toEqual({
      type: "ema",
      period: 224,
    });
    expect(
      indicatorExpression.parse(" macd(slowPeriod = 34, signalPeriod=5) ")
    ).toEqual({
      type: "macd",
      fastPeriod: 12,
      slowPeriod: 34,
      signalPeriod: 5,
    });
    expect(
      indicatorExpression.parse("parabolic_sar(accelerationStep=.05)")
    ).toEqual({
      type: "parabolic_sar",
      initialAcceleration: 0.02,
      accelerationStep: 0.05,
      maxAcceleration: 0.2,
    });
  });

  it.each([
    "",
    "rsi(14)",
    "ema()",
    "ema",
    "rsi(period=14,period=10)",
    "rsi(type=1)",
    "rsi(period=14,)",
    "rsi(period=NaN)",
    "rsi(period=Infinity)",
    "rsi(period=1001)",
    "rsi(slowPeriod=12)",
    "rsi(period=2+3)",
    "rsi((period=14))",
    "rsi(period=14)tail",
    "new_indicator(period=14)",
    "macd(fastPeriod=30)",
    "a".repeat(161),
    "ichimoku(basePeriod=20,conversionPeriod=5,spanBPeriod=40,displacement=4,period=1)",
  ])("rejects invalid expression %j", (expression) => {
    expect(indicatorExpression.safeParse(expression).success).toBe(false);
  });

  it.each([
    { type: "sma" },
    { type: "ema" },
    { type: "bollinger" },
    { type: "ema", period: 1001 },
    { type: "ema", period: 1 },
    { type: "rsi", period: 201 },
    { type: "rsi", period: 14.5 },
    { type: "stochastic", kPeriod: 1 },
    { type: "stochastic_rsi", kPeriod: 51 },
    { type: "stochastic_rsi", rsiPeriod: 100, stochasticPeriod: 100 },
    { type: "rsi", signalPeriod: 14 },
    { type: "obv", period: 2 },
    { type: "rsi", length: 14 },
    { type: "vwap", anchorTimestamp: "2025-01-01" },
    { type: "macd", fastPeriod: 27 },
    { type: "price_oscillator", slowPeriod: 10 },
    { type: "ichimoku", basePeriod: 7 },
    { type: "parabolic_sar", accelerationStep: 0.25 },
    { type: "volume_profile", binCount: 51 },
    { type: "dmi", period: 68 },
    { type: "ema224" },
  ])("rejects invalid request %j", (input) => {
    expect(indicatorRequest.safeParse(input).success).toBe(false);
  });
});
