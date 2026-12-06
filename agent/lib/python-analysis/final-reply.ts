import type { JsonValue } from "eve/events";
import type { DynamicContext, ToolContext } from "eve/tools";
import { z } from "zod";
import { isSourceComparison } from "@agent/lib/mode";
import {
  workerFetchScope,
  workerFetchScopeSchema,
} from "@agent/lib/worker-fetch-scope";
import { publicPageUrl } from "@shared/personal-memory/retention";

// A label stays on one line in both a bullet and a Markdown table. Render
// printable mathematical notation literally; links are added from saved sources.
export const calculationLabel = z
  .string()
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}|]+$/u)
  .trim()
  .min(1)
  .max(120)
  .refine((text) => !/:\/\/|\bwww\.|\bmailto:|\S@\S/iu.test(text))
  .transform((text) => text.replace(/[\\`*_[\]~<>#&]/gu, "\\$&"));

export const calculationAnswer = z.strictObject({
  status: z.literal("answer_ready"),
  snapshot_id: z.uuid(),
  comparisonImageId: z.uuidv4().optional(),
  scope: workerFetchScopeSchema,
  answer: z.string().min(1),
  followUp: z.string().min(1).max(240).nullable(),
});
const scalar = z.union([
  z.number(),
  z.iso.date(),
  z
    .string()
    .max(80)
    .regex(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/iu)
    .refine((value) => Number.isFinite(Number(value))),
]);

// Row dimensions such as a region, ticker or cohort can identify a measure.
// Permit short names, including combining marks, without interpreting prose,
// missing-value markers or Markdown as measured results.
const category = z
  .string()
  .max(48)
  .regex(/\p{L}/u)
  .regex(
    /^(?:[\p{L}\p{Nd}][\p{L}\p{M}\p{Nd}'’_&-]*(?: (?:& )?[\p{L}\p{Nd}][\p{L}\p{M}\p{Nd}'’_&-]*){0,3}|[A-Z0-9]{1,8}\.[A-Z])$/u
  )
  .refine(
    (text) =>
      !/^(?:na|nan|null|none|undefined|inf(?:inity)?|missing|not (?:available|applicable|reported|provided)|\d+e[+-]?\d+)$/iu.test(
        text
      )
  )
  .pipe(calculationLabel);

const tableCell = z.union([
  scalar.transform((value) => ({ category: false, text: String(value) })),
  category.transform((text) => ({ category: true, text })),
]);

function flatValuesText(result: JsonValue) {
  if (!(result instanceof Object) || Array.isArray(result)) return null;
  const entries = Object.entries(result);
  if (!entries.length || entries.length > 12) return null;
  const lines = [];
  for (const [key, value] of entries) {
    const label = calculationLabel.safeParse(key);
    const num = scalar.safeParse(value);
    if (!label.success || !num.success) return null;
    lines.push(`- ${label.data} **${String(num.data)}**`);
  }
  return lines.join("\n");
}

// Preserve every cell or let the normal research reply handle the result.
const valuesEnvelope = z.strictObject({
  values: z.record(z.string(), scalar),
  table: z
    .strictObject({
      total_rows: z.int().positive().optional(),
      columns: z.array(calculationLabel).min(1).max(8),
      rows: z.array(z.array(tableCell).min(1).max(8)).min(1).max(20),
    })
    .optional(),
});

export function calculationValuesText(result: JsonValue) {
  const flat = flatValuesText(result);
  if (flat) return flat;
  const envelope = valuesEnvelope.safeParse(result).data;
  if (!envelope) return null;
  const summary = flatValuesText(envelope.values);
  if (!envelope.table) return summary;
  const { columns, rows } = envelope.table;
  const categoryColumns = rows[0]?.map((cell) => cell.category) ?? [];
  const categoryCount = categoryColumns.filter(Boolean).length;
  if (
    !summary ||
    (envelope.table.total_rows !== undefined &&
      envelope.table.total_rows !== rows.length) ||
    new Set(columns).size !== columns.length ||
    categoryCount > 2 ||
    categoryCount === columns.length ||
    rows.some(
      (row) =>
        row.length !== columns.length ||
        row.some((cell, i) => cell.category !== categoryColumns[i])
    )
  )
    return null;
  const table = [
    columns,
    columns.map(() => "---"),
    ...rows.map((row) => row.map((cell) => cell.text)),
  ];
  return [
    summary,
    "",
    ...table.map((cells) => "| " + cells.join(" | ") + " |"),
  ].join("\n");
}

export function renderCalculationAnswer(
  context: DynamicContext,
  execution: ToolContext,
  saved: { id: string; sourceUrls: string[] },
  text: string | null,
  followUp?: string | null
) {
  if (
    !text ||
    context.session.id !== execution.session.id ||
    context.turn?.id !== execution.session.turn.id ||
    isSourceComparison(context) ||
    isSourceComparison(execution) ||
    execution.session.auth.current?.attributes.finishParallelCalculations ===
      "true" ||
    !saved.sourceUrls.length
  )
    return null;
  const scope = workerFetchScope(context);
  const active = workerFetchScope(execution);
  if (
    !scope ||
    scope.taskId !== active?.taskId ||
    scope.revision !== active.revision
  )
    return null;
  const links = [];
  for (const url of saved.sourceUrls) {
    const publicUrl = publicPageUrl(url);
    if (!publicUrl) return null;
    const target = new URL(publicUrl);
    links.push(
      `[${target.hostname}](${target.href.replaceAll("(", "%28").replaceAll(")", "%29")})`
    );
  }
  const answer = calculationAnswer.safeParse({
    status: "answer_ready",
    snapshot_id: saved.id,
    scope,
    answer: text + "\n\n" + links.join(" · "),
    followUp: followUp ?? null,
  }).data;
  // Large outputs are offloaded by Eve. Keep the complete terminal receipt inline.
  return answer && Buffer.byteLength(JSON.stringify(answer)) <= 8_192
    ? answer
    : null;
}
