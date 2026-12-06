import type * as EveTools from "eve/tools";
import { z } from "zod";
import { beforeEach, expect, it, vi } from "vitest";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";
import { viewOf } from "@tests/helpers/session-view";
import { downloadPublicTable } from "@agent/lib/public-table/download";
import { runPythonAnalysis } from "@agent/lib/python-analysis/execution";
import {
  saveAnalysisSnapshot,
  readAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";
import summarize from "@agent/tools/summarize_table";
import python from "@agent/tools/run_python";

vi.mock("eve/tools", async (original) =>
  withEvaluableDynamic(await original<typeof EveTools>())
);
vi.mock(import("@agent/lib/public-table/download"), () => ({
  downloadPublicTable: vi.fn<typeof downloadPublicTable>(),
}));
vi.mock(import("@agent/lib/python-analysis/execution"), () => ({
  runPythonAnalysis: vi.fn<typeof runPythonAnalysis>(),
}));
vi.mock(import("@agent/lib/python-analysis/snapshots"), () => ({
  saveAnalysisSnapshot: vi.fn<typeof saveAnalysisSnapshot>(),
  readAnalysisSnapshot: vi.fn<typeof readAnalysisSnapshot>(),
}));
const caller = {
  principalType: "user" as const,
  principalId: "owner",
  authenticator: "chat-task-worker",
  attributes: {
    workspaceId: "test-workspace",
    chatTaskId: "active-task",
    chatTaskRevision: "1",
  },
};
const identity = {
  auth: { current: caller, initiator: caller },
  channel: { kind: "channel:chat-task" as const, metadata: {} },
};
const execution = toolContextFor({ ...identity, callId: "fresh" });
const context = {
  ...dynamicContextFor(identity),
  turn: {
    id: execution.session.turn.id,
    input: [],
    status: "running" as const,
  },
};
const snapshot = "00000000-0000-4000-8000-000000000001";
const input = { url: "https://example.com/data.csv" };
const csv = {
  url: "https://example.com/actual/download.csv",
  contentType: "text/csv",
  body: "date,price,label\n2025-01-01,005.00,alpha\n2025-01-02,010.00,beta\n2025-01-03,.,gamma\n2025-01-04,007.50,delta\n2025-01-05,007.50,epsilon",
};
const tableRows = z.array(z.array(z.string()));
const stats = {
  value_column: "price",
  date_column: "date",
  operations: ["mean", "count"],
};
const code =
  "rows=load_rows()\ni=rows[0].index('price')\nemit({'observations':sum(r[i]!='.' for r in rows[1:])})";
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(downloadPublicTable).mockResolvedValue(csv);
  vi.mocked(runPythonAnalysis).mockResolvedValue({
    status: "ok",
    result: { observations: 4 },
  });
  vi.mocked(saveAnalysisSnapshot).mockImplementation(async (_ctx, calc) => ({
    id: snapshot,
    result: calc.result,
    sourceUrls: calc.files.flatMap((f) => (f.source ? [f.source.url] : [])),
  }));
});
async function tools(ctx = context) {
  return {
    stats: dynamicTool(
      await evaluateDynamic(summarize, ctx),
      "summarize_table"
    ),
    python: dynamicTool(await evaluateDynamic(python, ctx), "run_python"),
  };
}
it("summarizes a fresh redirected CSV once and delivers a sourced answer in the same call", async () => {
  const t = (await tools()).stats;
  const out = await t.execute(
    { ...stats, public_table: input, reply_language: "en" },
    execution
  );
  expect(out).toMatchObject({ status: "answer_ready", snapshot_id: snapshot });
  expect(out).toHaveProperty("answer", expect.stringContaining("7.5"));
  expect(out).toHaveProperty("answer", expect.stringContaining(csv.url));
  expect(downloadPublicTable).toHaveBeenCalledExactlyOnceWith(
    input.url,
    execution.abortSignal
  );
  const f = vi.mocked(saveAnalysisSnapshot).mock.calls[0]?.[1].files[0];
  expect(f?.source).toMatchObject({
    url: csv.url,
    requestedUrl: input.url,
    tableIndex: 1,
  });
  expect(f?.source?.retrievedAt).toBeTruthy();
  expect(tableRows.parse(JSON.parse(f?.content ?? "null"))[1]).toEqual([
    "2025-01-01",
    "005.00",
    "alpha",
  ]);
  expect(runPythonAnalysis).not.toHaveBeenCalled();
});
it("runs custom Python directly over the full original public table including headers and issues an answer", async () => {
  const t = (await tools()).python;
  const out = await t.execute(
    { public_table: input, code, deliver_values: true },
    execution
  );
  expect(out).toMatchObject({ status: "answer_ready" });
  expect(out).toHaveProperty("answer", expect.stringContaining(csv.url));
  const f = vi.mocked(runPythonAnalysis).mock.calls[0]?.[0].files[0];
  expect(JSON.parse(f?.content ?? "null")).toHaveLength(6);
  expect(tableRows.parse(JSON.parse(f?.content ?? "null"))[0]).toEqual([
    "date",
    "price",
    "label",
  ]);
  expect(downloadPublicTable).toHaveBeenCalledOnce();
});
it("returns a table catalog without running a calculation on ambiguous HTML", async () => {
  vi.mocked(downloadPublicTable).mockResolvedValue({
    url: input.url,
    contentType: "text/html",
    body: "<table><tr><th>first</th></tr></table><table><caption>Reports</caption><tr><th>price</th></tr><tr><td>12</td></tr></table>",
  });
  const t = await tools();
  const options = await t.python.execute(
    { public_table: input, code },
    execution
  );
  expect(options).toMatchObject({
    status: "choose_table",
    tableCount: 2,
    tables: [{ firstRow: ["first"] }, { tableIndex: 2, caption: "Reports" }],
  });
  expect(runPythonAnalysis).not.toHaveBeenCalled();
  expect(saveAnalysisSnapshot).not.toHaveBeenCalled();
  expect(
    await t.stats.execute(
      {
        public_table: { ...input, table_index: 2 },
        value_column: "price",
        operations: ["sum"],
      },
      execution
    )
  ).toMatchObject({ status: "ok", result: { groups: [{ sum: "12" }] } });
  expect(
    vi.mocked(saveAnalysisSnapshot).mock.calls[0]?.[1].files[0]?.source
  ).toMatchObject({ tableIndex: 2, title: "Reports" });
});
it("keeps a failed calculation's complete rows for the next call and projects a bounded preview", async () => {
  const t = await tools();
  const failed = await t.stats.execute(
    { ...stats, value_column: "amount", public_table: input },
    execution
  );
  expect(failed).toMatchObject({ status: "error" });
  const projected = z
    .object({
      value: z.object({
        table: z.object({
          dataset: z.object({ id: z.string() }),
          sample: z.array(z.array(z.string())),
          sampleLimited: z.literal(true),
        }),
      }),
    })
    .parse(await t.stats.toModelOutput?.(failed));
  expect(projected.value.table.sample).toHaveLength(4);
  expect(await t.stats.toModelOutput?.(failed)).not.toHaveProperty(
    "value.retry_table"
  );
  const scope = { turnId: context.turn.id, runId: "run" };
  const view = viewOf([
    [
      {
        type: "model.requested",
        data: { runId: scope.runId, owner: { turnId: scope.turnId } },
      },
      {
        type: "call.requested",
        scope,
        data: {
          callId: execution.callId,
          owner: { runId: scope.runId },
          capability: { kind: "tool", name: "summarize_table" },
          input: { public_table: input },
        },
      },
      {
        type: "call.settled",
        scope,
        data: {
          callId: execution.callId,
          outcome: "completed",
          output: z.json().parse(failed),
        },
      },
    ],
  ]);
  const retry = await tools({ ...context, view });
  const id = projected.value.table.dataset.id;
  expect(
    await retry.python.execute({ dataset_ids: [id], code }, toolContextFor())
  ).toMatchObject({ status: "error" });
  expect(runPythonAnalysis).not.toHaveBeenCalled();
  expect(
    await retry.python.execute({ dataset_ids: [id], code }, execution)
  ).toMatchObject({ status: "ok", result: { observations: 4 } });
  expect(
    vi.mocked(runPythonAnalysis).mock.calls[0]?.[0].files[0]?.content
  ).toContain("epsilon");
  expect(downloadPublicTable).toHaveBeenCalledOnce();
});
it("does not fetch on incompatible sources, historical snapshot requests or inactive worker identity", async () => {
  const t = await tools();
  await t.python.execute(
    { code, public_table: input, dataset_ids: ["ds_other"] },
    execution
  );
  await t.stats.execute(
    { ...stats, public_table: input, snapshot_id: snapshot },
    execution
  );
  await t.python.execute({ code, public_table: input }, toolContextFor());
  expect(downloadPublicTable).not.toHaveBeenCalled();
  expect(readAnalysisSnapshot).not.toHaveBeenCalled();
  expect(runPythonAnalysis).not.toHaveBeenCalled();
});
