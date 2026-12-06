import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { webChatMarketPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import {
  listAnalysisSnapshots,
  readAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";

const input = z
  .strictObject({
    task_id: z
      .uuid()
      .optional()
      .describe("Prior task ID from the handoff, when known."),
    before: z
      .uuid()
      .optional()
      .describe("nextCursor from the preceding list page."),
    snapshot_id: z
      .uuid()
      .optional()
      .describe("Open an exact calculation returned by the list."),
  })
  .refine(
    ({ task_id, before, snapshot_id }) => !snapshot_id || (!task_id && !before),
    {
      message: "Use snapshot_id alone to inspect a calculation.",
    }
  );

const list = defineTool({
  availableInSubagents: false,
  description:
    "Find past calculations in this WebChat when the handoff lacks the needed snapshot details. List by prior task_id (or {}), then inspect a matching snapshot_id only if needed. Reuse the ID in summarize_table or run_python.",
  inputSchema: input,
  label: { start: () => "이전 분석 자료 조회" },
  async execute(request, context) {
    if (request.snapshot_id) {
      const snapshot = await readAnalysisSnapshot(context, request.snapshot_id);
      if (!snapshot) return { status: "unavailable" } as const;
      const { id, code, result, sources } = snapshot;
      return {
        status: "available",
        id,
        code,
        result,
        sources,
        files: snapshot.files.map(({ id: fileId, filename, source }) => ({
          id: fileId,
          filename,
          source,
        })),
      } as const;
    }
    const page = await listAnalysisSnapshots(context, {
      taskId: request.task_id,
      before: request.before,
      limit: 5,
    });
    return {
      status: "listed",
      items: page.items.map(
        ({ id, taskId, taskTitle, createdAt, files, sources }) => ({
          id,
          taskId,
          taskTitle,
          createdAt,
          files,
          sourceUrls: [...new Set(sources.map((source) => source.url))],
        })
      ),
      nextCursor: page.nextCursor,
    } as const;
  },
});

export default defineDynamic((context) =>
  context.channel.kind === "channel:chat-task" &&
  webChatMarketPrincipal(context)
    ? { list_analysis_snapshots: list }
    : null
);
