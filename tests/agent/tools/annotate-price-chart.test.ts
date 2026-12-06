import type * as EveTools from "eve/tools";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { chartMarkRequest } from "@agent/lib/market-quotes/chart-marks";
import {
  isCompletePriceChart,
  isCreatedPriceChart,
  recordCreatedPriceChart,
} from "@agent/lib/market-quotes/chart-delivery";
import {
  readWorkspacePriceChart,
  saveWorkspacePriceChart,
} from "@db/services/price-charts";
import {
  buildChartSnapshot,
  candleSource,
} from "@shared/telegram-chart/contract";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock(import("@db/services/price-charts"), () => ({
  readWorkspacePriceChart: vi.fn<typeof readWorkspacePriceChart>(),
  saveWorkspacePriceChart: vi.fn<typeof saveWorkspacePriceChart>(),
}));
vi.mock(import("@agent/lib/market-quotes/chart-delivery"), () => ({
  isCreatedPriceChart: vi.fn<typeof isCreatedPriceChart>(),
  recordCreatedPriceChart: vi.fn<typeof recordCreatedPriceChart>(),
  hasIssuedChart: () => true,
  isCompletePriceChart: vi.fn<typeof isCompletePriceChart>(),
}));

import annotate from "@agent/tools/annotate_price_chart";

const sourceId = "ae94ee1e-71db-46f3-9572-c9ec00b0ca93";
const newId = "ed424c49-23b1-42f5-af30-99eb6ac252ae";
const source = buildChartSnapshot({
  symbol: "005930",
  name: "삼성전자",
  unit: "KRW",
  timeZone: "Asia/Seoul",
  interval: "1d",
  period: { kind: "latest", count: 3 },
  from: null,
  through: null,
  complete: true,
  visibleFrom: "2026-01-02T00:00:00.000Z",
  observedAt: "2026-01-04T02:00:00.000Z",
  movingAverages: [5],
  referencePrice: 100,
  showVolume: true,
  source: candleSource,
  candles: [99, 100, 98, 101].map((close, i) => ({
    at: `2026-01-0${String(i + 1)}T00:00:00.000Z`,
    open: close,
    high: close + 2,
    low: close - 1,
    close,
    volume: 1000,
  })),
  studies: [
    {
      type: "rsi",
      label: "RSI 7",
      parameters: { period: 7 },
      pane: "lower",
      series: [
        {
          key: "rsi",
          label: "RSI 7",
          kind: "line",
          points: [
            [1, 40],
            [2, 50],
          ],
        },
      ],
    },
  ],
  annotations: [
    {
      id: "note-1",
      status: "observation",
      knownAtBar: 1,
      label: "지지",
      marks: [
        { kind: "point", label: "지지", anchor: { bar: 1, field: "low" } },
      ],
    },
  ],
});
const priceMark = {
  kind: "point",
  label: "둘째 저점",
  anchors: [{ at: "2026-01-03", field: "low" }],
};
const studyMark = {
  kind: "path",
  label: "RSI의 흐름",
  study: 0,
  anchors: [
    { at: "2026-01-03", series: "rsi" },
    { at: "2026-01-04", series: "rsi" },
  ],
};
const warmupMark = {
  kind: "point",
  label: "조회 구간 밖",
  anchors: [{ at: "2026-01-01", field: "low" }],
};

async function chartTool() {
  const user = {
    principalType: "user" as const,
    principalId: "member-1",
    authenticator: "authjs",
    attributes: { workspaceId: "workspace-1" },
  };
  const auth = { current: user, initiator: user };
  const channel = {
    kind: "channel:eve" as const,
    metadata: {},
  };
  const tool = dynamicTool(
    await evaluateDynamic(annotate, dynamicContextFor({ auth, channel })),
    "annotate_price_chart"
  );
  const schema = tool.inputSchema;
  if (!(schema instanceof z.ZodType)) throw new Error("Expected input schema");
  return (
    marks: unknown[],
    evaluatedAt?: string,
    reply_language?: "en" | "ko",
    showWhileWorking?: boolean
  ) =>
    tool.execute(
      schema.parse({
        chartId: sourceId,
        marks,
        evaluatedAt,
        reply_language,
        showWhileWorking,
      }),
      toolContextFor({ auth, channel })
    );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(isCreatedPriceChart).mockReturnValue(true);
  vi.mocked(isCompletePriceChart).mockReturnValue(true);
  vi.mocked(readWorkspacePriceChart).mockResolvedValue(source);
  vi.mocked(saveWorkspacePriceChart).mockResolvedValue(newId);
});

it("preserves the original workspace chart and returns only the newly added marks", async () => {
  const submit = await chartTool();
  const original = structuredClone(source);
  const result = await submit([priceMark, studyMark, warmupMark]);
  expect(result).toMatchObject({
    status: "chart_ready",
    id: newId,
    sourceChartId: sourceId,
    evidence: {
      marks: [
        { status: "annotated", points: [{ field: "low", value: 97 }] },
        {
          status: "annotated",
          points: [
            { series: "rsi", value: 40 },
            { series: "rsi", value: 50 },
          ],
          lastAnchorMayChange: true,
        },
        { status: "unavailable" },
      ],
    },
  });
  const saved = vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1];
  if (!saved) throw new Error("Expected annotated snapshot");
  expect(buildChartSnapshot(saved)).toEqual({
    ...original,
    annotations: [
      original.annotations?.[0],
      expect.objectContaining({ id: "note-2", knownAtBar: 1 }),
      expect.objectContaining({ id: "note-3", knownAtBar: 2, study: 0 }),
    ],
  });
  expect(source).toEqual(original);
  expect(recordCreatedPriceChart).toHaveBeenCalledWith(
    newId,
    expect.anything(),
    false
  );
  expect(readWorkspacePriceChart).toHaveBeenCalledWith(
    { workspaceId: "workspace-1", userId: "member-1" },
    sourceId
  );
});

