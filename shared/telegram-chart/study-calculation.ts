import type { ChartSubmission, PriceChartSnapshot } from "./contract.ts";
import {
  calculateTechnicalIndicators,
  getTechnicalIndicatorWarmupCount,
  type TechnicalIndicatorLinePoint,
  type TechnicalIndicatorRequest,
  type TechnicalIndicatorSeries,
} from "./technical-indicators.ts";

type Study = PriceChartSnapshot["studies"][number];
type StudyLine = Study["series"][number];
type Observation = Pick<ChartSubmission, "interval" | "timeZone"> & {
  observedAt: number;
};

export function lastBarClosed(at: string, observation?: Observation) {
  if (!observation) return null;
  const { observedAt } = observation;
  if (observation.interval === "1m")
    return Date.parse(at) + 60_000 <= observedAt;
  // The quote feed has no finalization flag or exchange-session calendar.
  // A same-date daily bar can still change during exceptional/extended sessions.
  const day = new Intl.DateTimeFormat("sv-SE", {
    timeZone: observation.timeZone,
    dateStyle: "short",
  });
  return day.format(new Date(at)) < day.format(observedAt) ? true : null;
}

function projectStudy(
  result: TechnicalIndicatorSeries,
  parameters: Study["parameters"],
  visible: Map<string, number>
): Study {
  const study: Study = {
    type: result.type,
    label: result.label,
    parameters,
    pane: "price",
    series: [],
  };
  function line(
    key: string,
    label: string,
    data: TechnicalIndicatorLinePoint[],
    kind: StudyLine["kind"] = "line"
  ): StudyLine {
    const points: StudyLine["points"] = [];
    for (const { timestamp, value } of data) {
      const bar = visible.get(timestamp);
      if (bar !== undefined) points.push([bar, Number(value)]);
    }
    return { key, label, kind, points };
  }
  if ("series" in result) {
    study.pane = "lower";
    study.series = result.series.map(({ key, label, points }) =>
      line(key, label, points)
    );
    return study;
  }
  switch (result.type) {
    case "rsi":
    case "atr":
    case "obv":
      study.pane = "lower";
      study.series = [line(result.type, result.label, result.points)];
      break;
    case "sma":
    case "ema":
    case "vwap":
      study.series = [line(result.type, result.label, result.points)];
      break;
    case "anchored_vwap":
      if (result.anchorTimestamp) study.anchor = result.anchorTimestamp;
      study.series = [line(result.type, result.label, result.points)];
      break;
    case "parabolic_sar":
      study.series = [line("sar", result.label, result.points, "dots")];
      break;
    case "bollinger":
    case "envelope":
    case "price_channel":
      study.series = [
        line("upper", "상단", result.upperPoints),
        line("middle", "중심", result.middlePoints),
        line("lower", "하단", result.lowerPoints),
      ];
      break;
    case "macd":
      study.pane = "lower";
      study.series = [
        line("macd", "MACD", result.macdPoints),
        line("signal", "시그널", result.signalPoints),
        line("histogram", "히스토그램", result.histogramPoints, "histogram"),
      ];
      break;
    case "stochastic":
      study.pane = "lower";
      study.series = [
        line("k", "%K", result.kPoints),
        line("d", "%D", result.dPoints),
      ];
      break;
    case "supertrend":
      study.series = [
        line("up", "상승 추세", result.upPoints),
        line("down", "하락 추세", result.downPoints),
      ];
      break;
    case "ichimoku":
      // All three spans already carry their display timestamps from the engine.
      study.series = [
        line("conversion", "전환선", result.conversionPoints),
        line("base", "기준선", result.basePoints),
        line("span_a", "선행스팬 1", result.spanAPoints),
        line("span_b", "선행스팬 2", result.spanBPoints),
        line("lagging", "후행스팬", result.laggingPoints),
      ];
      break;
    case "williams_fractal": {
      const markers: NonNullable<Study["markers"]> = [];
      for (const [kind, points] of [
        ["high", result.highPoints],
        ["low", result.lowPoints],
      ] as const) {
        for (const { timestamp, value } of points) {
          const bar = visible.get(timestamp);
          if (bar !== undefined)
            markers.push({
              bar,
              confirmedBar: bar + result.period,
              kind,
              value: Number(value),
            });
        }
      }
      study.markers = markers.toSorted((a, b) => a.bar - b.bar);
      break;
    }
    case "volume_profile":
      study.bins = result.bins.map(({ bottom, top, value }) => ({
        bottom: Number(bottom),
        top: Number(top),
        value: Number(value),
      }));
      break;
    default:
      result satisfies never;
  }
  return study;
}

function timestampAt(timestamps: string[], bar: number) {
  const timestamp = timestamps[bar];
  if (!timestamp) throw new Error("Missing candle for study point");
  return timestamp;
}

