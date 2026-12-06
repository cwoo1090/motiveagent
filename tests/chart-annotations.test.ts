import { expect, it } from "vitest";
import type {
  AnnotationMark,
  ChartAnnotationGroup,
  StudyAnnotationGroup,
} from "../shared/telegram-chart/annotations";
import { studyAnnotationReading } from "../shared/telegram-chart/annotations";
import {
  buildChartSnapshot,
  candleSource,
  chartSnapshot,
  type ChartStudy,
  type ChartSubmission,
} from "../shared/telegram-chart/contract";

const candles = [100, 40, 50, 45, 55].map((close, index) => ({
  at: `2026-01-0${String(index + 1)}T00:00:00.000Z`,
  open: close,
  high: close + 2,
  low: close - 2,
  close,
  volume: 100,
}));
const submission: ChartSubmission = {
  symbol: "005930",
  name: "삼성전자",
  unit: "KRW",
  timeZone: "Asia/Seoul",
  interval: "1d",
  period: { kind: "latest", count: 4 },
  from: null,
  through: null,
  complete: true,
  visibleFrom: "2026-01-02T00:00:00.000Z",
  movingAverages: [],
  referencePrice: 44,
  source: candleSource,
  candles,
};
const group: ChartAnnotationGroup = {
  id: "two-lows",
  label: "두 저점",
  status: "candidate",
  knownAtBar: 2,
  marks: [
    { kind: "point", label: "첫 저점", anchor: { bar: 0, field: "low" } },
    {
      kind: "path",
      label: "가격 흐름",
      anchors: [
        { bar: 0, field: "low" },
        { bar: 1, field: "high" },
        { bar: 2, field: "low" },
      ],
    },
    {
      kind: "level",
      label: "관심 가격",
      fromBar: 0,
      toBar: 3,
      price: { field: "referencePrice" },
    },
    {
      kind: "band",
      label: "관찰 구간",
      fromBar: 1,
      toBar: 3,
      lower: { bar: 0, field: "close" },
      upper: { bar: 1, field: "open" },
    },
  ],
};

it("retains evidence-backed marks across snapshot serialization without changing earlier charts", () => {
  expect(buildChartSnapshot(submission)).not.toHaveProperty("annotations");
  const chart = buildChartSnapshot({ ...submission, annotations: [group] });
  expect(
    chartSnapshot.parse(JSON.parse(JSON.stringify(chart))).annotations
  ).toEqual([group]);
});

const macd: ChartStudy = {
  type: "macd",
  label: "MACD 2·3·2",
  parameters: { fastPeriod: 2, slowPeriod: 3, signalPeriod: 2 },
  pane: "lower",
  series: [
    {
      key: "macd",
      label: "MACD",
      kind: "line",
      points: [
        [1, -1],
        [2, 0],
        [3, 2],
      ],
    },
    {
      key: "signal",
      label: "시그널",
      kind: "line",
      points: [
        [2, -0.5],
        [3, 0.8],
      ],
    },
  ],
};
const studyGroup: StudyAnnotationGroup = {
  id: "macd-change",
  label: "MACD 흐름",
  study: 0,
  status: "observation",
  knownAtBar: 3,
  marks: [
    { kind: "point", label: "영선", anchor: { bar: 2, series: "macd" } },
    {
      kind: "path",
      label: "MACD 선",
      anchors: [
        { bar: 1, series: "macd" },
        { bar: 3, series: "macd" },
      ],
    },
    {
      kind: "level",
      label: "시그널 값",
      fromBar: 2,
      toBar: 3,
      price: { bar: 2, series: "signal" },
    },
    {
      kind: "band",
      label: "두 구성선 사이",
      fromBar: 2,
      toBar: 3,
      lower: { bar: 2, series: "signal" },
      upper: { bar: 2, series: "macd" },
    },
  ],
};

it("keeps all four mark forms bound to plotted study components including zero and negative readings", () => {
  const chart = buildChartSnapshot({
    ...submission,
    studies: [macd],
    annotations: [group, studyGroup],
  });
  expect(
    chartSnapshot.parse(JSON.parse(JSON.stringify(chart))).annotations
  ).toEqual([group, studyGroup]);
  expect(studyAnnotationReading(macd, { bar: 2, series: "macd" })).toEqual({
    value: 0,
    knownAtBar: 2,
  });
  expect(
    studyAnnotationReading(macd, { bar: 1, series: "signal" })
  ).toBeUndefined();
});

