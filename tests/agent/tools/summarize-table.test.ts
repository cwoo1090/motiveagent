import { calculationAnswer } from "@agent/lib/python-analysis/final-reply";
import type * as EveTools from "eve/tools";
import { beforeEach, expect, it, vi } from "vitest";
import { resolveAnalysisDatasets } from "@agent/lib/market-quotes/analysis-data";
import {
  readAnalysisSnapshot,
  saveAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import summary from "@agent/tools/summarize_table";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock(import("@agent/lib/market-quotes/analysis-data"), () => ({
  resolveAnalysisDatasets: vi.fn<typeof resolveAnalysisDatasets>(),
}));
vi.mock(import("@agent/lib/python-analysis/snapshots"), () => ({
  readAnalysisSnapshot: vi.fn<typeof readAnalysisSnapshot>(),
  saveAnalysisSnapshot: vi.fn<typeof saveAnalysisSnapshot>(),
}));
const caller = {
  principalType: "user" as const,
  principalId: "user",
  authenticator: "chat-task-worker",
  attributes: {
    workspaceId: "workspace",
    chatTaskId: "task",
    chatTaskRevision: "1",
  },
};
const context = dynamicContextFor({
  auth: { current: caller, initiator: caller },
  channel: { kind: "channel:chat-task", metadata: {} },
});
const file = {
  id: "ds_1234",
  filename: "ds_1234.json",
  content: '[["date","v"],["2025-01-03","1.23"]]',
  source: {
    url: "https://example.org/table.csv",
    retrievedAt: "2025-01-04T00:00:00Z",
  },
};
const snapshotId = "00000000-0000-4000-8000-000000000001";
const run = { value_column: "v", date_column: "date", operations: ["mean"] };
const toolContext = toolContextFor({
  auth: { current: caller, initiator: caller },
  channel: context.channel,
});
const execution = {
  ...toolContext,
  session: {
    ...toolContext.session,
    turn: { ...toolContext.session.turn, id: "turn-1" },
  },
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(saveAnalysisSnapshot).mockImplementation(async (_ctx, input) => ({
    id: snapshotId,
    result: input.result,
    sourceUrls: input.files.flatMap((f) => (f.source ? [f.source.url] : [])),
  }));
});
it("saves a scoped input file, a reproducible native procedure and its result", async () => {
  const tool = dynamicTool(
    await evaluateDynamic(summary, context),
    "summarize_table"
  );
  vi.mocked(resolveAnalysisDatasets).mockResolvedValue([file]);
  expect(
    await tool.execute({ ...run, dataset_id: file.id }, execution)
  ).toMatchObject({
    status: "ok",
    snapshot_id: snapshotId,
    dataset_sources: [{ id: file.id, source: file.source }],
    result: { backend: "summarize_table", groups: [{ mean: "1.23" }] },
  });
  const saved = vi.mocked(saveAnalysisSnapshot).mock.calls[0];
  expect(saved?.[0]).toBe(execution);
  expect(saved?.[1].files).toEqual([file]);
  expect(saved?.[1].code).toContain(
    JSON.stringify({
      tool: "summarize_table",
      input: { dataset_id: file.id, ...run },
    })
  );
});
it("summarizes the original same-chat snapshot without downloading anything", async () => {
  const tool = dynamicTool(
    await evaluateDynamic(summary, context),
    "summarize_table"
  );
  vi.mocked(readAnalysisSnapshot).mockResolvedValue({
    id: snapshotId,
    taskId: "prior-task",
    taskTitle: "prior calculation",
    revision: 1,
    createdAt: "2025-01-04T00:00:00Z",
    code: "print(1)",
    files: [file],
    sources: [],
    result: 1,
  });
  expect(
    await tool.execute({ ...run, snapshot_id: snapshotId }, execution)
  ).toMatchObject({ status: "ok", result: { groups: [{ mean: "1.23" }] } });
  expect(readAnalysisSnapshot).toHaveBeenCalledWith(execution, snapshotId);
  expect(resolveAnalysisDatasets).not.toHaveBeenCalled();
});
it("withholds the native tool from the root and rejects a foreign snapshot", async () => {
  expect(await evaluateDynamic(summary, dynamicContextFor())).toBeNull();
  const tool = dynamicTool(
    await evaluateDynamic(summary, context),
    "summarize_table"
  );
  vi.mocked(readAnalysisSnapshot).mockResolvedValue(null);
  expect(
    await tool.execute({ ...run, snapshot_id: snapshotId }, execution)
  ).toMatchObject({ status: "error" });
  expect(saveAnalysisSnapshot).not.toHaveBeenCalled();
});

it("delivers the requested stats in Korean with the original unit, observed window, tied dates and excluded rows", async () => {
  const tool = dynamicTool(
    await evaluateDynamic(summary, context),
    "summarize_table"
  );
  vi.mocked(resolveAnalysisDatasets).mockResolvedValue([
    {
      ...file,
      content:
        '[["date","v"],["2025-01-03","1.23"],["2025-01-04","1.23"],["2025-01-05","NA"]]',
    },
  ]);
  const input = {
    ...run,
    operations: ["mean", "max", "count"],
    from: "2025-01-01",
    through: "2025-01-31",
    dataset_id: file.id,
    reply_language: "ko",
    reply_unit: "%",
  };
  const out = await tool.execute(input, execution);
  const end = tool.endsTurn;
  if (!(end instanceof Function))
    throw new Error("Expected conditional termination");
  expect(await end(out)).toBe(true);
  const ready = calculationAnswer.parse(out);
  expect(ready.snapshot_id).toBe(snapshotId);
  expect(ready.answer).toContain("요청 기간 2025-01-01 – 2025-01-31");
  expect(ready.answer).toContain(
    "평균 **1.23%** · 최고 **1.23%** (2025-01-03, 2025-01-04) · 유효 2 · 결측 제외 1 · 유효 관측일 2025-01-03 – 2025-01-04"
  );
  expect(ready.answer).toContain(
    "[example.org](https://example.org/table.csv)"
  );
  expect(vi.mocked(saveAnalysisSnapshot).mock.calls[0]?.[1].code).not.toContain(
    "reply_language"
  );
  vi.mocked(resolveAnalysisDatasets).mockResolvedValue([
    { ...file, content: '[["date","v"],["2025-01-03","NA"]]' },
  ]);
  const missing = await tool.execute(input, execution);
  expect(await end(missing)).toBe(false);
  expect(missing).toMatchObject({ status: "ok" });
});
it("includes years, units and observed coverage for English annual summaries", async () => {
  const tool = dynamicTool(
    await evaluateDynamic(summary, context),
    "summarize_table"
  );
  vi.mocked(resolveAnalysisDatasets).mockResolvedValue([
    {
      ...file,
      content: '[["date","v"],["2024-12-31","5%"],["2025-01-03","10%"]]',
    },
  ]);
  const input = {
    ...run,
    group_by: "year",
    dataset_id: file.id,
    reply_language: "en",
  };
  const out = await tool.execute(input, execution);
  const ready = calculationAnswer.parse(out);
  expect(ready.answer).toContain(
    "**2024** · Mean **5%** · Valid 1 · Missing excluded 0"
  );
  expect(ready.answer).toContain(
    "**2025** · Mean **10%** · Valid 1 · Missing excluded 0"
  );
  expect(
    await tool.execute({ ...input, reply_unit: "bp" }, execution)
  ).toMatchObject({ status: "ok" });
});
