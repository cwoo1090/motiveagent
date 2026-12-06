import { calculationLabel } from "@agent/lib/python-analysis/final-reply";
import type { summarizeTable } from "./summary";

type Result = Extract<
  ReturnType<typeof summarizeTable>,
  { status: "ok" }
>["result"];

const labels = {
  ko: {
    requested: "요청 기간",
    from: "부터",
    through: "까지",
    observed: "유효 관측일",
    valid: "유효",
    missing: "결측 제외",
    equal: "동일값",
    year: "년",
    sum: "합계",
    mean: "평균",
    min: "최저",
    max: "최고",
  },
  en: {
    requested: "Requested period",
    from: "from ",
    through: "through ",
    observed: "Observed dates",
    valid: "Valid",
    missing: "Missing excluded",
    equal: "tied rows",
    year: "",
    sum: "Sum",
    mean: "Mean",
    min: "Minimum",
    max: "Maximum",
  },
} as const;

export function tableSummaryText(
  result: Result,
  language: keyof typeof labels,
  requestedUnit?: string
) {
  const label = calculationLabel.safeParse(result.value_column);
  if (!label.success || !result.groups.length || result.groups.length > 12)
    return null;
  if (
    requestedUnit &&
    (!/^[\p{L}\p{M} %/₩€$]{1,20}$/u.test(requestedUnit) ||
      (result.unit && result.unit !== requestedUnit))
  )
    return null;
  const unit = result.unit ?? requestedUnit;
  const suffix = unit === "%" ? unit : unit ? " " + unit : "";
  const words = labels[language];
  let heading = `**${label.data}**`;
  let range = "";
  if (result.from && result.through)
    range = result.from + " – " + result.through;
  else if (result.from)
    range =
      language === "ko" ? result.from + words.from : words.from + result.from;
  else if (result.through)
    range =
      language === "ko"
        ? result.through + words.through
        : words.through + result.through;
  if (range) heading += " · " + words.requested + " " + range;
  const lines = [heading, ""];
  for (const group of result.groups) {
    if (
      !group.valid_count ||
      group.min?.dates_truncated ||
      group.max?.dates_truncated
    )
      return null;
    const metrics = [];
    for (const op of ["sum", "mean"] as const) {
      if (group[op] != null)
        metrics.push(`${words[op]} **${group[op]}${suffix}**`);
    }
    for (const op of ["min", "max"] as const) {
      const extreme = group[op];
      if (!extreme) continue;
      let reading = `${words[op]} **${extreme.value}${suffix}**`;
      if (extreme.dates?.length)
        reading += " (" + extreme.dates.join(", ") + ")";
      else if (extreme.tie_count > 1)
        reading += ` (${words.equal} ${String(extreme.tie_count)})`;
      metrics.push(reading);
    }
    metrics.push(
      words.valid + " " + String(group.valid_count),
      words.missing + " " + String(group.missing_count)
    );
    if (group.first_valid_date && group.last_valid_date)
      metrics.push(
        words.observed +
          " " +
          group.first_valid_date +
          " – " +
          group.last_valid_date
      );
    const year = group.year ? `**${group.year}${words.year}** · ` : "";
    lines.push("- " + year + metrics.join(" · "));
  }
  return lines.join("\n");
}
