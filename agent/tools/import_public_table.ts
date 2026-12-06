import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import {
  importPublicTable,
  publicTableInput,
  publicTablePreview,
} from "@agent/lib/public-table/import";
import { marketChartPrincipal } from "@agent/lib/market-quotes/webchat-principal";

const importTable = defineTool({
  availableInSubagents: false,
  label: { start: () => "공개 표 가져오기" },
  description:
    "Load a complete public HTTPS CSV file or HTML table for summarize_table or run_python. Use the original source URL. A page with multiple tables returns a catalog; call again with its one-based table_index. Inspect the sample, dates, units and headers before calculating. Keep the source URL in the answer.",
  inputSchema: publicTableInput,
  execute: importPublicTable,
  toModelOutput(output) {
    return toolOutput.json(
      output.status === "available" ? publicTablePreview(output) : output
    );
  },
});
export default defineDynamic((context) =>
  marketChartPrincipal(context) ? { import_public_table: importTable } : null
);
