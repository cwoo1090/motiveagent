import type { saveAnalysisSnapshot } from "@agent/lib/python-analysis/snapshots";
import { datasetId } from "@agent/lib/python-analysis/dataset-id";
import { calls, type CallObservation } from "eve/events";
import { readReferencedOutputs } from "@agent/lib/python-analysis/call-outputs";
import {
  publicTableFile,
  retainedCalculationTable,
} from "@agent/lib/public-table/import";
import { sameEvidenceWorker } from "@agent/lib/python-analysis/sources";
import { workerFetchScope } from "@agent/lib/worker-fetch-scope";
import { availablePublicTable } from "@agent/lib/public-table/table";
import type { DynamicContext, ToolContext } from "eve/tools";
import type { z } from "zod";
import { availableInvestorFlow } from "@shared/market-data/investor-flow";
import { marketDate } from "@shared/market-data/toss";
import { availableMarketCandles } from "./candles";
import { marketChartPrincipal } from "./webchat-principal";

type MarketDataset =
  | z.output<typeof availableMarketCandles>
  | z.output<typeof availableInvestorFlow>;

// Both a market lookup receipt and a direct historical lookup supply the
// same exchange-local date key, column names, order, units and original prices.
export function candleFile(
  id: string,
  data: z.output<typeof availableMarketCandles>
) {
  const market = data.unit === "USD" ? "US" : "KR";
  const rows = [];
  for (const bar of data.candles)
    rows.push({ date: marketDate(market, new Date(bar.at)), ...bar });
  return {
    id,
    filename: id + ".json",
    content: JSON.stringify(rows),
    source: { ...data.source, retrievedAt: data.observedAt },
  };
}

export function analysisDatasetReceipt(
  context: ToolContext,
  data: MarketDataset
) {
  if (!marketChartPrincipal(context)) return {};
  const id = datasetId(context.session.id, context.callId);
  const candles = "candles" in data;
  const first = candles ? data.candles[0] : data.records[0];
  if (!first) return {};
  return {
    dataset: {
      id,
      filename: id + ".json",
      columns: [...(candles ? ["date"] : []), ...Object.keys(first)],
      rowCount: candles ? data.count : data.records.length,
      format: candles
        ? "Chronological JSON objects. date is exchange-local YYYY-MM-DD; at includes time. OHLCV are decimal strings. rsi_14, when requested, is numeric or null for missing history."
        : "Chronological JSON rows, one per Seoul trading date. Group fields contain buyVolume, sellVolume, netBuyVolume in shares as integer strings. Missing groups are null. Observe publication and updatedAt.",
    },
  };
}

// Resolve only completed market and public table reads in this authenticated worker's
// current turn. Neither the model nor the sandbox can supply rows or a URL.
export async function resolveAnalysisDatasets(
  context: DynamicContext,
  ids: string[],
  signal: AbortSignal,
  execution?: ToolContext
) {
  if (
    !context.turn ||
    !marketChartPrincipal(context) ||
    new Set(ids).size !== ids.length
  )
    return undefined;
  const selected = new Map<string, CallObservation>();
  for (const call of calls(context.view, {
    kind: "tool",
    turnId: context.turn.id,
  })) {
    if (
      call.outcome !== "completed" ||
      (call.name !== "get_market_candles" &&
        call.name !== "get_investor_flow" &&
        call.name !== "import_public_table" &&
        call.name !== "run_python" &&
        call.name !== "summarize_table")
    )
      continue;
    const id = datasetId(context.session.id, call.callId);
    if (ids.includes(id)) selected.set(id, call);
  }
  if (selected.size !== ids.length) return undefined;
  const outputs = await readReferencedOutputs(
    context.session.id,
    context.turn.id,
    [...selected.values()].filter((call) => call.output === undefined),
    signal
  );
  const files: Parameters<typeof saveAnalysisSnapshot>[1]["files"] = [];
  for (const id of ids) {
    const call = selected.get(id);
    if (!call) return undefined;
    const output = call.output ?? outputs.get(call.callId);
    if (call.name === "get_market_candles") {
      const data = availableMarketCandles.safeParse(output).data;
      if (!data || data.candles.length !== data.count) return undefined;
      files.push(candleFile(id, data));
    } else if (call.name === "get_investor_flow") {
      const data = availableInvestorFlow.safeParse(output).data;
      if (!data) return undefined;
      files.push({
        id,
        filename: id + ".json",
        content: JSON.stringify(data.records),
        source: data.source,
      });
    } else if (call.name === "import_public_table") {
      const table = availablePublicTable.safeParse(output).data;
      if (!table) return undefined;
      files.push(publicTableFile(id, table));
    } else {
      const retained = retainedCalculationTable.safeParse(output).data;
      const scope = workerFetchScope(context);
      if (
        !scope ||
        !execution ||
        !sameEvidenceWorker(context, execution) ||
        !retained ||
        retained.retry_table.dataset.id !== id ||
        retained.fetchScope.taskId !== scope.taskId ||
        retained.fetchScope.revision !== scope.revision
      )
        return undefined;
      files.push(publicTableFile(id, retained.retry_table));
    }
  }
  return files;
}
