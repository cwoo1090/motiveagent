import { isDeepStrictEqual } from "node:util";
import { tableSummaryText } from "@agent/lib/public-table/summary-reply";
import {
  calculationAnswer,
  renderCalculationAnswer,
} from "@agent/lib/python-analysis/final-reply";
import {
  importPublicTable,
  publicTableInput,
  publicTableFile,
  publicTableRetryPreview,
  retainedCalculationTable,
  retryWithImportedTable,
} from "@agent/lib/public-table/import";
import { sameEvidenceWorker } from "@agent/lib/python-analysis/sources";
import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import { z } from "zod";
import { resolveAnalysisDatasets } from "@agent/lib/market-quotes/analysis-data";
import { webChatMarketPrincipal } from "@agent/lib/market-quotes/webchat-principal";
import { summarySpec, summarizeTable } from "@agent/lib/public-table/summary";
import {
  readAnalysisSnapshot,
  saveAnalysisSnapshot,
} from "@agent/lib/python-analysis/snapshots";

export default defineDynamic((context) => {
  if (
    context.channel.kind !== "channel:chat-task" ||
    !webChatMarketPrincipal(context)
  )
    return null;
  return {
    summarize_table: defineTool({
      availableInSubagents: false,
      endsTurn: (output) => calculationAnswer.safeParse(output).success,
      label: { start: () => "표 통계 계산" },
      description:
        "Compute exact decimal count, sum, min, max and a rounded mean on a single numeric column using Motive's server, without a Python VM. For a final factual stats request set reply_language to answer immediately. Use this for ordinary summaries over an imported table (first row is the header) or named dataset fields. Dates use an ISO YYYY-MM-DD column; filter inclusive dates, group by calendar year, or include dates of tied extremes (first 20 matching rows in source order). Missing values are null, empty, '.', NA, N/A or NaN. Report the computed first_valid_date / last_valid_date when describing observed coverage. Plain decimal or consistently percent-suffixed values retain their source scale. Use Python for joins, complex headers, locale-specific formats, subtotals, or other calculations.",
      inputSchema: summarySpec
        .extend({
          reply_language: z
            .enum(["ko", "en"])
            .optional()
            .describe(
              "For a final stats-only answer, set the user's language and call alone. The server delivers all requested statistics, dates, valid/missing counts and sources. Omit for further analysis, charts or explanations."
            ),
          reply_unit: z
            .string()
            .optional()
            .describe(
              "Original source unit, e.g. %, only when confirmed. Never convert the scale."
            ),
          follow_up: z
            .string()
            .optional()
            .describe("Optional next question for direct delivery."),
          public_table: publicTableInput
            .optional()
            .describe(
              "Summarize a known public CSV/HTML URL directly using its published column names. An HTML table_index is one-based."
            ),
          dataset_id: z.string().min(1).max(128).optional(),
          snapshot_id: z.uuid().optional(),
        })
        .refine(
          (x) => Boolean(x.public_table ?? x.dataset_id ?? x.snapshot_id),
          "Supply public_table, a dataset from this turn or a prior snapshot."
        ),
      async execute(
        {
          dataset_id,
          public_table,
          snapshot_id,
          reply_language,
          reply_unit,
          follow_up,
          ...spec
        },
        execution
      ) {
        if (
          public_table &&
          (snapshot_id ||
            dataset_id ||
            !webChatMarketPrincipal(execution) ||
            !sameEvidenceWorker(context, execution))
        )
          return {
            status: "error" as const,
            message:
              "Use public_table alone for a fresh table in the active research worker.",
          };
        const table = public_table
          ? await importPublicTable(public_table, execution)
          : null;
        if (table && table.status !== "available") return table;
        const previous = snapshot_id
          ? await readAnalysisSnapshot(execution, snapshot_id)
          : null;
        if (snapshot_id && !previous)
          return {
            status: "error" as const,
            message: "The requested snapshot is unavailable in this chat.",
          };
        const selected = previous?.files ?? [];
        let file;
        if (table) file = publicTableFile(table.dataset.id, table);
        else if (previous) {
          if (dataset_id)
            file = selected.find((item) => item.id === dataset_id);
          else if (selected.length === 1) [file] = selected;
        } else if (dataset_id) {
          const files = await resolveAnalysisDatasets(
            context,
            [dataset_id],
            execution.abortSignal,
            execution
          );
          file = files?.[0];
        }
        if (!file)
          return {
            status: "error" as const,
            message:
              "Select a dataset ID issued in this turn or one specific file from the requested snapshot.",
          };
        const calculation = summarizeTable(file.content, spec);
        if (calculation.status !== "ok")
          return table
            ? retryWithImportedTable(calculation.message, table, execution)
            : calculation;
        const sources = previous?.sources ?? [];
        const code = [
          "# Motive server tool invocation (JSON)",
          JSON.stringify({
            tool: "summarize_table",
            input: { dataset_id: file.id, ...spec },
          }),
        ].join("\n");
        const snapshot = await saveAnalysisSnapshot(execution, {
          code,
          files: [file],
          sources,
          result: calculation.result,
        });
        const answer =
          reply_language &&
          isDeepStrictEqual(snapshot.result, calculation.result) &&
          renderCalculationAnswer(
            context,
            execution,
            snapshot,
            tableSummaryText(calculation.result, reply_language, reply_unit),
            follow_up
          );
        if (answer) return answer;
        return {
          status: "ok" as const,
          result: snapshot.result,
          snapshot_id: snapshot.id,
          dataset_ids: [file.id],
          dataset_sources: (public_table
            ? snapshot.publicTableSources
            : undefined) ?? [{ id: file.id, source: file.source }],
          sources,
        };
      },
      toModelOutput(output) {
        const retry = retainedCalculationTable.safeParse(output);
        return toolOutput.json(
          retry.success ? publicTableRetryPreview(retry.data) : output
        );
      },
    }),
  };
});
