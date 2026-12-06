import type * as EveTools from "eve/tools";
import { describe, expect, it, vi } from "vitest";
import {
  listAnalysisSnapshots,
  readAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";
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
vi.mock(import("@agent/lib/python-analysis/snapshots"), () => ({
  listAnalysisSnapshots: vi.fn<typeof listAnalysisSnapshots>(),
  readAnalysisSnapshot: vi.fn<typeof readAnalysisSnapshot>(),
}));

import saved from "@agent/tools/list_analysis_snapshots";

const worker = {
  principalType: "user" as const,
  principalId: "test-user",
  authenticator: "chat-task-worker",
  attributes: { workspaceId: "test-workspace" },
};
const execution = toolContextFor({
  auth: { current: worker, initiator: worker },
  channel: { kind: "channel:chat-task", metadata: {} },
});
const workerContext = dynamicContextFor({
  auth: execution.session.auth,
  channel: execution.channel,
});
const file = { id: "ds_test", filename: "ds_test.json" };
const summary = {
  id: "6ab01104-f643-4ae4-b6ee-57943b963a04",
  taskId: "d8f63769-7ab5-4ab1-be41-997445f32ea8",
  taskTitle: "Published market share",
  revision: 1,
  createdAt: "2026-12-01T00:00:00Z",
  files: [file],
  sources: [
    {
      url: "https://example.org/report",
      passage: "The published sample included 500 observations.",
    },
  ],
};

describe("WebChat calculation follow-ups", () => {
  it("shows prior task summaries and the cursor without asking the user for snapshot IDs", async () => {
    const tool = dynamicTool(
      await evaluateDynamic(saved, workerContext),
      "list_analysis_snapshots"
    );
    vi.mocked(listAnalysisSnapshots).mockResolvedValueOnce({
      items: [summary],
      nextCursor: summary.id,
    });
    const output = await tool.execute({ task_id: summary.taskId }, execution);
    expect(listAnalysisSnapshots).toHaveBeenCalledWith(execution, {
      taskId: summary.taskId,
      limit: 5,
      before: undefined,
    });
    expect(output).toMatchObject({
      status: "listed",
      items: [
        {
          id: summary.id,
          files: [file],
          sourceUrls: [summary.sources[0]?.url],
        },
      ],
      nextCursor: summary.id,
    });
  });
  it("shows exact prior code and evidence while keeping the full input file in the runner", async () => {
    const tool = dynamicTool(
      await evaluateDynamic(saved, workerContext),
      "list_analysis_snapshots"
    );
    const snapshot = {
      ...summary,
      code: "print(500)",
      result: 500,
      files: [{ ...file, content: "[1,2,3]" }],
    };
    vi.mocked(readAnalysisSnapshot)
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce(null);
    expect(await tool.execute({ snapshot_id: summary.id }, execution)).toEqual({
      status: "available",
      id: summary.id,
      code: snapshot.code,
      result: 500,
      sources: summary.sources,
      files: [file],
    });
    expect(await tool.execute({ snapshot_id: summary.id }, execution)).toEqual({
      status: "unavailable",
    });
    expect(readAnalysisSnapshot).toHaveBeenCalledWith(execution, summary.id);
    expect(await evaluateDynamic(saved, dynamicContextFor())).toBeNull();
  });
});
