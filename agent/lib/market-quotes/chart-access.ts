import type { ToolContext } from "eve/tools";
import { scopeFromPrincipal } from "@agent/lib/principal-scope";
import {
  readWorkspacePriceChart,
  saveWorkspacePriceChart,
} from "@db/services/price-charts";
import { optionalChartIdSchema } from "@shared/chat/message-delivery";
import type { ChartSubmission } from "@shared/telegram-chart/contract";
import { isCreatedPriceChart, recordCreatedPriceChart } from "./chart-delivery";
import { marketChartPrincipal } from "./webchat-principal";

export async function readIssuedChart(chartId: string, context: ToolContext) {
  const principal = marketChartPrincipal(context);
  if (!principal || !isCreatedPriceChart(chartId, context)) return null;
  return readWorkspacePriceChart(scopeFromPrincipal(principal), chartId);
}

// Bind every chart write to the authenticated workspace before reading market evidence.
export function chartWriter(context: ToolContext) {
  const principal = marketChartPrincipal(context);
  if (!principal)
    throw new Error("An authenticated chart session is required.");
  const scope = scopeFromPrincipal(principal);
  return async function saveIssuedChart(
    snapshot: ChartSubmission,
    complete: boolean
  ) {
    const id = optionalChartIdSchema
      .unwrap()
      .parse(await saveWorkspacePriceChart(scope, snapshot));
    recordCreatedPriceChart(id, context, complete);
    return id;
  };
}
