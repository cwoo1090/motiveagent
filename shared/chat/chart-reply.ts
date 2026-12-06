import {
  calls,
  runs,
  turn,
  type RunObservation,
  type SessionView,
} from "eve/events";
import { z } from "zod";

const finalChart = z.object({
  status: z.literal("chart_ready"),
  delivery: z.literal("chart_only"),
  id: z.uuidv4(),
  text: z.string().trim().min(1),
});

// Eve's public session view replaces tool outputs over 16,384 JSON characters
// with outputRef. Preserve large evidence for synthesis; only inline a final
// receipt if the original viewer, worker and memory projections can all read it.
export function chartOnlyResult<
  T extends Omit<z.infer<typeof finalChart>, "delivery">,
>(ready: T) {
  const terminal = { ...ready, delivery: "chart_only" as const };
  return JSON.stringify(terminal).length <= 16_384 ? terminal : ready;
}

export function isChartTool(name: string) {
  return name === "create_price_chart" || name === "annotate_price_chart";
}

export function endsChartTurn(
  output: { status: string },
  step?: { readonly toolCallCount: number }
) {
  return step?.toolCallCount === 1 && finalChart.safeParse(output).success;
}

export function deliveredChart(
  view: SessionView,
  turnId: string,
  earlierRun?: RunObservation
) {
  const last =
    earlierRun ??
    (turn(view, turnId)?.outcome === "completed"
      ? runs(view, { turnId }).at(-1)
      : undefined);
  if (last?.outcome !== "completed" || last.finishReason !== "tool-calls")
    return null;
  const batch = calls(view, { turnId, runId: last.runId });
  const [call] = batch;
  if (
    batch.length !== 1 ||
    call?.kind !== "tool" ||
    call.outcome !== "completed" ||
    !isChartTool(call.name)
  )
    return null;
  const receipt = finalChart.safeParse(call.output).data;
  return receipt ? { text: receipt.text, chartId: receipt.id } : null;
}