it.each([
  ["window_high", "high", "2026-01-02", 102],
  ["window_low", "low", "2026-01-03", 97],
  ["peak_volume", "close", "2026-01-02", 100],
] as const)(
  "resolves %s from visible bars through the evaluation date",
  async (at, field, day, value) => {
    const submit = await chartTool();
    expect(
      await submit(
        [{ kind: "point", label: "관찰", anchors: [{ at, field }] }],
        "2026-01-03"
      )
    ).toMatchObject({
      evidence: {
        marks: [
          {
            status: "annotated",
            evaluatedAt: "2026-01-03T00:00:00.000Z",
            points: [{ at: day + "T00:00:00.000Z", value }],
          },
        ],
      },
    });
  }
);

it("can position an observation on its original bar and date the finding to its later confirmation", async () => {
  const submit = await chartTool();
  expect(await submit([priceMark], "2026-01-04")).toMatchObject({
    status: "chart_ready",
    evidence: {
      marks: [
        {
          evaluatedAt: "2026-01-04T00:00:00.000Z",
          points: [{ at: "2026-01-03T00:00:00.000Z" }],
        },
      ],
    },
  });
  expect(
    vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1].annotations?.at(-1)
      ?.knownAtBar
  ).toBe(2);
  expect(await submit([studyMark], "2026-01-03")).toMatchObject({
    status: "no_marks_added",
    evidence: { marks: [{ reason: "evidence_not_yet_observable" }] },
  });
});

it("enforces anchor limits locally without multiplying nested bounds in provider tool schemas", () => {
  const json = z.toJSONSchema(chartMarkRequest, { io: "input" });
  expect(json.properties?.anchors).not.toHaveProperty("maxItems");
  expect(
    chartMarkRequest.safeParse({ ...priceMark, anchors: [] }).success
  ).toBe(false);
  expect(
    chartMarkRequest.safeParse({
      ...priceMark,
      anchors: Array(13).fill(priceMark.anchors[0]),
    }).success
  ).toBe(false);
});

it("reports unavailable readings without issuing empty derivatives or recording a delivery id", async () => {
  const submit = await chartTool();
  expect(await submit([warmupMark])).toMatchObject({
    status: "no_marks_added",
    sourceChartId: sourceId,
  });
  expect(saveWorkspacePriceChart).not.toHaveBeenCalled();
  expect(recordCreatedPriceChart).not.toHaveBeenCalled();
});

it("preserves all existing groups and reports a capacity miss after the final free slot", async () => {
  const original = source.annotations?.[0];
  if (!original) throw new Error("Missing test chart group");
  const groups = Array.from({ length: 7 }, (_, i) => ({
    ...original,
    id: `note-${String(i + 1)}`,
  }));
  vi.mocked(readWorkspacePriceChart).mockResolvedValueOnce({
    ...source,
    annotations: groups,
  });
  const submit = await chartTool();
  expect(await submit([priceMark, studyMark])).toMatchObject({
    status: "chart_ready",
    evidence: {
      marks: [
        { status: "annotated", id: "note-8" },
        { status: "unavailable", reason: "chart_annotation_limit" },
      ],
    },
  });
  expect(
    vi.mocked(saveWorkspacePriceChart).mock.calls[0]?.[1].annotations
  ).toEqual([...groups, expect.objectContaining({ id: "note-8" })]);
});

it("keeps guessed chart ids out of the reader and failed writes out of delivery", async () => {
  const submit = await chartTool();
  vi.mocked(isCreatedPriceChart).mockReturnValueOnce(false);
  expect(await submit([priceMark])).toMatchObject({
    status: "chart_unavailable",
  });
  expect(readWorkspacePriceChart).not.toHaveBeenCalled();
  vi.mocked(saveWorkspacePriceChart).mockRejectedValueOnce(
    new Error("store unavailable")
  );
  expect(await submit([priceMark])).toMatchObject({
    status: "chart_save_failed",
  });
  expect(recordCreatedPriceChart).not.toHaveBeenCalled();
});

it("directly delivers only an owned complete source chart whose requested marks all resolve", async () => {
  const submit = await chartTool();
  const ready = await submit([priceMark], undefined, "en");
  expect(ready).toMatchObject({
    status: "chart_ready",
    delivery: "chart_only",
    id: newId,
    sourceChartId: sourceId,
  });
  expect(
    await submit([priceMark, warmupMark], undefined, "en")
  ).not.toHaveProperty("delivery");
  vi.mocked(isCompletePriceChart).mockReturnValue(false);
  expect(await submit([priceMark], undefined, "en")).not.toHaveProperty(
    "delivery"
  );
});

it("publishes only the finished annotated version ahead of interpretation", async () => {
  const submit = await chartTool();
  expect(await submit([priceMark], undefined, undefined, true)).toMatchObject({
    status: "chart_ready",
    delivery: "chart_first",
    id: newId,
    sourceChartId: sourceId,
  });
  expect(
    await submit([priceMark, warmupMark], undefined, undefined, true)
  ).not.toHaveProperty("delivery");
});
