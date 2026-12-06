import { z } from "zod";
import {
  getTechnicalIndicatorWarmupCount,
  maximumMovingAveragePeriod,
  type TechnicalIndicatorRequest,
} from "./technical-indicators.ts";

type StudyType = TechnicalIndicatorRequest["type"];

function integer(min: number, max: number) {
  return z.int().min(min).max(max);
}

function study<
  const Type extends StudyType,
  const Params extends Record<string, z.ZodType>,
>(type: Type, parameters: Params) {
  return z.strictObject({ type: z.literal(type), ...parameters });
}

const periods = integer(2, 200);
const movingAveragePeriod = integer(2, maximumMovingAveragePeriod);
const smoothing = integer(1, 50);
const shortPeriod = integer(2, 100);
const deviations = z.number().min(0.5).max(5);
const acceleration = z.number().min(0.001).max(1);
const multiplier = z.number().min(0.1).max(20);
const percentage = z.number().min(0.1).max(100);
const bandParameters = {
  period: periods.default(20),
  standardDeviations: deviations.default(2),
};

function oscillator<
  const Type extends
    | "volume_oscillator"
    | "chaikin_oscillator"
    | "price_oscillator",
>(type: Type, fast: number, slow: number) {
  return study(type, {
    fastPeriod: integer(2, 199).default(fast),
    slowPeriod: integer(3, 200).default(slow),
  }).refine(({ fastPeriod, slowPeriod }) => fastPeriod < slowPeriod, {
    message: "fastPeriod must be shorter than slowPeriod",
    path: ["fastPeriod"],
  });
}

// The original Motive price-chart contract supplies these defaults. Its SMA/EMA
// length limit is extended here to match this viewer's available candle history.
const studies = {
  sma: study("sma", { period: movingAveragePeriod }),
  ema: study("ema", { period: movingAveragePeriod }),
  bollinger: study("bollinger", {
    ...bandParameters,
    period: periods,
  }),
  rsi: study("rsi", { period: periods.default(14) }),
  macd: study("macd", {
    fastPeriod: shortPeriod.default(12),
    slowPeriod: integer(3, 150).default(26),
    signalPeriod: integer(2, 50).default(9),
  }).refine(({ fastPeriod, slowPeriod }) => fastPeriod < slowPeriod, {
    message: "fastPeriod must be shorter than slowPeriod",
    path: ["fastPeriod"],
  }),
  stochastic: study("stochastic", {
    kPeriod: shortPeriod.default(14),
    smoothKPeriod: smoothing.default(3),
    dPeriod: smoothing.default(3),
  }),
  atr: study("atr", { period: periods.default(14) }),
  obv: study("obv", {}),
  supertrend: study("supertrend", {
    period: periods.default(10),
    multiplier: multiplier.default(3),
  }),
  envelope: study("envelope", {
    period: periods.default(20),
    percentage: percentage.default(10),
  }),
  parabolic_sar: study("parabolic_sar", {
    initialAcceleration: acceleration.default(0.02),
    accelerationStep: acceleration.default(0.02),
    maxAcceleration: acceleration.default(0.2),
  }).refine(
    ({ initialAcceleration, accelerationStep, maxAcceleration }) =>
      Math.max(initialAcceleration, accelerationStep) <= maxAcceleration,
    {
      message:
        "initialAcceleration and accelerationStep must be at most maxAcceleration",
      path: ["maxAcceleration"],
    }
  ),
  price_channel: study("price_channel", { period: periods.default(20) }),
  vwap: study("vwap", {}),
  ichimoku: study("ichimoku", {
    conversionPeriod: shortPeriod.default(9),
    basePeriod: shortPeriod.default(26),
    spanBPeriod: integer(2, 150).default(52),
    displacement: smoothing.default(26),
  }).refine(
    ({ conversionPeriod, basePeriod, spanBPeriod }) =>
      conversionPeriod <= basePeriod && basePeriod <= spanBPeriod,
    {
      message:
        "Ichimoku periods must satisfy conversionPeriod <= basePeriod <= spanBPeriod",
      path: ["basePeriod"],
    }
  ),
  williams_fractal: study("williams_fractal", { period: smoothing.default(2) }),
  anchored_vwap: study("anchored_vwap", {}),
  volume_profile: study("volume_profile", {
    binCount: integer(2, 50).default(7),
  }),
  mass_index: study("mass_index", { period: integer(2, 50).default(10) }),
  momentum: study("momentum", { period: periods.default(12) }),
  volume_oscillator: oscillator("volume_oscillator", 5, 10),
  bollinger_percent_b: study("bollinger_percent_b", bandParameters),
  bollinger_bandwidth: study("bollinger_bandwidth", bandParameters),
  stochastic_rsi: study("stochastic_rsi", {
    rsiPeriod: shortPeriod.default(14),
    stochasticPeriod: shortPeriod.default(14),
    kPeriod: smoothing.default(3),
    dPeriod: smoothing.default(3),
  }),
  williams_r: study("williams_r", { period: periods.default(14) }),
  disparity: study("disparity", { period: periods.default(20) }),
  intraday_intensity: study("intraday_intensity", {
    period: periods.default(21),
  }),
  chaikin_oscillator: oscillator("chaikin_oscillator", 3, 10),
  trix: study("trix", { period: integer(2, 50).default(18) }),
  price_oscillator: oscillator("price_oscillator", 10, 21),
  ad_line: study("ad_line", {}),
  adx: study("adx", { period: shortPeriod.default(14) }),
  cci: study("cci", {
    period: shortPeriod.default(20),
    signalPeriod: shortPeriod.default(20),
  }),
  dmi: study("dmi", { period: integer(2, 67).default(14) }),
  mfi: study("mfi", { period: periods.default(14) }),
  roc: study("roc", { period: periods.default(12) }),
  rmi: study("rmi", {
    period: shortPeriod.default(14),
    momentumPeriod: shortPeriod.default(5),
  }),
} satisfies {
  [T in StudyType]: z.ZodType<TechnicalIndicatorRequest & { type: T }>;
};