function studyEvidence(
  study: Study,
  timestamps: string[],
  calculationFrom: string,
  asOfBarClosed: boolean | null
) {
  const last = timestamps.length - 1;
  const { type, label, parameters, anchor } = study;
  const lines = study.series
    // The close printed on the lagging line was observed displacement bars later.
    .filter(({ key }) => type !== "ichimoku" || key !== "lagging")
    .map(({ key, label: lineLabel, points }) => {
      const latest = points.at(-1);
      const previous = latest?.[0] === last ? points.at(-2) : latest;
      return {
        key,
        label: lineLabel,
        latest: latest?.[0] === last ? latest[1] : null,
        previous: previous?.[0] === last - 1 ? previous[1] : null,
      };
    });
  const lastConfirmed =
    study.markers &&
    (["high", "low"] as const).flatMap((kind) => {
      const pivot = study.markers?.findLast((marker) => marker.kind === kind);
      return pivot
        ? [
            {
              kind,
              at: timestampAt(timestamps, pivot.bar),
              confirmedAt: timestampAt(timestamps, pivot.confirmedBar),
              value: pivot.value,
            },
          ]
        : [];
    });
  const highestVolumeBin = study.bins?.reduce<
    NonNullable<Study["bins"]>[number] | null
  >((peak, bin) => (bin.value > (peak?.value ?? 0) ? bin : peak), null);
  return {
    type,
    label,
    parameters,
    asOf: timestampAt(timestamps, last),
    asOfBarClosed,
    previousAt: timestamps.at(-2) ?? null,
    calculationFrom,
    lines,
    ...(anchor && { anchor }),
    ...(lastConfirmed && { lastConfirmed }),
    ...(highestVolumeBin !== undefined && { highestVolumeBin }),
  };
}

// Preserve the provider's decimal strings for the engine's exact price math.
// Numeric snapshot inputs can use JS exponent notation, which the engine's
// fixed-point parser does not accept.
function decimal(value: string | number) {
  const raw = String(value);
  return raw.includes("e") && Number.isFinite(value)
    ? Number(value).toLocaleString("en-US", {
        notation: "standard",
        useGrouping: false,
        maximumSignificantDigits: 17,
      })
    : raw;
}

export function computeChartStudies(
  candles: ChartSubmission["candles"],
  visibleFrom: string,
  requests: TechnicalIndicatorRequest[],
  observation?: Observation
) {
  if (requests.length === 0) return { studies: [], evidence: [] };
  const normalized = candles.map(({ at, open, high, low, close, volume }) => ({
    timestamp: new Date(at).toISOString(),
    open: decimal(open),
    high: decimal(high),
    low: decimal(low),
    close: decimal(close),
    volume: decimal(volume),
  }));
  const start = new Date(visibleFrom).toISOString();
  const first = normalized.findIndex(({ timestamp }) => timestamp === start);
  const firstFetched = normalized[0];
  if (!firstFetched || first < 0)
    throw new Error("Missing first visible candle for chart studies");
  const visibleCandles = normalized.slice(first);
  const timestamps = visibleCandles.map(({ timestamp }) => timestamp);
  const visible = new Map(timestamps.map((at, i) => [at, i]));
  const asOfBarClosed = lastBarClosed(
    timestampAt(timestamps, timestamps.length - 1),
    observation
  );
  const studies: Study[] = [];
  const evidence: ReturnType<typeof studyEvidence>[] = [];
  for (const request of requests) {
    // Cumulative VWAP, OBV and A/D start at the first fetched candle.
    // Anchored VWAP and volume-at-price describe only the requested range.
    const rangeOnly =
      request.type === "anchored_vwap" || request.type === "volume_profile";
    const input = rangeOnly ? visibleCandles : normalized;
    // The right-hand bars confirming a fractal must themselves have closed.
    const confirmedInput =
      request.type === "williams_fractal" && !asOfBarClosed
        ? input.slice(0, -1)
        : input;
    const result = calculateTechnicalIndicators(confirmedInput, [request])[0];
    if (!result) throw new Error(`Missing study result for ${request.type}`);
    const { type: _type, ...parameters } = request;
    const study = projectStudy(result, parameters, visible);
    studies.push(study);
    evidence.push(
      studyEvidence(
        study,
        timestamps,
        rangeOnly ? start : firstFetched.timestamp,
        asOfBarClosed
      )
    );
  }
  return { studies, evidence };
}

function requestForStudy(study: Study): TechnicalIndicatorRequest {
  // SAFETY: the study schema validates this exact type and parameter set with
  // indicatorRequest, and both the stored chart and study routes apply it.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return { ...study.parameters, type: study.type } as TechnicalIndicatorRequest;
}

export function historyWarmupCount(studies: Study[], periods: number[]) {
  // Reserve the viewer's full catalog of default periods even when a reader
  // adds an indicator after the history page has arrived.
  return Math.max(
    200,
    ...periods.map((period) => period - 1),
    ...studies.map((study) =>
      getTechnicalIndicatorWarmupCount(requestForStudy(study))
    )
  );
}

export function computeHistoricalStudies(
  candles: PriceChartSnapshot["candles"],
  visibleFrom: string,
  studies: Study[],
  observation?: Observation
) {
  const extendable = studies.filter(
    (study) => study.type !== "anchored_vwap" && study.type !== "volume_profile"
  );
  return computeChartStudies(
    candles,
    visibleFrom,
    extendable.map(requestForStudy),
    observation
  ).studies;
}
