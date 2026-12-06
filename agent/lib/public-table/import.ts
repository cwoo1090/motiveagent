import type { ToolContext } from "eve/tools";
import { z } from "zod";
import { datasetId } from "@agent/lib/python-analysis/dataset-id";
import { publicPageUrl } from "@shared/personal-memory/retention";
import {
  workerFetchScope,
  workerFetchScopeSchema,
} from "@agent/lib/worker-fetch-scope";
import { downloadPublicTable } from "./download";
import { availablePublicTable, parsePublicTable } from "./table";

export const publicTableInput = z.strictObject({
  url: z.url().max(8192),
  table_index: z.int().positive().optional(),
});

export async function importPublicTable(
  request: z.infer<typeof publicTableInput>,
  context: ToolContext
) {
  try {
    const download = await downloadPublicTable(
      request.url,
      context.abortSignal
    );
    const parsed = parsePublicTable(download, request.table_index);
    const requestedUrl = publicPageUrl(request.url);
    const source = {
      ...parsed.source,
      ...(requestedUrl &&
        parsed.source.url !== requestedUrl && { requestedUrl }),
    };
    if (parsed.status !== "available") return { ...parsed, source };
    const id = datasetId(context.session.id, context.callId);
    return {
      ...parsed,
      source,
      dataset: {
        id,
        filename: id + ".json",
        rowCount: parsed.rows.length,
        complete: true as const,
        format:
          "All rows in the downloaded CSV or selected HTML table, including its headers. JSON array of string arrays. CSV cells retain their text. HTML spans have text at the top left and blanks in covered cells; check whether the publisher paginates.",
      },
    };
  } catch (error) {
    context.abortSignal.throwIfAborted();
    return {
      status: "unavailable" as const,
      message:
        error instanceof Error
          ? error.message.slice(0, 200)
          : "Unable to import the source table.",
    };
  }
}

const importedPublicTable = availablePublicTable.extend({
  dataset: z.object({
    id: z.string(),
    filename: z.string(),
    rowCount: z.int().positive(),
    complete: z.literal(true),
    format: z.string(),
  }),
});
type ImportedTable = z.infer<typeof importedPublicTable>;

export function publicTableFile(
  id: string,
  table: z.infer<typeof availablePublicTable>
) {
  return {
    id,
    filename: id + ".json",
    content: JSON.stringify(table.rows),
    source: {
      ...table.source,
      tableIndex: table.tableIndex,
      ...(table.title && { title: table.title }),
    },
  };
}

export function publicTablePreview(output: ImportedTable) {
  const { rows, ...receipt } = output;
  return {
    ...receipt,
    sample: rows
      .slice(0, 4)
      .map((row) => row.slice(0, 12).map((value) => value.slice(0, 160))),
    sampleLimited:
      rows.length > 4 ||
      rows
        .slice(0, 4)
        .some(
          (row) => row.length > 12 || row.some((value) => value.length > 160)
        ),
  };
}

// Commit the original rows only when the calculation needs a correction. A
// later call in this worker revision can resolve the receipt without fetching
// changing public data a second time. The model sees only the bounded preview.
export function retryWithImportedTable(
  message: string,
  table: ImportedTable,
  context: ToolContext
) {
  return {
    status: "error" as const,
    message,
    retry_table: table,
    fetchScope: workerFetchScope(context),
  };
}

export function publicTableRetryPreview(
  output: z.infer<typeof retainedCalculationTable>
) {
  return {
    status: output.status,
    message: output.message,
    table: publicTablePreview(output.retry_table),
    retry: "Use table.dataset.id with corrected inputs to reuse the same rows.",
  };
}

export const retainedCalculationTable = z.object({
  status: z.literal("error"),
  message: z.string(),
  fetchScope: workerFetchScopeSchema,
  retry_table: importedPublicTable,
});