export const indicatorType = z.enum(
  Object.values(studies).map((schema) => schema.shape.type.value)
);

export const indicatorRequest = z
  .strictObject({
    type: indicatorType,
    period: integer(1, maximumMovingAveragePeriod)
      .optional()
      .describe("Required for sma, ema and bollinger. In bars."),
    fastPeriod: integer(2, 199).optional(),
    slowPeriod: integer(3, 200).optional(),
    signalPeriod: shortPeriod.optional(),
    kPeriod: integer(1, 100).optional(),
    smoothKPeriod: smoothing.optional(),
    dPeriod: smoothing.optional(),
    rsiPeriod: shortPeriod.optional(),
    stochasticPeriod: shortPeriod.optional(),
    momentumPeriod: shortPeriod.optional(),
    basePeriod: shortPeriod.optional(),
    conversionPeriod: shortPeriod.optional(),
    displacement: smoothing.optional(),
    spanBPeriod: integer(2, 150).optional(),
    binCount: integer(2, 50).optional(),
    standardDeviations: deviations.optional(),
    multiplier: multiplier.optional(),
    percentage: percentage.optional(),
    accelerationStep: acceleration.optional(),
    initialAcceleration: acceleration.optional(),
    maxAcceleration: acceleration.optional(),
  })
  .transform((input, ctx): TechnicalIndicatorRequest => {
    const parsed = studies[input.type].safeParse(input);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: "custom",
          path: issue.path,
          message: issue.message,
        });
      }
      return z.NEVER;
    }
    const request = parsed.data;
    if (
      request.type !== "sma" &&
      request.type !== "ema" &&
      getTechnicalIndicatorWarmupCount(request) > 200
    ) {
      ctx.addIssue({
        code: "custom",
        message: `${request.type} requires more than 200 warm-up candles`,
      });
      return z.NEVER;
    }
    return request;
  });

export function defaultIndicatorRequest(type: StudyType) {
  const period = type === "sma" || type === "ema" || type === "bollinger";
  return indicatorRequest.parse(period ? { type, period: 20 } : { type });
}

export const defaultIndicatorWarmupBars = Math.max(
  ...indicatorType.options.map((type) =>
    getTechnicalIndicatorWarmupCount(defaultIndicatorRequest(type))
  )
);

// A string keeps the provider's constrained decoder independent of the number
// of study types and optional parameters. Parsing still uses the numeric contract.
// Group common signatures so every study and parameter remains discoverable
// without repeating the same list of keys in every chart tool definition.
const studiesByParameters = new Map<string, string[]>();
for (const definition of Object.values(studies)) {
  const parameters = Object.keys(definition.shape)
    .filter((key) => key !== "type")
    .join(",");
  const names = studiesByParameters.get(parameters) ?? [];
  names.push(definition.shape.type.value);
  studiesByParameters.set(parameters, names);
}
const parameterGuide = Array.from(
  studiesByParameters,
  ([parameters, names]) => `${names.join("/")}:${parameters || "none"}`
).join("; ");

export const indicatorExpression = z
  .string()
  .min(1)
  .max(160)
  .transform((expression, ctx) => {
    const match = /^([a-z_]+)(?:\(([^()]+)\))?$/u.exec(expression.trim());
    const type = indicatorType.safeParse(match?.[1]);
    if (!type.success) {
      ctx.addIssue({
        code: "custom",
        message: "Use a supported study name or name(parameter=value).",
      });
      return z.NEVER;
    }

    const assignments = match?.[2]?.split(",") ?? [];
    if (assignments.length > 4) {
      ctx.addIssue({
        code: "custom",
        message: "A study takes at most four named parameters.",
      });
      return z.NEVER;
    }
    const parameters = new Map<string, number>();
    for (const assignment of assignments) {
      const parts = /^([a-z][a-zA-Z]*)\s*=\s*(\d+(?:\.\d+)?|\.\d+)$/u.exec(
        assignment.trim()
      );
      const key = parts?.[1];
      if (!key || key === "type" || parameters.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: "Use each parameter once as name=number.",
        });
        return z.NEVER;
      }
      parameters.set(key, Number(parts[2]));
    }
    return { ...Object.fromEntries(parameters), type: type.data };
  })
  .pipe(indicatorRequest)
  .describe(
    `Use name or name(key=value,...), e.g. rsi or ema(period=224). SMA, EMA and Bollinger require period; other parameters default. Names sharing keys: ${parameterGuide}.`
  );
