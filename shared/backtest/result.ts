import { z } from "zod";

export const backtestResult = z.object({
  curve: z
    .array(
      z.object({
        date: z.iso.date(),
        equity: z.number().nonnegative(),
        benchmark: z.number().nonnegative(),
      })
    )
    .min(2)
    .max(1500),
  trades: z
    .array(
      z.object({
        date: z.iso.date(),
        signalDate: z.iso.date(),
        symbol: z.string(),
        side: z.enum(["buy", "sell"]),
        price: z.number().positive(),
        quantity: z.number().positive(),
        cost: z.number().nonnegative(),
        reason: z.string().max(200),
      })
    )
    .max(2000),
});

export const backtestView = backtestResult.extend({
  strategy: z.string(),
  symbols: z.array(z.string()),
  currency: z.enum(["KRW", "USD"]),
  feeBps: z.number(),
  assumptions: z.string(),
  sources: z.array(
    z.object({ title: z.string(), url: z.url({ protocol: /^https?$/u }) })
  ),
  comparison: z
    .object({
      strategy: z.string(),
      curve: backtestResult.shape.curve,
    })
    .optional(),
});