it("binds each mark to a particular study's settings, sparse points and observation date", () => {
  const differentMacd: ChartStudy = {
    ...macd,
    label: "MACD 2·4·2",
    parameters: { ...macd.parameters, slowPeriod: 4 },
    series: [
      {
        key: "macd",
        label: "MACD",
        kind: "line",
        points: [[3, 2]],
      },
    ],
  };
  const base = buildChartSnapshot({
    ...submission,
    studies: [macd, differentMacd],
  });
  for (const change of [
    { study: 1 },
    { study: 2 },
    { study: -1 },
    { knownAtBar: 1 },
    {
      marks: [
        { kind: "point", label: "누락", anchor: { bar: 1, series: "signal" } },
      ],
    },
    {
      marks: [
        {
          kind: "point",
          label: "이름",
          anchor: { bar: 0, series: "MACD 2·3·2" },
        },
      ],
    },
    {
      marks: [
        {
          kind: "point",
          label: "숫자",
          anchor: { bar: 1, series: "macd", value: 17 },
        },
      ],
    },
    {
      marks: [
        {
          kind: "path",
          label: "섞인 축",
          anchors: [
            { bar: 0, field: "close" },
            { bar: 2, series: "macd" },
          ],
        },
      ],
    },
    {
      marks: [
        {
          kind: "level",
          label: "다른 축",
          fromBar: 1,
          toBar: 2,
          price: { field: "referencePrice" },
        },
      ],
    },
    {
      marks: [
        {
          kind: "band",
          label: "역전",
          fromBar: 3,
          toBar: 3,
          lower: { bar: 3, series: "macd" },
          upper: { bar: 3, series: "signal" },
        },
      ],
    },
  ]) {
    expect(
      chartSnapshot.safeParse({
        ...base,
        annotations: [{ ...studyGroup, ...change }],
      }).success
    ).toBe(false);
  }
});

it("dates an Ichimoku lagging-span mark to the later candle whose close produced it", () => {
  const ichimoku: ChartStudy = {
    type: "ichimoku",
    label: "일목균형표",
    parameters: {
      conversionPeriod: 2,
      basePeriod: 2,
      spanBPeriod: 2,
      displacement: 1,
    },
    pane: "price",
    series: [
      { key: "lagging", label: "후행스팬", kind: "line", points: [[1, 45]] },
    ],
  };
  const base = buildChartSnapshot({ ...submission, studies: [ichimoku] });
  const point = {
    kind: "point",
    label: "후행스팬",
    anchor: { bar: 1, series: "lagging" },
  };
  const annotation = { ...studyGroup, marks: [point], knownAtBar: 2 };
  expect(studyAnnotationReading(ichimoku, point.anchor)).toEqual({
    value: 45,
    knownAtBar: 2,
  });
  expect(
    chartSnapshot.safeParse({ ...base, annotations: [annotation] }).success
  ).toBe(true);
  expect(
    chartSnapshot.safeParse({
      ...base,
      annotations: [{ ...annotation, knownAtBar: 1 }],
    }).success
  ).toBe(false);
});

it.each<AnnotationMark>([
  { kind: "point", label: "나중 저점", anchor: { bar: 3, field: "low" } },
  {
    kind: "path",
    label: "역순",
    anchors: [
      { bar: 2, field: "low" },
      { bar: 0, field: "high" },
    ],
  },
  {
    kind: "path",
    label: "중복 봉",
    anchors: [
      { bar: 1, field: "low" },
      { bar: 1, field: "high" },
    ],
  },
  {
    kind: "level",
    label: "나중 종가",
    fromBar: 0,
    toBar: 2,
    price: { bar: 3, field: "close" },
  },
  {
    kind: "level",
    label: "범위 초과",
    fromBar: 0,
    toBar: 4,
    price: { bar: 1, field: "high" },
  },
  {
    kind: "band",
    label: "범위 역순",
    fromBar: 2,
    toBar: 1,
    lower: { bar: 0, field: "low" },
    upper: { bar: 1, field: "high" },
  },
  {
    kind: "band",
    label: "가격 역순",
    fromBar: 0,
    toBar: 1,
    lower: { bar: 1, field: "open" },
    upper: { bar: 0, field: "high" },
  },
])("rejects invalid coordinates for $label", (item) => {
  expect(
    chartSnapshot.safeParse({
      ...buildChartSnapshot(submission),
      annotations: [{ ...group, marks: [item] }],
    }).success
  ).toBe(false);
});

it("binds group identity, recognition and user-level links to the issued snapshot", () => {
  const chart = buildChartSnapshot(submission);
  expect(
    chartSnapshot.safeParse({ ...chart, annotations: [group, group] }).success
  ).toBe(false);
  expect(
    chartSnapshot.safeParse({
      ...chart,
      annotations: [{ ...group, knownAtBar: 4 }],
    }).success
  ).toBe(false);
  expect(
    chartSnapshot.safeParse({
      ...chart,
      referencePrice: undefined,
      annotations: [group],
    }).success
  ).toBe(false);
});

it("accepts only short plain labels and recorded price fields", () => {
  const chart = buildChartSnapshot(submission);
  for (const item of [
    { kind: "point", label: "<b>저점</b>", anchor: { bar: 0, field: "low" } },
    { kind: "point", label: "누락", anchor: { bar: 0, value: 42 } },
    {
      kind: "point",
      label: "변조",
      anchor: { bar: 0, field: "close", value: 1 },
    },
    {
      kind: "point",
      label: " ".repeat(10),
      anchor: { bar: 0, field: "close" },
    },
  ]) {
    expect(
      chartSnapshot.safeParse({
        ...chart,
        annotations: [{ ...group, marks: [item] }],
      }).success
    ).toBe(false);
  }
});
