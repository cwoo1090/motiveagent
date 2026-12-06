import { z } from "zod";
export const label = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .regex(/^[^\p{Cc}]+$/u);
const cell = z.union([z.number(), label, z.null()]);
export const comparisonTable = z
  .object({
    title: label.optional(),
    columns: z.array(label).min(2).max(6),
    rows: z.array(z.array(cell).min(2).max(6)).min(2).max(20),
    total_rows: z.int().positive().optional(),
  })
  .refine(
    ({ columns, rows, total_rows }) =>
      new Set(columns).size === columns.length &&
      rows.every((row) => row.length === columns.length) &&
      (total_rows === undefined || total_rows === rows.length),
    "Supply complete rectangular rows with unique column names."
  );

export function measuredValue(value: z.infer<typeof cell> | undefined) {
  const numeric = z.number().safeParse(value);
  if (numeric.success) return numeric.data;
  const text = z.string().safeParse(value).data;
  if (!text || !/^[+−-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?%?$/u.test(text))
    return null;
  const n = Number(text.replaceAll(",", "").replace("−", "-").replace("%", ""));
  return Number.isFinite(n) ? n : null;
}
