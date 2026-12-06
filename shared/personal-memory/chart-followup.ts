import { z } from "zod";
import { chartSnapshot } from "../telegram-chart/contract";

export const chartCloseObservationSchema = z
  .object({
    symbol: chartSnapshot.shape.symbol,
    name: chartSnapshot.shape.name,
    unit: chartSnapshot.shape.unit,
    sessionDate: z.iso.date(),
    observedAt: z.iso.datetime({ offset: true }),
    close: z.number().positive(),
    sma: z.number().positive(),
    period: z.int().min(2).max(1000),
    relation: z.enum(["above", "at", "below"]),
  })
  .refine(
    ({ close, sma, relation }) =>
      relation === (close > sma ? "above" : close < sma ? "below" : "at")
  );

export type ChartCloseObservation = z.infer<typeof chartCloseObservationSchema>;

export const chartWatchContactDecisionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("send_now"),
    reason: z.string().trim().min(1).max(600),
    text: z.string().trim().min(1).max(700),
  }),
  z.object({
    action: z.enum(["use_on_return", "close"]),
    reason: z.string().trim().min(1).max(600),
  }),
]);

export type ChartWatchContactDecision = z.infer<
  typeof chartWatchContactDecisionSchema
>;
