import { z } from "zod";

const tradingDay = z.iso.date();
const instant = z.iso.datetime({ offset: true });
export const chartBarTime = z
  .string()
  .max(48)
  .refine(
    (text) =>
      tradingDay.safeParse(text).success || instant.safeParse(text).success
  );

// The date of a drawing can precede the date when its interpretation was possible.
export const chartEvaluationTime = chartBarTime
  .optional()
  .describe(
    "Last bar needed to evaluate the claim (window end or latest pivot confirmation). Marks remain on event bars."
  );

export function chartBarLookup(
  candles: readonly { at: string }[],
  interval: "1d" | "1m",
  timeZone: string
) {
  const day = new Intl.DateTimeFormat("sv-SE", {
    dateStyle: "short",
    timeZone,
  });
  const indices = new Map<string, number>();
  for (const [bar, candle] of candles.entries()) {
    const at = new Date(candle.at);
    indices.set(at.toISOString(), bar);
    if (interval === "1d") indices.set(day.format(at), bar);
  }
  return (at: string) =>
    indices.get(at.includes("T") ? new Date(at).toISOString() : at);
}
