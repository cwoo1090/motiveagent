import type { ChartSubmission, PriceChartSnapshot } from "./contract.ts";
import { defaultIndicatorRequest } from "./indicator-requests.ts";
import { computeChartStudies } from "./study-calculation.ts";
import type { TechnicalIndicatorRequest } from "./technical-indicators.ts";

export { computeChartStudies, lastBarClosed } from "./study-calculation.ts";

export function computeDefaultChartStudy(
  snapshot: Pick<
    ChartSubmission,
    "candles" | "visibleFrom" | "interval" | "timeZone" | "observedAt"
  > &
    Partial<Pick<PriceChartSnapshot, "studies">>,
  type: TechnicalIndicatorRequest["type"]
) {
  const request = defaultIndicatorRequest(type);
  const { type: _type, ...parameters } = request;
  const stored = snapshot.studies?.find(
    (study) =>
      study.type === type &&
      Object.entries(parameters).every(
        ([key, value]) => study.parameters[key] === value
      )
  );
  if (stored) return stored;
  const [study] = computeChartStudies(
    snapshot.candles,
    snapshot.visibleFrom,
    [request],
    snapshot.observedAt
      ? {
          interval: snapshot.interval,
          timeZone: snapshot.timeZone,
          observedAt: Date.parse(snapshot.observedAt),
        }
      : undefined
  ).studies;
  if (!study) throw new Error(`Missing chart calculation for ${type}`);
  return study;
}
