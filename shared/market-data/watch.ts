import { z } from "zod";
import { indicatorRequest } from "@shared/telegram-chart/indicator-requests";

const symbol = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9.-]{0,15}$/u);

const market = z.enum(["KR", "US"]);
const watchInterval = z.enum(["1m", "1d"]);
const watchLabel = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\r\n\p{Cc}]+$/u);
const operand = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("number"), value: z.number() }),
  z.strictObject({
    kind: z.literal("candle"),
    interval: watchInterval,
    field: z.enum(["open", "high", "low", "close", "volume"]),
  }),
  z.strictObject({
    kind: z.literal("indicator"),
    interval: watchInterval,
    request: indicatorRequest.refine(
      ({ type }) =>
        !["anchored_vwap", "volume_profile", "williams_fractal"].includes(type),
      "Use a numeric study that is available on the current bar."
    ),
    series: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .describe(
        "Chart series key, e.g. sma, rsi, macd, signal, histogram, upper or lower. Omit for a single-line study."
      )
      .optional(),
  }),
]);
const comparison = z
  .strictObject({
    left: operand,
    op: z.enum([
      "gt",
      "gte",
      "lt",
      "lte",
      "eq",
      "crosses_above",
      "crosses_below",
    ]),
    right: operand,
  })
  .refine(
    ({ left, right }) => left.kind !== "number" || right.kind !== "number",
    "At least one operand must read market data."
  );
const candleWatch = {
  symbol,
  market,
  evaluation: watchInterval,
  label: watchLabel,
};

export const marketWatchRule = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("price_cross"),
    symbol,
    market,
    direction: z.enum(["above", "below"]),
    threshold: z.number().positive(),
  }),
  z.strictObject({
    ...candleWatch,
    kind: z.literal("technical"),
    anyOf: z
      .array(z.strictObject({ allOf: z.array(comparison).min(1).max(6) }))
      .min(1)
      .max(4),
  }),
  z
    .strictObject({
      ...candleWatch,
      kind: z.literal("python"),
      lookback: z.strictObject({
        "1m": z.int().min(2).max(500).optional(),
        "1d": z.int().min(2).max(500).optional(),
      }),
      script: z
        .string()
        .trim()
        .min(1)
        .max(12_000)
        .describe(
          "Standard-library Python. Read one JSON object from load_rows(0). Use emit({matched: bool, evidence: [{label, value}]}) once. Read only supplied bars and use the latest evaluation bar."
        ),
    })
    .refine(
      ({ lookback, evaluation }) => lookback[evaluation] !== undefined,
      "Include at least two bars of the evaluation interval in lookback."
    ),
  z.strictObject({
    kind: z.literal("sec_filing"),
    symbol,
    forms: z
      .array(
        z.enum([
          "8-K",
          "10-K",
          "10-Q",
          "20-F",
          "6-K",
          "40-F",
          "S-1",
          "F-1",
          "SC 13D",
          "SC 13G",
          "4",
        ])
      )
      .min(1)
      .max(11),
  }),
  z.strictObject({
    kind: z.literal("dart_filing"),
    company: z.string().trim().min(1).max(160),
    corpCode: z
      .string()
      .regex(/^\d{8}$/u)
      .optional(),
    titleContains: z
      .array(
        z
          .string()
          .trim()
          .min(2)
          .max(60)
          .regex(/[\p{L}\p{N}]/u)
      )
      .max(6)
      .default([]),
    corrections: z.enum(["include", "only", "exclude"]).default("include"),
  }),
  z.strictObject({
    kind: z.literal("news_change"),
    subject: z.string().trim().min(1).max(100),
    query: z.string().trim().min(5).max(240),
    known: z.string().trim().min(1).max(600),
    changes: z.string().trim().min(1).max(400),
    issuerSymbol: symbol.optional(),
  }),
]);

export type MarketWatchRule = z.infer<typeof marketWatchRule>;

export function marketWatchNeedsValidation(rule: MarketWatchRule) {
  return rule.kind !== "price_cross" && rule.kind !== "news_change";
}

export const marketWatchDocumentKinds: readonly MarketWatchRule["kind"][] = [
  "sec_filing",
  "dart_filing",
  "news_change",
];

export interface MarketWatchObservation {
  id: string;
  title: string;
  url: string;
  at: string;
  source: string;
  excerpt?: string;
}

export interface MarketWatchState {
  price?: { value: number; at: string };
  seen?: string[];
  facts?: string[];
  candle?: { at: string; matched: boolean };
  dart?: { from: string; receipts: { id: string; date: string }[] };
}

export interface MarketWatchAlert {
  key: string;
  text: string;
  evidence: MarketWatchObservation;
}
