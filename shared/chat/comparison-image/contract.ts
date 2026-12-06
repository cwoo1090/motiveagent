import type { CallObservation } from "eve/events";
import { z } from "zod";

import { comparisonTable, label, measuredValue } from "./data";
import { comparisonPlot } from "./plot";
export { comparisonTable, measuredValue } from "./data";

export const comparisonPresentation = z.object({
  kind: z.enum([
    "bar",
    "table",
    "line",
    "grouped_bar",
    "stacked_bar",
    "stacked_percent",
    "scatter",
  ]),
  title: label.describe("Short subject, period and shared units."),
  column: label
    .optional()
    .describe(
      "Exact value column (Y for scatter). Wide series charts use all measures by default."
    ),
  x: label
    .optional()
    .describe("Exact X/category column. For scatter use a numeric X axis."),
  series: label
    .optional()
    .describe(
      "Grouping column in long-form data. For wide data, each numeric column is a series."
    ),
  focus: label
    .optional()
    .describe("Exact row label or plotted series to emphasize."),
});

const specification = comparisonPresentation.extend({ data: comparisonTable });
export type ComparisonImage = z.infer<typeof specification>;
export function barColumns({ data, x, column }: ComparisonImage) {
  const category = x ? data.columns.indexOf(x) : 0;
  const value = column ? data.columns.indexOf(column) : category === 0 ? 1 : 0;
  return { category, value };
}

export const comparisonImage = specification.refine((spec) => {
  const { rows } = spec.data;
  if (spec.kind !== "bar" && spec.kind !== "table")
    return comparisonPlot(spec) !== null;
  if (spec.kind === "table")
    return !spec.focus || rows.some((row) => String(row[0]) === spec.focus);
  if (spec.series) return false;
  const { category, value: i } = barColumns(spec);
  if (
    category < 0 ||
    i < 0 ||
    category === i ||
    (spec.focus && !rows.some((row) => String(row[category]) === spec.focus))
  )
    return false;
  const values = rows.map((row) => row[i]);
  const present = values.filter((v) => v !== null);
  return (
    rows.every((row) => row[category] !== null) &&
    new Set(rows.map((row) => String(row[category]))).size === rows.length &&
    present.length > 0 &&
    present.every((v) => measuredValue(v) !== null) &&
    (present.every((v) => String(v).endsWith("%")) ||
      present.every((v) => !String(v).endsWith("%")))
  );
}, "Check the focus label, units and numeric column.");

const imageReceipt = z.object({ comparisonImageId: z.uuidv4() });
export function issuedComparisonImage(
  call: Pick<CallObservation, "name" | "output" | "outcome">
) {
  if (
    call.outcome !== "completed" ||
    ![
      "prepare_comparison_image",
      "run_python",
      "send_message",
      "finish-chat-task",
    ].includes(call.name)
  )
    return undefined;
  return imageReceipt.safeParse(call.output).data?.comparisonImageId;
}

// Eve offloads large calculation results, including their top-level receipt.
// The private row can still be resolved by the original authenticated call.
export function offloadedComparisonCall(call: CallObservation) {
  return call.name === "run_python" &&
    call.outcome === "completed" &&
    call.outputRef &&
    z.object({ visual: comparisonPresentation }).safeParse(call.input).success
    ? call.callId
    : undefined;
}
